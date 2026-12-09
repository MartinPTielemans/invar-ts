/**
 * Layer 2 rules DSL (`invar.rules.ts`). Pure runtime — zero `typescript` / ORM imports, zero handler imports.
 *
 * ```ts
 * export default defineRules(
 *   entity<Invoice>("invoices",
 *     lifecycle({ field: "status", initial: ["draft"], moves: { draft: ["sent"], sent: ["paid", "void"] } }),
 *     row({ nonNegative: (r) => r.total >= 0 }),
 *     frozen(["total"], { when: (r) => r.status !== "draft" }),
 *     unique(["number"]),
 *     scoped({ by: "orgId" }),
 *   ),
 * );
 * ```
 *
 * The produced `RulesSpec` is JSON-serializable; runtime predicate functions are kept off-object and
 * reachable through `getEntityRuntime()` for `audit()` / runtime hooks.
 */
import { parsePredicateSource } from "./predicate.js";
const RUNTIME = new WeakMap();
/** Runtime predicate functions for an entity rules object (for `audit()` / runtime hooks). */
export function getEntityRuntime(spec) {
    return RUNTIME.get(spec);
}
function fnExpr(fn) {
    if (!fn)
        return {};
    const text = Function.prototype.toString.call(fn);
    return { expr: parsePredicateSource(text), text };
}
function cleanRecord(r) {
    if (!r)
        return undefined;
    const out = {};
    for (const [k, v] of Object.entries(r))
        if (Array.isArray(v))
            out[k] = [...v];
    return out;
}
export function lifecycle(opts) {
    const spec = {
        kind: "lifecycle",
        field: opts.field,
        ...(opts.states ? { states: [...opts.states] } : {}),
        initial: [...opts.initial],
        moves: cleanRecord(opts.moves) ?? {},
        ...(opts.legacy ? { legacy: cleanRecord(opts.legacy) } : {}),
        ...(opts.terminal ? { terminal: [...opts.terminal] } : {}),
        ...(opts.assertAtomic !== undefined ? { assertAtomic: opts.assertAtomic } : {}),
        ...(opts.allowedWriters ? { allowedWriters: [...opts.allowedWriters] } : {}),
    };
    return { kind: "lifecycle", spec };
}
/** Row invariants: `row({ nonNegative: (r) => r.total >= 0 })`. */
export function row(preds) {
    const specs = Object.entries(preds).map(([name, fn]) => {
        const { expr, text } = fnExpr(fn);
        return { name, ...(expr ? { expr } : {}), ...(text ? { sourceText: text } : {}) };
    });
    return { kind: "row", specs, fns: preds };
}
export function frozen(fields, opts = {}) {
    const { expr, text } = fnExpr(opts.when);
    const spec = {
        kind: "frozen",
        name: opts.name ?? `frozen(${fields.join(",")})`,
        fields: [...fields],
        ...(expr ? { when: expr } : {}),
        ...(text ? { whenSourceText: text } : {}),
    };
    return { kind: "frozen", spec, when: opts.when };
}
export function unique(fields, opts = {}) {
    const { expr, text } = fnExpr(opts.where);
    const spec = {
        kind: "unique",
        name: opts.name ?? `unique(${fields.join(",")})`,
        fields: [...fields],
        ...(expr ? { where: expr } : {}),
        ...(text ? { whereSourceText: text } : {}),
    };
    return { kind: "unique", spec, where: opts.where };
}
export function scoped(opts) {
    return { kind: "scoped", spec: { kind: "scoped", by: opts.by, ...(opts.via ? { via: [...opts.via] } : {}) } };
}
/** Runtime-only invariant checked by `wrapStoreWithInvariantChecks` / runtime hooks. */
export function audit(name, fn, opts = {}) {
    return {
        kind: "audit",
        spec: {
            kind: "audit",
            name,
            ...(opts.description ? { description: opts.description } : {}),
            ...(opts.runtimeWired !== undefined ? { runtimeWired: opts.runtimeWired } : {}),
        },
        fn,
    };
}
const DRIZZLE_NAME = Symbol.for("drizzle:Name");
export function entityName(ref) {
    if (typeof ref === "string")
        return ref;
    const r = ref;
    const candidates = [r[DRIZZLE_NAME], r.tableName, r.modelName, r._?.name, r.name, r.$name];
    for (const c of candidates)
        if (typeof c === "string" && c.length > 0)
            return c;
    throw new Error("entity(): could not determine entity name; pass a string name");
}
export function entity(ref, ...rules) {
    const name = entityName(ref);
    const lifecycles = [];
    const rows = [];
    const frozenRules = [];
    const uniques = [];
    const audits = [];
    let scopedRule;
    const rt = { rows: {}, frozenWhen: {}, uniqueWhere: {}, audits: {} };
    for (const r of rules) {
        switch (r.kind) {
            case "lifecycle":
                lifecycles.push(r.spec);
                break;
            case "row":
                rows.push(...r.specs);
                Object.assign(rt.rows, r.fns);
                break;
            case "frozen":
                frozenRules.push(r.spec);
                if (r.when)
                    rt.frozenWhen[r.spec.name] = r.when;
                break;
            case "unique":
                uniques.push(r.spec);
                if (r.where)
                    rt.uniqueWhere[r.spec.name] = r.where;
                break;
            case "scoped":
                scopedRule = r.spec;
                break;
            case "audit":
                audits.push(r.spec);
                if (r.fn)
                    rt.audits[r.spec.name] = r.fn;
                break;
        }
    }
    const spec = {
        entity: name,
        lifecycles,
        rows,
        frozen: frozenRules,
        unique: uniques,
        ...(scopedRule ? { scoped: scopedRule } : {}),
        audits,
    };
    RUNTIME.set(spec, rt);
    return spec;
}
function mergeEntity(a, b) {
    const merged = {
        entity: a.entity,
        lifecycles: [...a.lifecycles, ...b.lifecycles],
        rows: [...a.rows, ...b.rows],
        frozen: [...a.frozen, ...b.frozen],
        unique: [...a.unique, ...b.unique],
        ...(b.scoped ?? a.scoped ? { scoped: b.scoped ?? a.scoped } : {}),
        audits: [...a.audits, ...b.audits],
    };
    const ra = RUNTIME.get(a);
    const rb = RUNTIME.get(b);
    if (ra || rb) {
        RUNTIME.set(merged, {
            rows: { ...ra?.rows, ...rb?.rows },
            frozenWhen: { ...ra?.frozenWhen, ...rb?.frozenWhen },
            uniqueWhere: { ...ra?.uniqueWhere, ...rb?.uniqueWhere },
            audits: { ...ra?.audits, ...rb?.audits },
        });
    }
    return merged;
}
/** `defineRules(entity(...), entity(...))` or `defineRules({ name, entities: [...] })`. */
export function defineRules(...args) {
    const opts = args.length === 1 && "entities" in args[0] && Array.isArray(args[0].entities) && !("lifecycles" in args[0])
        ? args[0]
        : { entities: args };
    const entities = {};
    for (const e of opts.entities)
        entities[e.entity] = entities[e.entity] ? mergeEntity(entities[e.entity], e) : e;
    return { name: opts.name ?? "invar.rules", ...(opts.sourceFile ? { sourceFile: opts.sourceFile } : {}), entities };
}
/** Owner fields per entity from `scoped({ by, via })`. */
export function ownerFieldsFromRules(rules) {
    const out = new Map();
    for (const [name, e] of Object.entries(rules?.entities ?? {})) {
        if (!e.scoped)
            continue;
        out.set(name, new Set([e.scoped.by, ...(e.scoped.via ?? [])]));
    }
    return out;
}
//# sourceMappingURL=spec.js.map