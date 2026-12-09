/**
 * Value / guard normalization: TS expressions → IR `Expr` / `TypeBoundedOpaque`, guard dependency
 * cones (`GuardSource[]`), field-write payloads (conditional spreads, incrementally built patch
 * objects, ternaries), and inline `// invar-allow` waivers.
 */
import ts from "typescript";
import { binaryOpOf, compactText, dottedName, isConstDeclaration, isFunctionLike, literalValue, NOT_LITERAL, relFile, unwrapExpr, } from "./ast.js";
// ───────────────────────────── Expr helpers ─────────────────────────────
export const TRUE = { kind: "literal", value: true };
export const ROW_EXISTS = "$exists";
export function lit(value) {
    return { kind: "literal", value };
}
export function eqExpr(left, right) {
    return { kind: "binary", op: "===", left, right };
}
export function andAll(exprs) {
    const flat = exprs.filter((e) => !(e.kind === "literal" && e.value === true));
    if (flat.length === 0)
        return TRUE;
    return flat.reduce((a, b) => ({ kind: "binary", op: "&&", left: a, right: b }));
}
export function orAll(exprs) {
    if (exprs.length === 0)
        return lit(false);
    return exprs.reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }));
}
/** Splits top-level `&&` conjunctions. */
export function conjuncts(e) {
    if (e.kind === "binary" && e.op === "&&")
        return [...conjuncts(e.left), ...conjuncts(e.right)];
    return [e];
}
/** Logical negation with De Morgan / comparison flipping for readable predicates. */
export function negate(e) {
    if (e.kind === "unary" && e.op === "!")
        return e.arg;
    if (e.kind === "literal" && typeof e.value === "boolean")
        return lit(!e.value);
    if (e.kind === "binary") {
        switch (e.op) {
            case "===":
                return { ...e, op: "!==" };
            case "!==":
                return { ...e, op: "===" };
            case "<":
                return { ...e, op: ">=" };
            case "<=":
                return { ...e, op: ">" };
            case ">":
                return { ...e, op: "<=" };
            case ">=":
                return { ...e, op: "<" };
            case "&&":
                return { kind: "binary", op: "||", left: negate(e.left), right: negate(e.right) };
            case "||":
                return { kind: "binary", op: "&&", left: negate(e.left), right: negate(e.right) };
            default:
                break;
        }
    }
    return { kind: "unary", op: "!", arg: e };
}
export function exprEquals(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}
/** Visits every sub-expression. */
export function walkExpr(e, fn) {
    fn(e);
    switch (e.kind) {
        case "unary":
            walkExpr(e.arg, fn);
            break;
        case "binary":
            walkExpr(e.left, fn);
            walkExpr(e.right, fn);
            break;
        case "in":
            walkExpr(e.target, fn);
            break;
        default:
            break;
    }
}
/** Rewrites an expression bottom-up. */
export function mapExpr(e, fn) {
    switch (e.kind) {
        case "unary":
            return fn({ ...e, arg: mapExpr(e.arg, fn) });
        case "binary":
            return fn({ ...e, left: mapExpr(e.left, fn), right: mapExpr(e.right, fn) });
        case "in":
            return fn({ ...e, target: mapExpr(e.target, fn) });
        default:
            return fn(e);
    }
}
// ───────────────────────────── Guard sources ─────────────────────────────
const SOURCE_KIND_ORDER = { statement: 0, read: 1, param: 2, opaque: 3 };
function sourceKey(s) {
    switch (s.kind) {
        case "statement":
            return "0";
        case "read":
            return `1|${s.readId}`;
        case "param":
            return `2|${s.name}|${s.originReadId ?? ""}`;
        case "opaque":
            return `3|${s.reason}`;
    }
}
/**
 * Canonicalizes a guard dependency cone: deduped, deterministically sorted, never empty.
 * An empty cone (constant-only predicate) normalizes to `[{ kind: "statement" }]`.
 */
