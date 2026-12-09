/**
 * Standalone SMT-LIB2 encoder over the pure Facts IR (decoupled from `ParsedFlow`).
 *
 * - Per-entity row namespaces: `e_<entity>_old_<field>`, `e_<entity>_new_<field>`, `e_<entity>_<side>_present`.
 * - Ints, bools, finite enums (interned to ints with domain constraints), `null` / `absent` flags.
 * - `TypeBoundedOpaque` payloads are havoc over `possibleKeys` (only those keys may change).
 * - Every havoc introduced for an opaque expression is recorded in `opaqueVars`, and every defined
 *   variable records its syntactic dependencies so callers can compute the dependency cone of a
 *   violated postcondition (the `opaqueVars` soundness contract).
 */
const SYMBOL_BASE = 1_000_000;
function sanitize(s) {
    return s.replace(/\./g, "__").replace(/[^A-Za-z0-9_]/g, "_");
}
export const smtInt = (n) => (n < 0 ? `(- ${Math.abs(n)})` : String(n));
export const smtAnd = (parts) => parts.length === 0 ? "true" : parts.length === 1 ? parts[0] : `(and ${parts.join(" ")})`;
export const smtOr = (parts) => parts.length === 0 ? "false" : parts.length === 1 ? parts[0] : `(or ${parts.join(" ")})`;
export const smtNot = (p) => (p === "true" ? "false" : p === "false" ? "true" : `(not ${p})`);
function walk(e, visit, parent) {
    visit(e, parent);
    if (e.kind === "unary")
        walk(e.arg, visit, e);
    else if (e.kind === "binary") {
        walk(e.left, visit, e);
        walk(e.right, visit, e);
    }
    else if (e.kind === "in")
        walk(e.target, visit, e);
}
export class SmtEncoder {
    entities;
    readEntity;
    declared = new Map();
    symbols = new Map();
    boolHints = new Set();
    flagHints = new Set();
    deps = new Map();
    enumDomains = new Map();
    /** Row field paths referenced per entity (so writes can frame every tracked field). */
    tracked = new Map();
    opaqueCounter = 0;
    /** Havoc variable → the opaque expression text it stands for. */
    opaqueVars = new Map();
    constructor(opts) {
        this.entities = opts.entities;
        this.readEntity = opts.readEntity ?? (() => undefined);
    }
    // ---------------------------------------------------------------- naming
    sym(s) {
        let id = this.symbols.get(s);
        if (id === undefined) {
            id = SYMBOL_BASE + this.symbols.size;
            this.symbols.set(s, id);
        }
        return id;
    }
    /** Reverse lookup for counterexample rendering. */
    unsym(n) {
        for (const [k, v] of this.symbols)
            if (v === n)
                return k;
        return undefined;
    }
    declare(name, sort) {
        if (!this.declared.has(name))
            this.declared.set(name, sort);
        return name;
    }
    sortOf(name) {
        return this.declared.get(name);
    }
    fieldKey(entity, path) {
        return `f:${entity}.${path}`;
    }
    fieldSort(entity, path) {
        if (this.entities[entity]?.enumFields[path])
            return "Int";
        return this.boolHints.has(this.fieldKey(entity, path)) ? "Bool" : "Int";
    }
    rowVar(entity, path, side) {
        const name = `e_${sanitize(entity)}_${side}_${sanitize(path)}`;
        this.track(entity, path);
        const dom = this.entities[entity]?.enumFields[path];
        if (dom)
            this.enumDomains.set(name, dom);
        return this.declare(name, this.fieldSort(entity, path));
    }
    rowFlag(entity, path, side, flag) {
        this.track(entity, path);
        return this.declare(`e_${sanitize(entity)}_${side}_${sanitize(path)}__${flag}`, "Bool");
    }
    presentVar(entity, side) {
        return this.declare(`e_${sanitize(entity)}_${side}_present`, "Bool");
    }
    track(entity, path) {
        const set = this.tracked.get(entity) ?? new Set();
        set.add(path);
        this.tracked.set(entity, set);
    }
    trackedFields(entity) {
        return [...(this.tracked.get(entity) ?? [])].sort();
    }
    externalVar(scope, path, sortHint) {
        return this.declare(`x_${sanitize(scope)}_${sanitize(path)}`, sortHint);
    }
    flagsTracked(entity, path) {
        return this.flagHints.has(this.fieldKey(entity, path)) || (this.entities[entity]?.nullableFields.includes(path) ?? false);
    }
    havoc(sort, text) {
        const name = this.declare(`o_${++this.opaqueCounter}`, sort);
        this.opaqueVars.set(name, text);
        return name;
    }
    // ---------------------------------------------------------------- hints
    resolveEntity(e, env) {
        if (e.entity)
            return e.entity;
        if (e.readId)
            return this.readEntity(e.readId);
        return env.entity;
    }
    /** Pre-pass: infer boolean-typed fields/params and fields compared to `null`/`absent`. */
    prepare(exprs, entity, writes = []) {
        const keyOf = (e) => {
            if (e.kind === "field") {
                const ent = e.entity ?? (e.readId ? this.readEntity(e.readId) : undefined) ?? entity;
                return this.fieldKey(ent, e.path);
            }
            if (e.kind === "param")
                return `p:${e.name}`;
            if (e.kind === "var")
                return `v:${e.name}`;
            return undefined;
        };
        const boolPos = (e) => {
            const k = keyOf(e);
            if (k)
                this.boolHints.add(k);
        };
        const visitTop = (root) => {
            boolPos(root);
            walk(root, (n) => {
                if (n.kind === "unary" && n.op === "!")
                    boolPos(n.arg);
                if (n.kind === "binary" && (n.op === "&&" || n.op === "||")) {
                    boolPos(n.left);
                    boolPos(n.right);
                }
                if (n.kind === "binary" && (n.op === "===" || n.op === "!==")) {
                    const isBoolLit = (x) => x.kind === "literal" && typeof x.value === "boolean";
                    const isFlag = (x) => x.kind === "null" || x.kind === "absent";
                    if (isBoolLit(n.left))
                        boolPos(n.right);
                    if (isBoolLit(n.right))
                        boolPos(n.left);
                    const k = isFlag(n.left) ? keyOf(n.right) : isFlag(n.right) ? keyOf(n.left) : undefined;
                    if (k)
                        this.flagHints.add(k);
                }
            });
        };
        for (const e of exprs)
            if (e)
                visitTop(e);
        for (const w of writes) {
            const all = [...w.fields, ...(w.createFields ?? []), ...(w.onConflict?.updateFields ?? [])];
            for (const f of all) {
                const k = this.fieldKey(w.entity, f.path);
                if (f.value.kind === "literal" && typeof f.value.value === "boolean")
                    this.boolHints.add(k);
                if (f.value.kind === "null" || f.value.kind === "absent")
                    this.flagHints.add(k);
                if (f.when)
                    visitTop(f.when);
            }
            for (const g of [...w.guards, ...(w.onConflict?.updateGuards ?? [])])
                visitTop(g.predicate);
        }
    }
    // ---------------------------------------------------------------- expressions
    coerce(enc, sort) {
        if (enc.sort === sort)
            return enc;
        if (sort === "Bool")
            return { smt: `(not (= ${enc.smt} 0))`, sort, vars: enc.vars };
        return { smt: `(ite ${enc.smt} 1 0)`, sort, vars: enc.vars };
    }
    encodeBool(e, env) {
        return this.coerce(this.encode(e, env, "Bool"), "Bool");
    }
    literal(v, want) {
        if (typeof v === "boolean")
            return { smt: v ? "true" : "false", sort: "Bool", vars: new Set() };
        if (typeof v === "number") {
            if (!Number.isInteger(v)) {
                const h = this.havoc(want ?? "Int", `non-integer literal ${v}`);
                return { smt: h, sort: want ?? "Int", vars: new Set([h]) };
            }
            return { smt: smtInt(v), sort: "Int", vars: new Set() };
        }
        return { smt: smtInt(this.sym(v)), sort: "Int", vars: new Set() };
    }
    nullCheck(target, flag, env) {
        if (target.kind === "field") {
            const ent = this.resolveEntity(target, env);
            if (ent === env.entity) {
                const v = this.rowFlag(ent, target.path, env.side, flag);
                return { smt: v, sort: "Bool", vars: new Set([v]) };
            }
            const v = this.declare(`x_${sanitize(target.readId ?? ent ?? "ext")}_${sanitize(target.path)}__${flag}`, "Bool");
            return { smt: v, sort: "Bool", vars: new Set([v]) };
        }
        if (target.kind === "param" || target.kind === "var") {
            const v = this.declare(`${target.kind === "param" ? "p" : "v"}_${sanitize(target.name)}__${flag}`, "Bool");
            return { smt: v, sort: "Bool", vars: new Set([v]) };
        }
        if (target.kind === "null")
            return { smt: flag === "null" ? "true" : "false", sort: "Bool", vars: new Set() };
        if (target.kind === "absent")
            return { smt: flag === "absent" ? "true" : "false", sort: "Bool", vars: new Set() };
        if (target.kind === "literal")
            return { smt: "false", sort: "Bool", vars: new Set() };
        const h = this.havoc("Bool", `${flag} check on ${target.kind}`);
        return { smt: h, sort: "Bool", vars: new Set([h]) };
    }
    encode(e, env, want) {
        switch (e.kind) {
            case "literal":
                return this.literal(e.value, want);
            case "null":
            case "absent": {
                // A bare null/absent outside a comparison is not encodable as a value.
                const h = this.havoc(want ?? "Int", e.kind);
                return { smt: h, sort: want ?? "Int", vars: new Set([h]) };
            }
            case "field": {
                const ent = this.resolveEntity(e, env);
                if (ent === env.entity) {
                    const v = this.rowVar(ent, e.path, env.side);
                    return { smt: v, sort: this.declared.get(v), vars: new Set([v]) };
                }
                const sort = ent && this.entities[ent]?.enumFields[e.path] ? "Int" : (ent && this.boolHints.has(this.fieldKey(ent, e.path))) ? "Bool" : (want ?? "Int");
                const v = this.externalVar(e.readId ?? ent ?? "ext", e.path, sort);
                return { smt: v, sort: this.declared.get(v), vars: new Set([v]) };
            }
            case "param": {
                const sort = this.boolHints.has(`p:${e.name}`) ? "Bool" : (want ?? "Int");
                const v = this.declare(`p_${sanitize(e.name)}`, sort);
                return { smt: v, sort: this.declared.get(v), vars: new Set([v]) };
            }
            case "var": {
                const sort = e.valueType === "boolean" || this.boolHints.has(`v:${e.name}`) ? "Bool" : (want ?? "Int");
                const v = this.declare(`v_${sanitize(e.name)}`, sort);
                return { smt: v, sort: this.declared.get(v), vars: new Set([v]) };
            }
            case "opaque": {
                const h = this.havoc(want ?? "Int", e.exprText ?? e.reason);
                return { smt: h, sort: want ?? "Int", vars: new Set([h]) };
            }
            case "unary": {
                if (e.op === "!") {
                    const a = this.encodeBool(e.arg, env);
                    return { smt: smtNot(a.smt), sort: "Bool", vars: a.vars };
                }
                const a = this.coerce(this.encode(e.arg, env, "Int"), "Int");
                return { smt: `(- ${a.smt})`, sort: "Int", vars: a.vars };
            }
            case "in": {
                const t = this.coerce(this.encode(e.target, env, "Int"), "Int");
                const parts = e.values.map((v) => `(= ${t.smt} ${this.coerce(this.literal(v), t.sort).smt})`);
                return { smt: smtOr(parts), sort: "Bool", vars: t.vars };
            }
            case "binary":
                return this.encodeBinary(e, env);
        }
    }
    encodeBinary(e, env) {
        const union = (a, b) => new Set([...a.vars, ...b.vars]);
        switch (e.op) {
            case "&&":
            case "||": {
                const l = this.encodeBool(e.left, env);
                const r = this.encodeBool(e.right, env);
                return { smt: `(${e.op === "&&" ? "and" : "or"} ${l.smt} ${r.smt})`, sort: "Bool", vars: union(l, r) };
            }
            case "===":
            case "!==": {
                const flagSide = (x) => x.kind === "null" || x.kind === "absent";
                let enc;
                if (flagSide(e.right) && !flagSide(e.left))
                    enc = this.nullCheck(e.left, e.right.kind, env);
                else if (flagSide(e.left) && !flagSide(e.right))
                    enc = this.nullCheck(e.right, e.left.kind, env);
                else {
                    const boolish = (x) => x.kind === "literal" && typeof x.value === "boolean";
                    const want = boolish(e.left) || boolish(e.right) ? "Bool" : undefined;
                    const l = this.encode(e.left, env, want);
                    let r = this.encode(e.right, env, l.sort);
                    if (l.sort !== r.sort)
                        r = this.coerce(r, l.sort);
                    enc = { smt: `(= ${l.smt} ${r.smt})`, sort: "Bool", vars: union(l, r) };
                }
                return e.op === "===" ? enc : { smt: smtNot(enc.smt), sort: "Bool", vars: enc.vars };
            }
            case "<":
            case "<=":
            case ">":
            case ">=": {
                const l = this.coerce(this.encode(e.left, env, "Int"), "Int");
                const r = this.coerce(this.encode(e.right, env, "Int"), "Int");
                return { smt: `(${e.op} ${l.smt} ${r.smt})`, sort: "Bool", vars: union(l, r) };
            }
            case "+":
            case "-":
            case "*":
            case "/": {
                const l = this.coerce(this.encode(e.left, env, "Int"), "Int");
                const r = this.coerce(this.encode(e.right, env, "Int"), "Int");
                const op = e.op === "/" ? "div" : e.op;
                return { smt: `(${op} ${l.smt} ${r.smt})`, sort: "Int", vars: union(l, r) };
            }
        }
    }
    // ---------------------------------------------------------------- dependencies
    define(name, rhs, vars, out) {
        const set = this.deps.get(name) ?? new Set();
        for (const v of vars)
            if (v !== name)
                set.add(v);
        this.deps.set(name, set);
        out.push(`(= ${name} ${rhs})`);
    }
    /** Transitive syntactic dependency cone of the given variables. */
    cone(vars) {
        const out = new Set();
        const stack = [...vars];
        while (stack.length) {
            const v = stack.pop();
            if (out.has(v))
                continue;
            out.add(v);
            for (const d of this.deps.get(v) ?? [])
                stack.push(d);
        }
        return out;
    }
    /** Opaque vars in the cone of `vars`, with their expression text. */
    opaqueInCone(vars) {
        const cone = this.cone(vars);
        return [...cone].filter((v) => this.opaqueVars.has(v)).map((v) => ({ name: v, text: this.opaqueVars.get(v) }));
    }
    // ---------------------------------------------------------------- guards & writes
    encodeGuards(guards, entity) {
        const parts = guards.map((g) => this.encodeBool(g.predicate, { entity, side: "old" }));
        return { smt: smtAnd(parts.map((p) => p.smt)), sort: "Bool", vars: new Set(parts.flatMap((p) => [...p.vars])) };
    }
    valueEnc(v, entity, sort, path) {
        if (v.kind === "opaque") {
            const h = this.havoc(sort, `${path} = ${v.exprText ?? v.reason}`);
            return { smt: h, sort, vars: new Set([h]) };
        }
        return this.coerce(this.encode(v, { entity, side: "old" }, sort), sort);
    }
    /**
     * Encodes the transition of `w` on the row of `entity` (normally `w.entity`) as assertions defining
     * every tracked `new` variable from `old` variables. Must be called after posts/guards were encoded.
     */
    encodeWrite(w, extraPaths = []) {
        const ent = w.entity;
        for (const p of extraPaths)
            this.track(ent, p);
        const out = [];
        const pOld = this.presentVar(ent, "old");
        const pNew = this.presentVar(ent, "new");
        const written = new Set();
        if (w.op === "delete") {
            out.push(pOld, smtNot(pNew));
            this.deps.set(pNew, new Set());
            return { assertions: out, written };
        }
        const schema = this.entities[ent];
        const identity = new Set(schema?.identity ?? []);
        const spreadKeys = new Set();
        let spreadUnbounded = false;
        const spreadText = [];
        for (const o of w.opaqueSpreads ?? []) {
            spreadText.push(o.exprText ?? o.reason);
            if (o.possibleKeys === "unbounded")
                spreadUnbounded = true;
            else
                for (const k of o.possibleKeys)
                    spreadKeys.add(k);
        }
        const fromList = (list, unsetMode) => (path, sort, part) => {
            const exact = list.find((f) => f.path === path);
            const oldVar = () => {
                const v = part === "value" ? this.rowVar(ent, path, "old") : this.rowFlag(ent, path, "old", part);
                return { smt: v, sort: part === "value" ? sort : "Bool", vars: new Set([v]) };
            };
            const unset = () => {
                if (unsetMode === "keep" || identity.has(path))
                    return oldVar();
                if (part === "absent")
                    return { smt: "true", sort: "Bool", vars: new Set() };
                if (part === "null")
                    return { smt: "false", sort: "Bool", vars: new Set() };
                const h = this.havoc(sort, `${path} omitted (absent)`);
                return { smt: h, sort, vars: new Set([h]) };
            };
            if (!exact) {
                const overlapping = list.find((f) => f.path.startsWith(`${path}.`) || path.startsWith(`${f.path}.`));
                if (overlapping) {
                    if (part !== "value") {
                        const h = this.havoc("Bool", `${path} via nested write ${overlapping.path}`);
                        return { smt: h, sort: "Bool", vars: new Set([h]) };
                    }
                    const h = this.havoc(sort, `${path} via nested write ${overlapping.path}`);
                    return { smt: h, sort, vars: new Set([h]) };
                }
                return unset();
            }
            written.add(path);
            let enc;
            const v = exact.value;
            if (part === "value") {
                if (v.kind === "null" || v.kind === "absent") {
                    // Value is irrelevant once the flag is set; without tracked flags it is unknown.
                    enc = this.flagsTracked(ent, path) ? oldVar() : (() => {
                        const h = this.havoc(sort, `${path} = ${v.kind}`);
                        return { smt: h, sort, vars: new Set([h]) };
                    })();
                }
                else
                    enc = this.valueEnc(v, ent, sort, path);
            }
            else {
                const isFlag = v.kind === part;
                const otherFlag = (v.kind === "null" || v.kind === "absent") && v.kind !== part;
                if (v.kind === "opaque") {
                    const h = this.havoc("Bool", `${path} = ${v.exprText ?? v.reason} (${part})`);
                    enc = { smt: h, sort: "Bool", vars: new Set([h]) };
                }
                else
                    enc = { smt: isFlag ? "true" : otherFlag ? "false" : "false", sort: "Bool", vars: new Set() };
            }
            if (exact.when) {
                const c = this.encodeBool(exact.when, { entity: ent, side: "old" });
                const els = unsetMode === "keep" ? oldVar() : unset();
                enc = { smt: `(ite ${c.smt} ${enc.smt} ${els.smt})`, sort: enc.sort, vars: new Set([...c.vars, ...enc.vars, ...els.vars]) };
            }
            return enc;
        };
        const keepAll = (path, sort, part) => {
            const v = part === "value" ? this.rowVar(ent, path, "old") : this.rowFlag(ent, path, "old", part);
            return { smt: v, sort: part === "value" ? sort : "Bool", vars: new Set([v]) };
        };
        let branch;
        let presentPre;
        switch (w.op) {
            case "insert":
                presentPre = smtNot(pOld);
                branch = fromList(w.fields, "absent");
                break;
            case "patch":
                presentPre = pOld;
                branch = fromList(w.fields, "keep");
                break;
            case "replace":
                presentPre = pOld;
                branch = fromList(w.fields, "absent");
                break;
            case "upsert": {
                const create = fromList(w.createFields ?? w.fields, "absent");
                const conflictUpdate = w.onConflict?.mode === "update";
                const upd = conflictUpdate ? fromList(w.onConflict?.updateFields ?? [], "keep") : keepAll;
                const ug = conflictUpdate && w.onConflict?.updateGuards?.length ? this.encodeGuards(w.onConflict.updateGuards, ent) : undefined;
                branch = (path, sort, part) => {
                    const c = create(path, sort, part);
                    let u = upd(path, sort, part);
                    if (ug) {
                        const k = keepAll(path, sort, part);
                        u = { smt: `(ite ${ug.smt} ${u.smt} ${k.smt})`, sort: u.sort, vars: new Set([...ug.vars, ...u.vars, ...k.vars]) };
                    }
                    return { smt: `(ite ${pOld} ${u.smt} ${c.smt})`, sort: c.sort, vars: new Set([pOld, ...c.vars, ...u.vars]) };
                };
                break;
            }
        }
        if (presentPre)
            out.push(presentPre);
        out.push(pNew);
        this.deps.set(pNew, new Set());
        for (const path of this.trackedFields(ent)) {
            const sort = this.fieldSort(ent, path);
            const parts = this.flagsTracked(ent, path) ? ["value", "null", "absent"] : ["value"];
            // Ensure flag vars exist for every side when tracked.
            for (const part of parts) {
                const nv = part === "value" ? this.rowVar(ent, path, "new") : this.rowFlag(ent, path, "new", part);
                let enc = branch(path, sort, part);
                const spreadHits = spreadUnbounded || [...spreadKeys].some((k) => k === path || path.startsWith(`${k}.`) || k.startsWith(`${path}.`));
                if (spreadHits && !identity.has(path)) {
                    const hb = this.havoc("Bool", `spread ${spreadText.join(", ") || "opaque"} touches ${path}`);
                    const hv = this.havoc(part === "value" ? sort : "Bool", `spread ${spreadText.join(", ") || "opaque"} value of ${path}`);
                    enc = { smt: `(ite ${hb} ${hv} ${enc.smt})`, sort: enc.sort, vars: new Set([hb, hv, ...enc.vars]) };
                    written.add(path);
                }
                this.define(nv, enc.smt, enc.vars, out);
            }
        }
        return { assertions: out, written };
    }
    // ---------------------------------------------------------------- output
    declarations() {
        return [...this.declared].map(([n, s]) => `(declare-const ${n} ${s})`);
    }
    /** Enum domain constraints for every declared enum-backed variable. */
    domainAssertions() {
        const out = [];
        for (const [name, dom] of this.enumDomains) {
            if (!this.declared.has(name) || dom.length === 0)
                continue;
            out.push(smtOr(dom.map((d) => `(= ${name} ${smtInt(this.sym(d))})`)));
        }
        return out;
    }
    declaredNames() {
        return [...this.declared.keys()];
    }
    /** Renders a raw SMT model value, mapping interned symbols back to strings. */
    renderValue(raw) {
        const s = raw.trim();
        const neg = s.match(/^\(\s*-\s*(\d+)\s*\)$/);
        const n = neg ? -Number(neg[1]) : /^-?\d+$/.test(s) ? Number(s) : NaN;
        if (!Number.isNaN(n)) {
            const name = n >= SYMBOL_BASE ? this.unsym(n) : undefined;
            return name !== undefined ? JSON.stringify(name) : String(n);
        }
        return s;
    }
}
//# sourceMappingURL=encode.js.map