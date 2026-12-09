/**
 * Tiny, dependency-free parser that lifts simple row-predicate lambdas (`(r) => r.a > 0 && r.b !== null`)
 * into the IR `Expr` fragment. Anything outside the fragment yields `{ kind: "opaque" }`, never a throw.
 */
const OPS = ["===", "!==", "==", "!=", "<=", ">=", "&&", "||", "?.", "=>", "<", ">", "+", "-", "*", "/", "!", "(", ")", "[", "]", ".", ",", "{", "}", ";", ":", "?"];
function tokenize(src) {
    const out = [];
    let i = 0;
    while (i < src.length) {
        const c = src[i];
        if (/\s/.test(c)) {
            i++;
            continue;
        }
        if (/[0-9]/.test(c)) {
            const m = /^[0-9][0-9_]*(\.[0-9]+)?/.exec(src.slice(i));
            out.push({ t: "num", v: Number(m[0].replace(/_/g, "")) });
            i += m[0].length;
            continue;
        }
        if (c === '"' || c === "'" || c === "`") {
            let j = i + 1;
            let s = "";
            while (j < src.length && src[j] !== c) {
                if (src[j] === "\\") {
                    s += src[j + 1];
                    j += 2;
                    continue;
                }
                if (c === "`" && src[j] === "$" && src[j + 1] === "{")
                    throw new Error("template interpolation");
                s += src[j++];
            }
            out.push({ t: "str", v: s });
            i = j + 1;
            continue;
        }
        if (/[A-Za-z_$]/.test(c)) {
            const m = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(src.slice(i));
            out.push({ t: "id", v: m[0] });
            i += m[0].length;
            continue;
        }
        const op = OPS.find((o) => src.startsWith(o, i));
        if (!op)
            throw new Error(`unexpected '${c}'`);
        out.push({ t: "op", v: op });
        i += op.length;
    }
    return out;
}
class Parser {
    toks;
    rowParam;
    destructured;
    i = 0;
    constructor(toks, rowParam, destructured) {
        this.toks = toks;
        this.rowParam = rowParam;
        this.destructured = destructured;
    }
    peek() {
        return this.toks[this.i];
    }
    isOp(v) {
        const t = this.peek();
        return t?.t === "op" && t.v === v;
    }
    eat(v) {
        if (!this.isOp(v))
            throw new Error(`expected ${v}`);
        this.i++;
    }
    done() {
        while (this.isOp(";"))
            this.i++;
        return this.i >= this.toks.length;
    }
    parseExpr() {
        return this.parseOr();
    }
    parseOr() {
        let l = this.parseAnd();
        while (this.isOp("||")) {
            this.i++;
            l = { kind: "binary", op: "||", left: l, right: this.parseAnd() };
        }
        return l;
    }
    parseAnd() {
        let l = this.parseEq();
        while (this.isOp("&&")) {
            this.i++;
            l = { kind: "binary", op: "&&", left: l, right: this.parseEq() };
        }
        return l;
    }
    parseEq() {
        let l = this.parseRel();
        for (;;) {
            const t = this.peek();
            if (t?.t !== "op" || !["===", "!==", "==", "!="].includes(t.v))
                return l;
            this.i++;
            const r = this.parseRel();
            const strict = t.v.length === 3;
            const neg = t.v.startsWith("!");
            const nullish = (x) => x.kind === "null" || x.kind === "absent";
            if (!strict && (nullish(l) || nullish(r))) {
                // `x == null` ⇔ `x === null || x === undefined`
                const target = nullish(l) ? r : l;
                const eq = {
                    kind: "binary",
                    op: "||",
                    left: { kind: "binary", op: "===", left: target, right: { kind: "null" } },
                    right: { kind: "binary", op: "===", left: target, right: { kind: "absent" } },
                };
                l = neg ? { kind: "unary", op: "!", arg: eq } : eq;
            }
            else {
                l = { kind: "binary", op: neg ? "!==" : "===", left: l, right: r };
            }
        }
    }
    parseRel() {
        let l = this.parseAdd();
        for (;;) {
            const t = this.peek();
            if (t?.t !== "op" || !["<", "<=", ">", ">="].includes(t.v))
                return l;
            this.i++;
            l = { kind: "binary", op: t.v, left: l, right: this.parseAdd() };
        }
    }
    parseAdd() {
        let l = this.parseMul();
        for (;;) {
            const t = this.peek();
            if (t?.t !== "op" || (t.v !== "+" && t.v !== "-"))
                return l;
            this.i++;
            l = { kind: "binary", op: t.v, left: l, right: this.parseMul() };
        }
    }
    parseMul() {
        let l = this.parseUnary();
        for (;;) {
            const t = this.peek();
            if (t?.t !== "op" || (t.v !== "*" && t.v !== "/"))
                return l;
            this.i++;
            l = { kind: "binary", op: t.v, left: l, right: this.parseUnary() };
        }
    }
    parseUnary() {
        if (this.isOp("!")) {
            this.i++;
            return { kind: "unary", op: "!", arg: this.parseUnary() };
        }
        if (this.isOp("-")) {
            this.i++;
            const a = this.parseUnary();
            if (a.kind === "literal" && typeof a.value === "number")
                return { kind: "literal", value: -a.value };
            return { kind: "unary", op: "-", arg: a };
        }
        return this.parsePostfix();
    }
    parsePostfix() {
        // `[a, b].includes(x)`
        if (this.isOp("[")) {
            this.i++;
            const values = [];
            while (!this.isOp("]")) {
                const e = this.parseUnary();
                if (e.kind !== "literal")
                    throw new Error("non-literal array element");
                values.push(e.value);
                if (this.isOp(","))
                    this.i++;
            }
            this.eat("]");
            this.eat(".");
            const id = this.peek();
            if (id?.t !== "id" || id.v !== "includes")
                throw new Error("unsupported array method");
            this.i++;
            this.eat("(");
            const target = this.parseExpr();
            this.eat(")");
            return { kind: "in", target, values };
        }
        return this.parsePrimary();
    }
    parsePrimary() {
        const t = this.peek();
        if (!t)
            throw new Error("unexpected end");
        if (t.t === "num") {
            this.i++;
            return { kind: "literal", value: t.v };
        }
        if (t.t === "str") {
            this.i++;
            return { kind: "literal", value: t.v };
        }
        if (t.t === "op" && t.v === "(") {
            this.i++;
            const e = this.parseExpr();
            this.eat(")");
            return e;
        }
        if (t.t === "id") {
            this.i++;
            if (t.v === "true" || t.v === "false")
                return { kind: "literal", value: t.v === "true" };
            if (t.v === "null")
                return { kind: "null" };
            if (t.v === "undefined")
                return { kind: "absent" };
            const path = [];
            const rooted = t.v === this.rowParam;
            if (!rooted)
                path.push(t.v);
            while (this.isOp(".") || this.isOp("?.")) {
                this.i++;
                const n = this.peek();
                if (n?.t !== "id")
                    throw new Error("expected property");
                this.i++;
                path.push(n.v);
            }
            if (this.isOp("(") || this.isOp("["))
                throw new Error("calls / computed access unsupported");
            if (rooted) {
                if (path.length === 0)
                    throw new Error("bare row reference");
                return { kind: "field", path: path.join(".") };
            }
            if (this.destructured.has(path[0]))
                return { kind: "field", path: path.join(".") };
            return { kind: "var", name: path.join(".") };
        }
        throw new Error(`unexpected token ${t.v}`);
    }
}
/** Parses a predicate function's source into an `Expr` (or an `opaque` expr naming the source). */
export function parsePredicateSource(src) {
    const text = src.trim();
    try {
        let params = "";
        let body = "";
        const arrow = /^(?:async\s+)?(\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*([\s\S]*)$/.exec(text);
        const fn = /^(?:async\s+)?function\b[^(]*\(([^)]*)\)\s*\{([\s\S]*)\}$/.exec(text);
        if (arrow) {
            params = arrow[1].replace(/^\(|\)$/g, "");
            body = arrow[2].trim();
        }
        else if (fn) {
            params = fn[1];
            body = `{${fn[2]}}`;
        }
        else {
            throw new Error("not a function");
        }
        if (body.startsWith("{")) {
            const m = /^\{\s*return\s+([\s\S]*?);?\s*\}$/.exec(body);
            if (!m)
                throw new Error("block body");
            body = m[1];
        }
        let rowParam;
        const destructured = new Set();
        const p = params.trim();
        if (p.startsWith("{")) {
            for (const part of p.replace(/^\{|\}.*$/g, "").split(",")) {
                const name = part.split(":")[0].split("=")[0].trim();
                if (name)
                    destructured.add(name);
            }
        }
        else {
            rowParam = p.split(":")[0].split(",")[0].trim() || undefined;
        }
        const parser = new Parser(tokenize(body), rowParam, destructured);
        const e = parser.parseExpr();
        if (!parser.done())
            throw new Error("trailing tokens");
        return e;
    }
    catch (err) {
        return { kind: "opaque", reason: `unparsed predicate: ${err instanceof Error ? err.message : String(err)}`, exprText: text.slice(0, 160) };
    }
}
//# sourceMappingURL=predicate.js.map