export function canonicalizeSources(sources) {
    const map = new Map();
    for (const s of sources)
        map.set(sourceKey(s), s);
    const out = [...map.values()].sort((a, b) => {
        const k = SOURCE_KIND_ORDER[a.kind] - SOURCE_KIND_ORDER[b.kind];
        if (k !== 0)
            return k;
        const ka = sourceKey(a);
        const kb = sourceKey(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return out.length === 0 ? [{ kind: "statement" }] : out;
}
const MAX_DEPTH = 8;
export class ValueNormalizer {
    checker;
    rootDir;
    registry;
    /** Declaration node → row binding (reads bound to locals, callback row params). */
    rows = new Map();
    /** Declaration node → param name (function params and destructured param bindings). */
    params = new Map();
    /** Declaration node → write id whose acknowledgement (rows/count) it holds. */
    acks = new Map();
    /** Side table: provenance of `var` / `opaque` expressions (not serialized). */
    exprSources = new WeakMap();
    /** Side table: read-field references folded into an opaque expression (`row.n ?? 0`). */
    exprReadFields = new WeakMap();
    /** Read-field references of an expression, including those folded into opaque sub-expressions. */
    readFieldsDeep(e) {
        const out = [...readSourcesOf(e)];
        walkExpr(e, (x) => {
            const side = this.exprReadFields.get(x);
            if (side)
                out.push(...side);
        });
        const seen = new Set();
        return out.filter((s) => {
            const k = `${s.readId}|${s.path}`;
            if (seen.has(k))
                return false;
            seen.add(k);
            return true;
        });
    }
    hooks = {};
    /** The function currently being analyzed (for `let` assignment scans). */
    fnBody;
    constructor(checker, rootDir, registry) {
        this.checker = checker;
        this.rootDir = rootDir;
        this.registry = registry;
    }
    /** Declaration node for an identifier (handles shorthand properties and aliases). */
    declOf(id) {
        try {
            let sym;
            if (ts.isShorthandPropertyAssignment(id.parent) && id.parent.name === id) {
                sym = this.checker.getShorthandAssignmentValueSymbol(id.parent);
            }
            else {
                sym = this.checker.getSymbolAtLocation(id);
            }
            if (sym && sym.flags & ts.SymbolFlags.Alias) {
                const aliased = this.checker.getAliasedSymbol(sym);
                return aliased.valueDeclaration ?? aliased.declarations?.[0];
            }
            return sym?.valueDeclaration ?? sym?.declarations?.[0];
        }
        catch {
            return undefined;
        }
    }
    varExpr(name, node, sources) {
        const e = { kind: "var", name, valueType: this.valueType(node) };
        this.exprSources.set(e, sources);
        return e;
    }
    opaque(reason, node, sources) {
        const e = node ? { kind: "opaque", reason, exprText: compactText(node) } : { kind: "opaque", reason };
        this.exprSources.set(e, sources && sources.length ? sources : [{ kind: "opaque", reason }]);
        return e;
    }
    valueType(node) {
        try {
            const t = this.checker.getTypeAtLocation(node);
            const nn = this.checker.getNonNullableType(t);
            if (nn.flags & ts.TypeFlags.StringLike)
                return "string";
            if (nn.flags & ts.TypeFlags.NumberLike)
                return "number";
            if (nn.flags & ts.TypeFlags.BooleanLike)
                return "boolean";
            if (nn.isUnion() && nn.types.every((x) => x.flags & ts.TypeFlags.StringLike))
                return "string";
            if (nn.isUnion() && nn.types.every((x) => x.flags & ts.TypeFlags.NumberLike))
                return "number";
            if (nn.isUnion() && nn.types.every((x) => x.flags & ts.TypeFlags.BooleanLike))
                return "boolean";
            if (nn.getSymbol()?.name === "Date")
                return "date";
        }
        catch {
            /* ignore */
        }
        return "unknown";
    }
    /** Sources (dependency cone) of an expression; never empty. */
    sourcesOf(e) {
        const out = [];
        walkExpr(e, (x) => {
            switch (x.kind) {
                case "field":
                    out.push(x.readId ? { kind: "read", readId: x.readId } : { kind: "statement" });
                    break;
                case "param":
                    out.push(x.originReadId ? { kind: "param", name: x.name, originReadId: x.originReadId } : { kind: "param", name: x.name });
                    if (x.originReadId)
                        out.push({ kind: "read", readId: x.originReadId });
                    break;
                case "var":
                case "opaque": {
                    const side = this.exprSources.get(x);
                    if (side)
                        out.push(...side);
                    else if (x.kind === "opaque")
                        out.push({ kind: "opaque", reason: x.reason });
                    else
                        out.push({ kind: "param", name: `$local.${x.name}` });
                    break;
                }
                default:
                    break;
            }
        });
        return canonicalizeSources(out);
    }
    // ─────────── toExpr ───────────
    toExpr(node, depth = 0) {
        if (depth > MAX_DEPTH)
            return this.opaque("expression depth limit", node);
        const e = unwrapExpr(node);
        const lv = literalValue(e);
        if (lv !== NOT_LITERAL) {
            if (lv === null)
                return { kind: "null" };
            if (lv === undefined)
                return { kind: "absent" };
            return lit(lv);
        }
        if (ts.isNoSubstitutionTemplateLiteral(e))
            return lit(e.text);
        if (ts.isAwaitExpression(e))
            return this.toExpr(e.expression, depth + 1);
        if (ts.isIdentifier(e))
            return this.identExpr(e, [], depth);
        if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
            const c = this.constantValue(e);
            if (c !== undefined)
                return lit(c);
            return this.pathExpr(e, depth);
        }
        if (ts.isPrefixUnaryExpression(e)) {
            if (e.operator === ts.SyntaxKind.ExclamationToken)
                return negate(this.toExpr(e.operand, depth + 1));
            if (e.operator === ts.SyntaxKind.MinusToken)
                return { kind: "unary", op: "-", arg: this.toExpr(e.operand, depth + 1) };
            if (e.operator === ts.SyntaxKind.PlusToken)
                return this.toExpr(e.operand, depth + 1);
            return this.opaque("unsupported unary operator", e, this.taint(e));
        }
        if (ts.isBinaryExpression(e))
            return this.binaryExpr(e, depth);
        if (ts.isConditionalExpression(e)) {
            const c = this.toExpr(e.condition, depth + 1);
            const a = this.toExpr(e.whenTrue, depth + 1);
            const b = this.toExpr(e.whenFalse, depth + 1);
            if (isBooleanish(a) && isBooleanish(b)) {
                return {
                    kind: "binary",
                    op: "||",
                    left: { kind: "binary", op: "&&", left: c, right: a },
                    right: { kind: "binary", op: "&&", left: negate(c), right: b },
                };
            }
            if (exprEquals(a, b))
                return a;
            return this.opaque("ternary value", e, [...this.sourcesOf(c), ...this.sourcesOf(a), ...this.sourcesOf(b)]);
        }
        if (ts.isCallExpression(e))
            return this.callExpr(e, depth);
        if (ts.isTypeOfExpression(e))
            return this.opaque("typeof", e, this.taint(e.expression));
        if (ts.isNewExpression(e))
            return this.varExpr(compactText(e, 60), e, this.taint(e));
        if (ts.isTemplateExpression(e))
            return this.opaque("template string", e, this.taint(e));
        if (ts.isArrayLiteralExpression(e))
            return this.opaque("array value", e, this.taint(e));
        if (ts.isObjectLiteralExpression(e))
            return this.opaque("object value", e, this.taint(e));
        if (ts.isTaggedTemplateExpression(e))
            return this.opaque("tagged template", e, this.taint(e));
        if (isFunctionLike(e))
            return this.opaque("function value", e, []);
        if (ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e))
            return this.opaque("jsx", e, []);
        return this.opaque(`unsupported expression (${ts.SyntaxKind[e.kind]})`, e, this.taint(e));
    }
    constantValue(e) {
        try {
            const v = this.checker.getConstantValue(e);
            if (v !== undefined)
                return v;
        }
        catch {
            /* ignore */
        }
        return undefined;
    }
    binaryExpr(e, depth) {
        const op = binaryOpOf(e.operatorToken.kind);
        if (!op)
            return this.opaque(`operator ${ts.tokenToString(e.operatorToken.kind) ?? "?"}`, e, this.taint(e));
        if (op === "??") {
            const left = this.toExpr(e.left, depth + 1);
            const right = this.toExpr(e.right, depth + 1);
            const out = this.opaque("nullish coalescing", e, [...this.sourcesOf(left), ...this.sourcesOf(right)]);
            this.exprReadFields.set(out, [...this.readFieldsDeep(left), ...this.readFieldsDeep(right)]);
            return out;
        }
        // `rows.length === 0` / `rows.length > 0` on a many-row read binding → existence.
        const lenCheck = this.lengthExistence(e);
        if (lenCheck)
            return lenCheck;
        const left = this.toExpr(e.left, depth + 1);
        const right = this.toExpr(e.right, depth + 1);
        if (op === "==" || op === "!=") {
            // `x == null` covers both null and absent (undefined).
            const nullish = (x) => x.kind === "null" || x.kind === "absent";
            if (nullish(right) || nullish(left)) {
                const target = nullish(right) ? left : right;
                const isNull = {
                    kind: "binary",
                    op: "||",
                    left: eqExpr(target, { kind: "null" }),
                    right: eqExpr(target, { kind: "absent" }),
                };
                return op === "==" ? isNull : negate(isNull);
            }
            return { kind: "binary", op: op === "==" ? "===" : "!==", left, right };
        }
        return { kind: "binary", op, left, right };
    }
    lengthExistence(e) {
        const l = unwrapExpr(e.left);
        const r = unwrapExpr(e.right);
        if (!ts.isPropertyAccessExpression(l) || l.name.text !== "length" || !ts.isIdentifier(unwrapExpr(l.expression)))
            return undefined;
        const decl = this.declOf(unwrapExpr(l.expression));
        const row = decl ? this.rows.get(decl) : undefined;
        if (!row || !row.many)
            return undefined;
        const n = literalValue(r);
        if (typeof n !== "number")
            return undefined;
        const exists = { kind: "field", path: ROW_EXISTS, readId: row.readId, entity: row.entity };
        const k = e.operatorToken.kind;
        const S = ts.SyntaxKind;
        if (n === 0 && (k === S.EqualsEqualsEqualsToken || k === S.EqualsEqualsToken || k === S.LessThanEqualsToken))
            return negate(exists);
        if (n === 0 && (k === S.ExclamationEqualsEqualsToken || k === S.ExclamationEqualsToken || k === S.GreaterThanToken))
            return exists;
        if (n === 1 && (k === S.GreaterThanEqualsToken))
            return exists;
        if (n === 1 && k === S.LessThanToken)
            return negate(exists);
        return undefined;
    }
    callExpr(e, depth) {
        const callee = unwrapExpr(e.expression);
        // `["a", "b"].includes(x)` → `in`
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === "includes" && e.arguments.length === 1) {
            const recv = this.resolveConstNode(callee.expression);
            if (ts.isArrayLiteralExpression(recv)) {
                const values = [];
                let ok = true;
                for (const el of recv.elements) {
                    const v = literalValue(this.resolveConstNode(el));
                    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
                        values.push(v);
                    else
                        ok = false;
                }
                if (ok)
                    return { kind: "in", target: this.toExpr(e.arguments[0], depth + 1), values };
            }
            // `set.has(x)` and friends fall through to opaque.
        }
        if (ts.isIdentifier(callee) && (callee.text === "Boolean" || callee.text === "Number" || callee.text === "String") && e.arguments.length === 1) {
            return this.toExpr(e.arguments[0], depth + 1);
        }
        const row = this.hooks.callRow?.(e);
        if (row)
            return { kind: "field", path: ROW_EXISTS, readId: row.readId, entity: row.entity };
        const sources = this.callSources(e);
        return this.varExpr(compactText(e, 80), e, sources);
    }
    /** Provenance of a call result: helper summary, else taint of callee receiver + args. */
    callSources(e) {
        const fromHook = this.hooks.callSources?.(e);
        if (fromHook)
            return fromHook;
        const out = [];
        const callee = unwrapExpr(e.expression);
        if (ts.isPropertyAccessExpression(callee))
            out.push(...this.taint(callee.expression));
        let passesHandle = false;
        for (const a of e.arguments) {
            if (this.hooks.isStoreHandle?.(a))
                passesHandle = true;
            out.push(...this.taint(a));
        }
        if (passesHandle && !(this.hooks.isResolvableCall?.(e) ?? false)) {
            out.push({ kind: "opaque", reason: `result of unanalyzed call ${compactText(e.expression, 60)} receiving a store handle` });
        }
        return out;
    }
    resolveConstNode(node) {
        let cur = unwrapExpr(node);
        for (let i = 0; i < 6 && ts.isIdentifier(cur); i++) {
            const decl = this.declOf(cur);
            if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !isConstDeclaration(decl))
                break;
            cur = unwrapExpr(decl.initializer);
        }
        return cur;
    }
    /** Identifier (optionally with property path segments) → Expr. */
    identExpr(id, segs, depth) {
        if (id.text === "undefined" && segs.length === 0)
            return { kind: "absent" };
        const decl = this.declOf(id);
        if (decl) {
            const ack = this.acks.get(decl);
            if (ack)
                return this.varExpr(`$ack(${ack})${segs.length ? `.${segs.join(".")}` : ""}`, id, [{ kind: "statement" }]);
            const row = this.rows.get(decl);
            if (row)
                return this.rowPath(row, segs);
            const param = this.params.get(decl);
            if (param !== undefined)
                return { kind: "param", name: [param, ...segs].join(".") };
            if (ts.isVariableDeclaration(decl) && decl.initializer && ts.isIdentifier(decl.name)) {
                const init = unwrapExpr(decl.initializer);
                if (isConstDeclaration(decl) && !ts.isCallExpression(init) && !ts.isAwaitExpression(init) && !isFunctionLike(init) && !ts.isNewExpression(init)) {
                    if (segs.length === 0)
                        return this.toExpr(init, depth + 1);
                    if (ts.isObjectLiteralExpression(init)) {
                        const prop = init.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText().replace(/^["']|["']$/g, "") === segs[0]);
                        if (prop) {
                            const value = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
                            if (segs.length === 1)
                                return this.toExpr(value, depth + 1);
                            const inner = unwrapExpr(value);
                            if (ts.isIdentifier(inner))
                                return this.identExpr(inner, segs.slice(1), depth + 1);
                        }
                    }
                    if (ts.isIdentifier(init))
                        return this.identExpr(init, segs, depth + 1);
                    if (ts.isPropertyAccessExpression(init) || ts.isElementAccessExpression(init)) {
                        const base = this.pathSegments(init);
                        if (base)
                            return this.identExpr(base.root, [...base.segs, ...segs], depth + 1);
                    }
                }
                if (isConstDeclaration(decl) && (ts.isCallExpression(init) || ts.isAwaitExpression(init))) {
                    const call = unwrapAwaitCall(init);
                    if (call) {
                        const row = this.hooks.callRow?.(call);
                        if (row)
                            return this.rowPath(row, segs);
                    }
                }
                const name = [id.text, ...segs].join(".");
                return this.varExpr(name, id, this.taintDecl(decl, depth + 1));
            }
            if (ts.isBindingElement(decl)) {
                const resolved = this.bindingElementExpr(decl, segs, depth);
                if (resolved)
                    return resolved;
            }
            if (ts.isEnumMember(decl)) {
                const v = this.checker.getConstantValue(decl);
                if (v !== undefined)
                    return lit(v);
            }
            if (ts.isParameter(decl)) {
                // Parameter of an inline callback: provenance is the iterated receiver.
                return this.varExpr([id.text, ...segs].join("."), id, this.callbackParamTaint(decl));
            }
        }
        return this.varExpr([id.text, ...segs].join("."), id, decl ? this.taintDecl(decl, depth + 1) : [{ kind: "param", name: `$global.${id.text}` }]);
    }
    /** Expression for `<expr>.<segs...>` (used for helper parameter substitution). */
    pathFrom(expr, segs) {
        const e = unwrapExpr(expr);
        if (segs.length === 0)
            return this.toExpr(e);
        if (ts.isIdentifier(e))
            return this.identExpr(e, [...segs], 0);
        if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) {
            const p = this.pathSegments(e);
            if (p)
                return this.identExpr(p.root, [...p.segs, ...segs], 0);
        }
        if (ts.isObjectLiteralExpression(e)) {
            const prop = e.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText().replace(/^["']|["']$/g, "") === segs[0]);
            if (prop)
                return this.pathFrom(ts.isPropertyAssignment(prop) ? prop.initializer : prop.name, segs.slice(1));
            return { kind: "absent" };
        }
        const call = unwrapAwaitCall(e);
        if (call) {
            const row = this.hooks.callRow?.(call);
            if (row)
                return this.rowPath(row, [...segs]);
            return this.varExpr(`${compactText(e, 60)}.${segs.join(".")}`, e, this.callSources(call));
        }
        return this.varExpr(`${compactText(e, 60)}.${segs.join(".")}`, e, this.taint(e));
    }
    rowPath(row, segs) {
        let s = segs;
        if (row.many && s.length > 0 && /^\d+$/.test(s[0]))
            s = s.slice(1);
        if (row.many && s.length > 0 && s[0] === "length") {
            const exists = { kind: "field", path: ROW_EXISTS, readId: row.readId, entity: row.entity };
            return this.opaque("row count", undefined, this.sourcesOf(exists));
        }
        return { kind: "field", path: s.length ? s.join(".") : ROW_EXISTS, readId: row.readId, entity: row.entity };
    }
    /** `const { a: { b } } = init` → path expression over `init`. */
    bindingElementExpr(el, segs, depth) {
        const path = [];
        let cur = el;
        while (ts.isBindingElement(cur)) {
            const pattern = cur.parent;
            if (ts.isObjectBindingPattern(pattern)) {
                const key = cur.propertyName ? cur.propertyName.getText().replace(/^["']|["']$/g, "") : cur.name.text;
                path.unshift(key);
            }
            else if (ts.isArrayBindingPattern(pattern)) {
                path.unshift(String(pattern.elements.indexOf(cur)));
            }
            cur = pattern.parent;
        }
        if (ts.isVariableDeclaration(cur) && cur.initializer) {
            const init = unwrapExpr(cur.initializer);
            if (ts.isIdentifier(init))
                return this.identExpr(init, [...path, ...segs], depth + 1);
            if (ts.isPropertyAccessExpression(init)) {
                const base = this.pathSegments(init);
                if (base)
                    return this.identExpr(base.root, [...base.segs, ...path, ...segs], depth + 1);
            }
            const call = unwrapAwaitCall(init);
            if (call) {
                const row = this.hooks.callRow?.(call);
                if (row)
                    return this.rowPath(row, [...path, ...segs]);
                return this.varExpr([...path, ...segs].join("."), el.name, this.callSources(call));
            }
            return this.varExpr([...path, ...segs].join("."), el.name, this.taint(init));
        }
        if (ts.isParameter(cur)) {
            const param = this.params.get(cur);
            if (param !== undefined)
                return { kind: "param", name: [param, ...path, ...segs].join(".") };
            return this.varExpr([...path, ...segs].join("."), el.name, this.callbackParamTaint(cur));
        }
        return undefined;
    }
    pathSegments(e) {
        const segs = [];
        let cur = unwrapExpr(e);
        for (;;) {
            if (ts.isPropertyAccessExpression(cur)) {
                segs.unshift(cur.name.text);
                cur = unwrapExpr(cur.expression);
            }
            else if (ts.isElementAccessExpression(cur)) {
                const arg = unwrapExpr(cur.argumentExpression);
                if (ts.isStringLiteralLike(arg) || ts.isNumericLiteral(arg))
                    segs.unshift(arg.text);
                else
                    return undefined;
                cur = unwrapExpr(cur.expression);
            }
            else
                break;
        }
        return ts.isIdentifier(cur) ? { root: cur, segs } : undefined;
    }
    pathExpr(e, depth) {
        const p = this.pathSegments(e);
        if (p)
            return this.identExpr(p.root, p.segs, depth);
        if (ts.isElementAccessExpression(e))
            return this.opaque("dynamic element access", e, this.taint(e));
        // Base is a call or other expression: `(await foo()).bar`, `this.x`.
        const base = unwrapExpr(e.expression);
        const call = unwrapAwaitCall(base);
        if (call) {
            const row = this.hooks.callRow?.(call);
            if (row)
                return this.rowPath(row, [e.name.text]);
            return this.varExpr(compactText(e, 80), e, this.callSources(call));
        }
        return this.varExpr(compactText(e, 80), e, this.taint(e));
    }
    // ─────────── Taint (provenance cone of arbitrary expressions) ───────────
    taintStack = new Set();
    taintActiveNodes = new Set();
    taintDeclCache = new Map();
    taintNodeCache = new Map();
    taint(node) {
        const cached = this.taintNodeCache.get(node);
        if (cached !== undefined)
            return [...cached];
        if (this.taintActiveNodes.has(node) || this.taintActiveNodes.size > 24)
            return [];
        this.taintActiveNodes.add(node);
        const out = [];
        const append = (items) => {
            for (const item of items)
                out.push(item);
        };
        const visit = (n) => {
            if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n) || ts.isJsxFragment(n))
                return;
            if (ts.isIdentifier(n)) {
                const parent = n.parent;
                if (parent && ts.isPropertyAccessExpression(parent) && parent.name === n)
                    return;
                if (parent && (ts.isPropertyAssignment(parent) && parent.name === n))
                    return;
                const decl = this.declOf(n);
                if (!decl)
                    return;
                if (this.acks.has(decl)) {
                    out.push({ kind: "statement" });
                    return;
                }
                const row = this.rows.get(decl);
                if (row) {
                    out.push({ kind: "read", readId: row.readId });
                    return;
                }
                const param = this.params.get(decl);
                if (param !== undefined) {
                    const p = parent && ts.isPropertyAccessExpression(parent) && parent.expression === n ? dottedName(parent) ?? n.text : param;
                    out.push({ kind: "param", name: p.startsWith(param) ? p : param });
                    return;
                }
                append(this.taintDecl(decl, 1));
                return;
            }
            if (ts.isCallExpression(n)) {
                const fromHook = this.hooks.callSources?.(n);
                if (fromHook) {
                    append(fromHook);
                    return;
                }
                const row = this.hooks.callRow?.(n);
                if (row) {
                    out.push({ kind: "read", readId: row.readId });
                    return;
                }
                let passesHandle = false;
                for (const a of n.arguments)
                    if (this.hooks.isStoreHandle?.(a))
                        passesHandle = true;
                if (passesHandle && !(this.hooks.isResolvableCall?.(n) ?? false)) {
                    out.push({ kind: "opaque", reason: `result of unanalyzed call ${compactText(n.expression, 60)} receiving a store handle` });
                }
            }
            if (isFunctionLike(n) && n !== node) {
                return;
            }
            ts.forEachChild(n, visit);
        };
        try {
            visit(node);
            const deduped = out.length > 1 ? canonicalizeSources(out) : out;
            this.taintNodeCache.set(node, deduped);
            return [...deduped];
        }
        finally {
            this.taintActiveNodes.delete(node);
        }
    }
    taintDecl(decl, depth) {
        const cached = this.taintDeclCache.get(decl);
        if (cached !== undefined)
            return [...cached];
        if (depth > MAX_DEPTH || this.taintStack.size >= MAX_DEPTH || this.taintStack.has(decl))
            return [];
        this.taintStack.add(decl);
        try {
            const out = [];
            const append = (items) => {
                for (const item of items)
                    out.push(item);
            };
            if (ts.isVariableDeclaration(decl)) {
                // Module-level (or imported) constants are time-invariant: no sources.
                if (decl.initializer)
                    append(this.taint(decl.initializer));
                if (!isConstDeclaration(decl) && ts.isIdentifier(decl.name))
                    append(this.assignmentTaint(decl));
            }
            else if (ts.isBindingElement(decl)) {
                let cur = decl;
                while (ts.isBindingElement(cur))
                    cur = cur.parent.parent;
                if (ts.isVariableDeclaration(cur) && cur.initializer)
                    append(this.taint(cur.initializer));
                else if (ts.isParameter(cur)) {
                    const param = this.params.get(cur);
                    if (param !== undefined)
                        out.push({ kind: "param", name: param });
                    else
                        append(this.callbackParamTaint(cur));
                }
            }
            else if (ts.isParameter(decl)) {
                const param = this.params.get(decl);
                if (param !== undefined)
                    out.push({ kind: "param", name: param });
                else
                    append(this.callbackParamTaint(decl));
            }
            const deduped = out.length > 1 ? canonicalizeSources(out) : out;
            this.taintDeclCache.set(decl, deduped);
            return [...deduped];
        }
        finally {
            this.taintStack.delete(decl);
        }
    }
    assignmentTaint(decl) {
        const out = [];
        const body = this.fnBody ?? decl.getSourceFile();
        const visit = (n) => {
            if (isFunctionLike(n) && n !== body)
                return;
            if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
                const l = unwrapExpr(n.left);
                if (ts.isIdentifier(l) && this.declOf(l) === decl) {
                    for (const item of this.taint(n.right))
                        out.push(item);
                }
            }
            ts.forEachChild(n, visit);
        };
        visit(body);
        return out.length > 1 ? canonicalizeSources(out) : out;
    }
    /** Parameter of an inline callback (`xs.map(x => ...)`): taint of the iterated receiver. */
    callbackParamTaint(p) {
        const fn = p.parent;
        const call = fn?.parent;
        if (call && ts.isCallExpression(call)) {
            const callee = unwrapExpr(call.expression);
            if (ts.isPropertyAccessExpression(callee))
                return this.taint(callee.expression);
            return call.arguments.filter((a) => a !== fn).flatMap((a) => this.taint(a));
        }
        return [];
    }
    // ─────────── Possible keys (TypeBoundedOpaque) ───────────
    possibleKeys(node) {
        try {
            const t = this.checker.getTypeAtLocation(node);
            return typeKeys(this.checker, t);
        }
        catch {
            return "unbounded";
        }
    }
    typeBoundedOpaque(node, reason) {
        return { kind: "opaque", possibleKeys: this.possibleKeys(node), reason, exprText: compactText(node) };
    }
    // ─────────── Field writes ───────────
    /**
     * Field writes from a write payload. Handles object literals, conditional spreads
     * (`...(c ? { a } : {})` → `when: c`), ternary values (split into two guarded writes),
     * `undefined` → `absent`, const/let-bound objects with incremental assignments
     * (`patch.status = "x"` under `if (c)` → `when: c`), and type-bounded opaque spreads.
     *
     * Opaque spreads emit one `FieldWrite` per possible key (value = the `TypeBoundedOpaque`), or a
     * single `"*"` path when `possibleKeys === "unbounded"`, and are listed in `opaqueSpreads`.
     */
    fieldWrites(node, options = {}, useSite) {
        const fields = [];
        const opaqueSpreads = [];
        this.collectFields(node, "", undefined, options, fields, opaqueSpreads, useSite ?? node, 0);
        return { fields, opaqueSpreads };
    }
    pushOpaque(node, prefix, when, reason, fields, opaqueSpreads) {
        const tbo = this.typeBoundedOpaque(node, reason);
        opaqueSpreads.push(tbo);
        if (tbo.possibleKeys === "unbounded") {
            fields.push(withWhen({ path: prefix ? `${prefix}.*` : "*", value: tbo }, when));
        }
        else {
            for (const k of tbo.possibleKeys)
                fields.push(withWhen({ path: prefix ? `${prefix}.${k}` : k, value: tbo }, when));
        }
    }
    collectFields(node, prefix, when, options, fields, opaqueSpreads, useSite, depth) {
        if (depth > MAX_DEPTH) {
            this.pushOpaque(node, prefix, when, "payload depth limit", fields, opaqueSpreads);
            return;
        }
        const e = unwrapExpr(node);
        if (ts.isObjectLiteralExpression(e)) {
            for (const p of e.properties) {
                if (ts.isPropertyAssignment(p)) {
                    const key = propKey(p.name);
                    if (key === undefined) {
                        // Computed key: bounded by the key's literal union type if possible.
                        const keyExpr = ts.isComputedPropertyName(p.name) ? p.name.expression : undefined;
                        const keys = keyExpr ? literalUnionKeys(this.checker, keyExpr) : undefined;
                        const tbo = { kind: "opaque", possibleKeys: keys ?? "unbounded", reason: "computed property key", exprText: compactText(p) };
                        opaqueSpreads.push(tbo);
                        if (keys)
                            for (const k of keys)
                                fields.push(withWhen({ path: join(prefix, k), value: tbo }, when));
                        else
                            fields.push(withWhen({ path: join(prefix, "*"), value: tbo }, when));
                        continue;
                    }
                    this.collectValue(p.initializer, join(prefix, key), when, options, fields, opaqueSpreads, useSite, depth);
                }
                else if (ts.isShorthandPropertyAssignment(p)) {
                    this.collectValue(p.name, join(prefix, p.name.text), when, options, fields, opaqueSpreads, useSite, depth);
                }
                else if (ts.isSpreadAssignment(p)) {
                    this.collectSpread(p.expression, prefix, when, options, fields, opaqueSpreads, useSite, depth);
                }
            }
            return;
        }
        if (ts.isConditionalExpression(e)) {
            const c = this.toExpr(e.condition);
            this.collectFields(e.whenTrue, prefix, andWhen(when, c), options, fields, opaqueSpreads, useSite, depth + 1);
            this.collectFields(e.whenFalse, prefix, andWhen(when, negate(c)), options, fields, opaqueSpreads, useSite, depth + 1);
            return;
        }
        if (ts.isIdentifier(e)) {
            const decl = this.declOf(e);
            if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
                const init = unwrapExpr(decl.initializer);
                if (ts.isObjectLiteralExpression(init)) {
                    this.collectFields(init, prefix, when, options, fields, opaqueSpreads, useSite, depth + 1);
                    this.collectIncremental(decl, prefix, when, options, fields, opaqueSpreads, useSite, depth);
                    return;
                }
                if (isConstDeclaration(decl) && (ts.isIdentifier(init) || ts.isConditionalExpression(init))) {
                    this.collectFields(init, prefix, when, options, fields, opaqueSpreads, useSite, depth + 1);
                    return;
                }
            }
        }
        const lv = literalValue(e);
        if (lv === undefined || lv === null)
            return; // spreading null/undefined/{} adds nothing
        this.pushOpaque(e, prefix, when, "dynamic payload", fields, opaqueSpreads);
    }
    collectSpread(expr, prefix, when, options, fields, opaqueSpreads, useSite, depth) {
        const e = unwrapExpr(expr);
        if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
            this.collectFields(e.right, prefix, andWhen(when, this.toExpr(e.left)), options, fields, opaqueSpreads, useSite, depth + 1);
            return;
        }
        if (ts.isObjectLiteralExpression(e) || ts.isConditionalExpression(e) || ts.isIdentifier(e)) {
            if (ts.isIdentifier(e)) {
                const decl = this.declOf(e);
                const isLocalObject = decl && ts.isVariableDeclaration(decl) && decl.initializer && ts.isObjectLiteralExpression(unwrapExpr(decl.initializer));
                if (!isLocalObject) {
                    this.pushOpaque(e, prefix, when, "spread of non-literal object", fields, opaqueSpreads);
                    return;
                }
            }
            this.collectFields(e, prefix, when, options, fields, opaqueSpreads, useSite, depth + 1);
            return;
        }
        this.pushOpaque(e, prefix, when, "spread of non-literal object", fields, opaqueSpreads);
    }
    collectValue(valueNode, path, when, options, fields, opaqueSpreads, useSite, depth) {
        const v = unwrapExpr(valueNode);
        if (ts.isConditionalExpression(v)) {
            const c = this.toExpr(v.condition);
            this.collectValue(v.whenTrue, path, andWhen(when, c), options, fields, opaqueSpreads, useSite, depth + 1);
            this.collectValue(v.whenFalse, path, andWhen(when, negate(c)), options, fields, opaqueSpreads, useSite, depth + 1);
            return;
        }
        if (ts.isObjectLiteralExpression(v)) {
            if (options.prismaOperators) {
                const op = prismaAtomicOp(v);
                if (op) {
                    const amount = this.toExpr(op.arg);
                    const field = { kind: "field", path, ...(options.entity ? { entity: options.entity } : {}) };
                    const value = op.name === "set" ? amount : { kind: "binary", op: op.name === "increment" ? "+" : op.name === "decrement" ? "-" : op.name === "multiply" ? "*" : "/", left: field, right: amount };
                    fields.push(withWhen({ path, value, ...(op.name === "set" ? {} : { atomicSqlExpr: true }) }, when));
                    return;
                }
            }
            if (options.nested === "object") {
                const before = fields.length;
                this.collectFields(v, path, when, options, fields, opaqueSpreads, useSite, depth + 1);
                if (options.shallowReplace && options.entity && this.registry) {
                    const ent = this.registry.lookup(options.entity);
                    const children = ent?.objectFields[path];
                    if (children) {
                        const written = new Set(fields.slice(before).map((f) => f.path));
                        for (const child of children) {
                            const childPath = `${path}.${child}`;
                            if (![...written].some((w) => w === childPath || w.startsWith(`${childPath}.`))) {
                                fields.push(withWhen({ path: childPath, value: { kind: "absent" } }, when));
                            }
                        }
                    }
                }
                return;
            }
            fields.push(withWhen({ path, value: this.opaque("object value", v, this.taint(v)) }, when));
            return;
        }
        if (ts.isIdentifier(v) && options.nested === "object") {
            const decl = this.declOf(v);
            if (decl && ts.isVariableDeclaration(decl) && decl.initializer && isConstDeclaration(decl) && ts.isObjectLiteralExpression(unwrapExpr(decl.initializer))) {
                this.collectValue(decl.initializer, path, when, options, fields, opaqueSpreads, useSite, depth + 1);
                return;
            }
        }
        if (ts.isTaggedTemplateExpression(v) && tagName(v) === "sql") {
            fields.push(withWhen(this.sqlAtomicValue(v, path, options.entity), when));
            return;
        }
        const expr = this.toExpr(v);
        const fw = { path, value: expr };
        const readSources = this.readFieldsDeep(expr);
        fields.push(withWhen(readSources.length ? { ...fw, readSources } : fw, when));
    }
    /** `sql\`${t.count} + 1\`` → `count + 1` with `atomicSqlExpr: true`. */
    sqlAtomicValue(tpl, path, entity) {
        const t = tpl.template;
        if (ts.isTemplateExpression(t)) {
            const head = t.head.text.trim();
            const spans = t.templateSpans;
            if (head === "" && spans.length === 1) {
                const col = unwrapExpr(spans[0].expression);
                const tail = spans[0].literal.text.trim();
                const m = /^([+\-*/])\s*(-?\d+(?:\.\d+)?)$/.exec(tail);
                if (m && (ts.isPropertyAccessExpression(col) || ts.isIdentifier(col))) {
                    const colName = ts.isPropertyAccessExpression(col) ? col.name.text : col.text;
                    return {
                        path,
                        value: {
                            kind: "binary",
                            op: m[1],
                            left: { kind: "field", path: colName, ...(entity ? { entity } : {}) },
                            right: lit(Number(m[2])),
                        },
                        atomicSqlExpr: true,
                    };
                }
            }
            if (head === "" && spans.length === 2 && spans[0].literal.text.trim().match(/^[+\-]$/) && spans[1].literal.text.trim() === "") {
                const col = unwrapExpr(spans[0].expression);
                if (ts.isPropertyAccessExpression(col)) {
                    return {
                        path,
                        value: {
                            kind: "binary",
                            op: spans[0].literal.text.trim(),
                            left: { kind: "field", path: col.name.text, ...(entity ? { entity } : {}) },
                            right: this.toExpr(spans[1].expression),
                        },
                        atomicSqlExpr: true,
                    };
                }
            }
        }
        return { path, value: this.opaque("sql expression", tpl, [{ kind: "statement" }]), atomicSqlExpr: true };
    }
    /** `const patch = {...}; if (c) patch.status = "x"; ... use(patch)` assignments between decl and use. */
    collectIncremental(decl, prefix, when, options, fields, opaqueSpreads, useSite, depth) {
        const container = enclosingBlockLike(decl);
        if (!container)
            return;
        const start = decl.getEnd();
        const end = useSite.getStart();
        const visit = (n) => {
            if (n.getEnd() < start || n.getStart() > end)
                return;
            if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.getStart() >= start && n.getEnd() <= end) {
                const l = unwrapExpr(n.left);
                if ((ts.isPropertyAccessExpression(l) || ts.isElementAccessExpression(l)) && ts.isIdentifier(unwrapExpr(l.expression))) {
                    const base = unwrapExpr(l.expression);
                    if (this.declOf(base) === decl) {
                        const cond = andWhen(when, this.conditionsBetween(n, container));
                        const key = ts.isPropertyAccessExpression(l) ? l.name.text : propKeyFromExpr(l.argumentExpression);
                        if (key === undefined) {
                            const keys = literalUnionKeys(this.checker, l.argumentExpression);
                            const tbo = { kind: "opaque", possibleKeys: keys ?? "unbounded", reason: "dynamic key assignment", exprText: compactText(n) };
                            opaqueSpreads.push(tbo);
                            if (keys)
                                for (const k of keys)
                                    fields.push(withWhen({ path: join(prefix, k), value: tbo }, cond));
                            else
                                fields.push(withWhen({ path: join(prefix, "*"), value: tbo }, cond));
                        }
                        else {
                            this.collectValue(n.right, join(prefix, key), cond, options, fields, opaqueSpreads, useSite, depth + 1);
                        }
                    }
                }
            }
            if (ts.isCallExpression(n) && n.getStart() >= start && n.getEnd() <= end) {
                // Object.assign(patch, {...})
                const callee = unwrapExpr(n.expression);
                if (ts.isPropertyAccessExpression(callee) && callee.name.text === "assign" && dottedName(callee.expression) === "Object" && n.arguments.length >= 2) {
                    const target = unwrapExpr(n.arguments[0]);
                    if (ts.isIdentifier(target) && this.declOf(target) === decl) {
                        const cond = andWhen(when, this.conditionsBetween(n, container));
                        for (const src of n.arguments.slice(1))
                            this.collectSpread(src, prefix, cond, options, fields, opaqueSpreads, useSite, depth + 1);
                    }
                }
            }
            ts.forEachChild(n, visit);
        };
        visit(container);
    }
    /** Conjunction of `if`/ternary/`&&` conditions on the path from `stop` down to `node`. */
    conditionsBetween(node, stop) {
        const conds = [];
        let child = node;
        let cur = node.parent;
        while (cur && cur !== stop) {
            if (ts.isIfStatement(cur)) {
                const c = this.toExpr(cur.expression);
                if (cur.thenStatement === child)
                    conds.unshift(c);
                else if (cur.elseStatement === child)
                    conds.unshift(negate(c));
            }
            else if (ts.isConditionalExpression(cur)) {
                const c = this.toExpr(cur.condition);
                if (cur.whenTrue === child)
                    conds.unshift(c);
                else if (cur.whenFalse === child)
                    conds.unshift(negate(c));
            }
            else if (ts.isBinaryExpression(cur) && cur.right === child) {
                if (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
                    conds.unshift(this.toExpr(cur.left));
                else if (cur.operatorToken.kind === ts.SyntaxKind.BarBarToken)
                    conds.unshift(negate(this.toExpr(cur.left)));
            }
            else if (ts.isForStatement(cur) || ts.isForOfStatement(cur) || ts.isForInStatement(cur) || ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
                if (child !== cur.initializer)
                    conds.unshift(this.opaque("inside loop", undefined, this.taint(cur)));
            }
            else if (ts.isCatchClause(cur)) {
                conds.unshift(this.opaque("inside catch", undefined, [{ kind: "opaque", reason: "exception path" }]));
            }
            else if (isFunctionLike(cur)) {
                break;
            }
            child = cur;
            cur = cur.parent;
        }
        return conds.length ? andAll(conds) : undefined;
    }
}
// ───────────────────────────── Small helpers ─────────────────────────────
function unwrapAwaitCall(node) {
    let e = unwrapExpr(node);
    while (ts.isAwaitExpression(e))
        e = unwrapExpr(e.expression);
    return ts.isCallExpression(e) ? e : undefined;
}
function isBooleanish(e) {
    if (e.kind === "literal")
        return typeof e.value === "boolean";
    if (e.kind === "unary")
        return e.op === "!";
    if (e.kind === "in")
        return true;
    if (e.kind === "binary")
        return ["===", "!==", "<", "<=", ">", ">=", "&&", "||"].includes(e.op);
    if (e.kind === "var")
        return e.valueType === "boolean";
    if (e.kind === "field")
        return e.path === ROW_EXISTS;
    return false;
}
function propKey(name) {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name))
        return name.text;
    if (ts.isComputedPropertyName(name))
        return propKeyFromExpr(name.expression);
    return undefined;
}
function propKeyFromExpr(e) {
    const u = unwrapExpr(e);
    if (ts.isStringLiteralLike(u) || ts.isNumericLiteral(u))
        return u.text;
    return undefined;
}
function join(prefix, key) {
    return prefix ? `${prefix}.${key}` : key;
}
function withWhen(fw, when) {
    return when ? { ...fw, when } : fw;
}
function andWhen(a, b) {
    if (!a)
        return b;
    if (!b)
        return a;
    return { kind: "binary", op: "&&", left: a, right: b };
}
function tagName(t) {
    const tag = unwrapExpr(t.tag);
    if (ts.isIdentifier(tag))
        return tag.text;
    if (ts.isPropertyAccessExpression(tag))
        return tag.name.text;
    return undefined;
}
function prismaAtomicOp(o) {
    if (o.properties.length !== 1)
        return undefined;
    const p = o.properties[0];
    if (!ts.isPropertyAssignment(p))
        return undefined;
    const k = propKey(p.name);
    if (k && ["increment", "decrement", "multiply", "divide", "set"].includes(k))
        return { name: k, arg: p.initializer };
    return undefined;
}
function enclosingBlockLike(node) {
    let cur = node.parent;
    while (cur) {
        if (ts.isBlock(cur) || ts.isSourceFile(cur) || isFunctionLike(cur))
            return isFunctionLike(cur) ? cur.body : cur;
        cur = cur.parent;
    }
    return undefined;
}
/** `readSources` for direct read-field references in a write RHS (counter `row.n + 1`). */
export function readSourcesOf(e) {
    const out = [];
    walkExpr(e, (x) => {
        if (x.kind === "field" && x.readId && x.path !== ROW_EXISTS)
            out.push({ readId: x.readId, path: x.path });
    });
    const seen = new Set();
    return out.filter((s) => {
        const k = `${s.readId}|${s.path}`;
        if (seen.has(k))
            return false;
        seen.add(k);
        return true;
    });
}
/** Property names of a type; `"unbounded"` for any/unknown/index signatures. */
export function typeKeys(checker, t) {
    if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
        return "unbounded";
    const members = t.isUnion() ? t.types : [t];
    const keys = new Set();
    for (const m of members) {
        if (m.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.Never))
            continue;
        if (m.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))
            return "unbounded";
        if (checker.getIndexInfosOfType(m).length > 0)
            return "unbounded";
        if (!(m.flags & ts.TypeFlags.Object) && !(m.flags & ts.TypeFlags.Intersection))
            return "unbounded";
        for (const p of checker.getPropertiesOfType(m))
            keys.add(p.name);
    }
    return [...keys].sort();
}
/** Keys from a string-literal-union-typed expression (`k: "a" | "b"`). */
export function literalUnionKeys(checker, e) {
    try {
        const t = checker.getTypeAtLocation(e);
        const members = t.isUnion() ? t.types : [t];
        const out = [];
        for (const m of members) {
            if (m.isStringLiteral())
                out.push(m.value);
            else
                return undefined;
        }
        return out.sort();
    }
    catch {
        return undefined;
    }
}
// ───────────────────────────── Waivers ─────────────────────────────
const WAIVER_RE = /\/\/\s*invar-allow\s+([A-Za-z0-9_:\-/]+)\s*:\s*(.+?)\s*$/;
export function indexWaivers(sf, rootDir) {
    const byLine = new Map();
    const lines = sf.text.split(/\r?\n/);
    const file = relFile(rootDir, sf.fileName);
    lines.forEach((text, i) => {
        const m = WAIVER_RE.exec(text);
        if (!m)
            return;
        const col = text.indexOf("//") + 1;
        const w = { rule: m[1], reason: m[2], span: { file, line: i + 1, col } };
        byLine.set(i + 1, [...(byLine.get(i + 1) ?? []), w]);
    });
    return { byLine };
}
/**
 * Waivers attached to the statement containing `node`: on the contiguous comment lines directly
 * above it, or anywhere within its line range (trailing comments).
 */
export function waiversFor(index, node) {
    if (index.byLine.size === 0)
        return [];
    let stmt = node;
    while (stmt.parent && !ts.isBlock(stmt.parent) && !ts.isSourceFile(stmt.parent) && !ts.isCaseClause(stmt.parent) && !ts.isDefaultClause(stmt.parent)) {
        if (isFunctionLike(stmt.parent))
            break;
        stmt = stmt.parent;
    }
    const sf = node.getSourceFile();
    const startLine = sf.getLineAndCharacterOfPosition(stmt.getStart(sf)).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(stmt.getEnd()).line + 1;
    const out = [];
    for (let l = startLine; l <= endLine; l++)
        out.push(...(index.byLine.get(l) ?? []));
    // Contiguous comment block directly above.
    const lines = sf.text.split(/\r?\n/);
    for (let l = startLine - 1; l >= 1; l--) {
        const text = lines[l - 1].trim();
        if (!text.startsWith("//") && !text.startsWith("/*") && !text.startsWith("*"))
            break;
        out.push(...(index.byLine.get(l) ?? []));
    }
    return out.sort((a, b) => a.span.line - b.span.line);
}
//# sourceMappingURL=values.js.map