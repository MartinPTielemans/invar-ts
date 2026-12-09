/**
 * Formal Owicki-Gries interference-freedom (`computeStableGuards`).
 *
 * Upgrades a `stale` guard `g` on write `W` to `stable` iff, for every non-atomic source read `R`
 * of `g`, every writer `W' ∈ Writers(entityOf(R))` (including a second concurrent instance of `W`)
 * satisfies `{g ∧ atomicGuards(W')} W' {g}`, and every stale-RHS field `f` of `W` is preserved by every
 * writer of `entityOf(R_f)`. Only `atomicGuards(W')` are assumed (no fixpoint over `stable`).
 */
import { atomicGuards, classifyRead, } from "../analysis/classifier.js";
import { allFieldWrites, fieldRefs, isUnboundedOpaqueWriter, updateFieldWrites, writesPath, } from "../analysis/context.js";
import { scopeChain } from "../analysis/cfg.js";
import { SmtEncoder, smtNot } from "./encode.js";
import { definiteSet, fromSet, isPureOver, matchField, toSet } from "./finite.js";
export const CLOSED_WORLD_ASSUMPTION = "Interference-freedom (stable guards) assumes a closed write census: every writer of each entity was discovered by an adapter; unrecognized store handles would invalidate `stable` proofs.";
const OK = { ok: true };
function entityResolver(idx) {
    return (e, fallback) => e.entity ?? (e.readId ? idx.reads.get(e.readId)?.entity : undefined) ?? fallback;
}
/** True ONLY for a row-absence guard (`!row.$exists` or `row.$exists === false`), NOT nullable column checks (`row.completedAt === null`). */
function isAbsenceGuard(g, gi) {
    const p = g.predicate;
    if (p.kind === "unary" && p.op === "!" && p.arg.kind === "field" && p.arg.path === "$exists")
        return true;
    if (p.kind === "binary" && p.op === "===") {
        const f = p.left.kind === "field" ? p.left : p.right.kind === "field" ? p.right : undefined;
        const other = f === p.left ? p.right : p.left;
        if (f?.path === "$exists" && ((other.kind === "literal" && other.value === false) || other.kind === "null" || other.kind === "absent"))
            return true;
    }
    return gi?.role === "existence" && p.kind === "unary" && p.op === "!";
}
/** Pure positive existence check (`row.$exists` only): only a `delete` can falsify it. */
function isPurePresenceGuard(g, gi, idx, entity) {
    if (isAbsenceGuard(g, gi))
        return false;
    const fields = [...new Set(fieldRefs(g.predicate, idx, entity).filter((r) => r.entity === entity).map((r) => r.path))];
    return fields.length === 1 && fields[0] === "$exists";
}
/** Handler-level forbidders (b): non-read External or immediate Invoke in W's handler. */
function handlerForbids(idx, w) {
    const chain = scopeChain(idx, w.scopeId);
    const root = chain[chain.length - 1]?.id;
    const ids = new Set();
    for (const s of idx.facts.scopes) {
        if (s.handler === w.handler)
            ids.add(s.id);
        else if (root !== undefined && scopeChain(idx, s.id).some((x) => x.id === root))
            ids.add(s.id);
    }
    const ext = idx.facts.externals.find((x) => ids.has(x.scopeId) && x.effect !== "read");
    if (ext)
        return `handler has External ${ext.label} (effect ${ext.effect})`;
    const inv = idx.facts.invokes.find((i) => ids.has(i.callerScopeId) && i.enqueue === "immediate");
    if (inv)
        return `handler has immediate Invoke ${inv.callee}`;
    return undefined;
}
function entityForbids(idx, entity, mode) {
    if (mode !== "presenceOnly") {
        const opaque = (idx.writersByEntity.get(entity) ?? []).find((w) => {
            if (!isUnboundedOpaqueWriter(w))
                return false;
            // An `insert` (or `upsert` with `doNothing`) creates new rows and never mutates existing rows.
            if (mode === "positive" && (w.op === "insert" || (w.op === "upsert" && w.onConflict?.mode !== "update")))
                return false;
            // An absence guard (`!row.$exists`) is only affected by `insert`/`upsert`, not `patch`/`replace`.
            if (mode === "absence" && (w.op === "patch" || w.op === "replace" || w.op === "delete"))
                return false;
            return true;
        });
        if (opaque)
            return `unbounded OPAQUE writer ${opaque.handler} (${opaque.id}) on ${entity}`;
    }
    const esc = idx.facts.handleEscapes.find((h) => h.entities === "all" || h.entities.includes(entity));
    if (esc)
        return `HandleEscape at ${esc.file}:${esc.line} may write ${entity}`;
    return undefined;
}
export class InterferenceChecker {
    result;
    session;
    constructor(result, session) {
        this.result = result;
        this.session = session;
    }
    get idx() {
        return this.result.index;
    }
    matcherFor(path, entity) {
        const res = entityResolver(this.idx);
        return matchField(path, (e) => res(e, entity), entity);
    }
    /** Single enum field `f` such that `g` is pure over it (finite-set fast path). */
    pureEnumField(g, entity) {
        const schema = this.idx.entity(entity);
        if (!schema)
            return undefined;
        const paths = [...new Set(fieldRefs(g, this.idx, entity).filter((r) => r.entity === entity).map((r) => r.path))];
        if (paths.length !== 1)
            return undefined;
        const domain = schema.enumFields[paths[0]];
        if (!domain)
            return undefined;
        const match = this.matcherFor(paths[0], entity);
        return isPureOver(g, match) ? { path: paths[0], domain, match } : undefined;
    }
    async smtUnsat(build, prepareExprs, entity, writes) {
        const enc = new SmtEncoder({ entities: this.idx.facts.entities, readEntity: (id) => this.idx.reads.get(id)?.entity });
        enc.prepare(prepareExprs, entity, writes);
        const assertions = build(enc);
        const all = [...enc.domainAssertions(), ...assertions].filter((a) => a !== "true");
        const [r] = await this.session.check([{ decls: enc.declarations(), assertions: all }]);
        return r.status === "unsat" ? true : r.status === "sat" ? false : undefined;
    }
    /** `g ∧ atomicGuards(W')` is unsatisfiable (on the shared row). */
    async preUnsat(g, g2, entity) {
        const pure = this.pureEnumField(g, entity);
        if (pure) {
            const s = definiteSet([g], pure.match, pure.domain);
            const from2 = fromSet(g2.map((x) => x.predicate), pure.match, pure.domain);
            if ([...s].every((x) => !from2.has(x)))
                return true;
        }
        const r = await this.smtUnsat((enc) => [enc.encodeBool(g, { entity, side: "old" }).smt, enc.encodeGuards(g2, entity).smt], [g, ...g2.map((x) => x.predicate)], entity, []);
        return r === true;
    }
    /** `{g ∧ atomicGuards(W')} W' {g}` on entity `entity`. */
    async preserves(g, gi, entity, w2) {
        const g2 = atomicGuards(this.result, w2.id);
        const absence = isAbsenceGuard(g, gi);
        const gFields = [...new Set(fieldRefs(g.predicate, this.idx, entity).filter((r) => r.entity === entity).map((r) => r.path))];
        if (w2.op === "delete") {
            if (absence)
                return OK;
            return (await this.preUnsat(g.predicate, g2, entity)) ? OK : { ok: false, why: "delete falsifies the row's presence" };
        }
        if (isPurePresenceGuard(g, gi, this.idx, entity))
            return OK; // insert/patch/replace/upsert never delete an existing row
        if (w2.op === "insert") {
            if (!absence)
                return OK;
            return (await this.preUnsat(g.predicate, g2, entity)) ? OK : { ok: false, why: "insert falsifies the absence guard" };
        }
        if (w2.op === "upsert") {
            if (absence && !(await this.preUnsat(g.predicate, g2, entity)))
                return { ok: false, why: "upsert create falsifies the absence guard" };
            if (w2.onConflict?.mode !== "update")
                return OK;
        }
        if (absence)
            return OK; // update branches require presence; absence guard unaffected.
        const touches = w2.op === "replace" || gFields.some((p) => writesPath(w2, p));
        if (!touches)
            return OK;
        // Finite-set fast path.
        const pure = this.pureEnumField(g.predicate, entity);
        if (pure && !(w2.opaqueSpreads?.length)) {
            const list = updateFieldWrites(w2);
            const fw = list.find((f) => f.path === pure.path);
            const nested = list.some((f) => f.path !== pure.path && (f.path.startsWith(`${pure.path}.`) || pure.path.startsWith(`${f.path}.`)));
            if (fw && !nested) {
                const s = definiteSet([g.predicate], pure.match, pure.domain);
                const from2 = fromSet([...g2.map((x) => x.predicate), ...(w2.op === "upsert" ? (w2.onConflict?.updateGuards ?? []).map((x) => x.predicate) : [])], pure.match, pure.domain);
                const cands = [...s].filter((x) => from2.has(x));
                if (cands.length === 0)
                    return OK;
                const ts = toSet(fw.value, pure.domain);
                if (ts.kind === "opaque")
                    return { ok: false, why: `writes ${pure.path} from opaque ${ts.text}` };
                const bad = [...ts.values].find((t) => !s.has(t));
                if (bad === undefined)
                    return OK;
                return { ok: false, why: `${pure.path}: ${cands[0]} → ${bad}` };
            }
        }
        const r = await this.smtUnsat((enc) => {
            const gOld = enc.encodeBool(g.predicate, { entity, side: "old" }).smt;
            const gNew = enc.encodeBool(g.predicate, { entity, side: "new" }).smt;
            const pre = enc.encodeGuards(g2, entity).smt;
            const tr = enc.encodeWrite(w2);
            return [enc.presentVar(entity, "old"), gOld, pre, ...tr.assertions, smtNot(gNew)];
        }, [g.predicate, ...g2.map((x) => x.predicate)], entity, [w2]);
        return r === true ? OK : { ok: false, why: r === false ? "may falsify the guard" : "solver could not decide" };
    }
    /** `W'` preserves field `f` of `entity` under `g ∧ atomicGuards(W')`. */
    async preservesField(f, g, entity, w2) {
        if (w2.op === "insert")
            return OK;
        if (w2.op === "upsert" && w2.onConflict?.mode !== "update")
            return OK;
        const g2 = atomicGuards(this.result, w2.id);
        if (w2.op === "delete") {
            return (await this.preUnsat(g.predicate, g2, entity)) ? OK : { ok: false, why: `delete removes ${f}` };
        }
        if (!writesPath(w2, f))
            return OK;
        const r = await this.smtUnsat((enc) => {
            const gOld = enc.encodeBool(g.predicate, { entity, side: "old" }).smt;
            const pre = enc.encodeGuards(g2, entity).smt;
            const oldF = enc.rowVar(entity, f, "old");
            const newF = enc.rowVar(entity, f, "new");
            const tr = enc.encodeWrite(w2);
            return [enc.presentVar(entity, "old"), gOld, pre, ...tr.assertions, smtNot(`(= ${newF} ${oldF})`)];
        }, [g.predicate, ...g2.map((x) => x.predicate)], entity, [w2]);
        return r === true ? OK : { ok: false, why: `may change ${f}` };
    }
}
function assertAtomicFields(rules, entity) {
    return (rules?.entities[entity]?.lifecycles ?? []).filter((l) => l.assertAtomic === true).map((l) => l.field);
}
/**
 * Upgrades qualifying `stale` guards to `stable` in-place on the classifier result, recording
 * `proof: "interference-free"` or a `read; W'; W` counterexample trace.
 */
export async function computeStableGuards(result, session, rules) {
    const idx = result.index;
    const checker = new InterferenceChecker(result, session);
    let checked = 0;
    let upgraded = 0;
    const handlerCache = new Map();
    for (const wa of result.writes.values()) {
        const w = wa.write;
        for (const gi of wa.guards) {
            if (gi.classification !== "stale")
                continue;
            checked++;
            const g = w.guards[gi.guardIndex];
            const fail = (why, trace) => {
                gi.reason = `${gi.reason}; not interference-free: ${why}`;
                if (trace)
                    gi.interferenceCounterexample = trace;
            };
            // (c) assertAtomic lifecycles are never upgraded.
            const aa = new Set();
            for (const r of gi.fields)
                if (r.entity)
                    for (const f of assertAtomicFields(rules, r.entity))
                        if (f === r.path)
                            aa.add(f);
            for (const f of assertAtomicFields(rules, w.entity))
                if (writesPath(w, f))
                    aa.add(f);
            if (aa.size) {
                fail(`lifecycle ${[...aa].join(", ")} has assertAtomic`);
                continue;
            }
            if (gi.hasOpaqueSource || gi.nonAtomicReads.length === 0) {
                fail("opaque source");
                continue;
            }
            // (b) handler effects.
            if (!handlerCache.has(w.id))
                handlerCache.set(w.id, handlerForbids(idx, w));
            const hf = handlerCache.get(w.id);
            if (hf) {
                fail(hf);
                continue;
            }
            // Stale-RHS fields of W (condition 2).
            const rhs = [];
            const addRhs = (readId, path) => {
                const r = idx.reads.get(readId);
                if (!r)
                    return;
                if (classifyRead(idx, r, w).atomic)
                    return;
                if (!rhs.some((x) => x.readId === readId && x.path === path))
                    rhs.push({ readId, path, entity: r.entity });
            };
            for (const fw of allFieldWrites(w)) {
                for (const rs of fw.readSources ?? [])
                    addRhs(rs.readId, rs.path);
                const exprs = [];
                if (fw.value.kind !== "opaque")
                    exprs.push(fw.value);
                if (fw.when)
                    exprs.push(fw.when);
                for (const e of exprs)
                    for (const ref of fieldRefs(e, idx))
                        if (ref.readId)
                            addRhs(ref.readId, ref.path);
            }
            // (a) opaque writers / handle escapes.
            const rhsEntities = new Set(rhs.map((x) => x.entity));
            const entities = new Set([
                ...gi.nonAtomicReads.map((id) => idx.reads.get(id)?.entity).filter((x) => x !== undefined),
                ...rhsEntities,
            ]);
            const absence = isAbsenceGuard(g, gi);
            let forbidden;
            for (const e of entities) {
                const mode = !rhsEntities.has(e) && isPurePresenceGuard(g, gi, idx, e)
                    ? "presenceOnly"
                    : !rhsEntities.has(e) && absence
                        ? "absence"
                        : "positive";
                forbidden = entityForbids(idx, e, mode);
                if (forbidden)
                    break;
            }
            if (forbidden) {
                fail(forbidden);
                continue;
            }
            if (gi.nonAtomicReads.some((id) => !idx.reads.has(id))) {
                fail("unknown source read");
                continue;
            }
            let failure;
            const trace = (readId, w2) => `read ${readId}; ${w2.handler}:${w2.op} ${w2.entity} (${w2.id}${w2.id === w.id ? ", concurrent instance" : ""}); ${w.handler}:${w.op} ${w.entity} (${w.id})`;
            outer: for (const readId of gi.nonAtomicReads) {
                const r = idx.reads.get(readId);
                for (const w2 of idx.writersByEntity.get(r.entity) ?? []) {
                    const c = await checker.preserves(g, gi, r.entity, w2);
                    if (!c.ok) {
                        failure = { why: `${w2.handler} (${w2.id}): ${c.why ?? "interferes"}`, trace: trace(readId, w2) };
                        break outer;
                    }
                }
            }
            if (!failure) {
                outer2: for (const x of rhs) {
                    for (const w2 of idx.writersByEntity.get(x.entity) ?? []) {
                        const c = await checker.preservesField(x.path, g, x.entity, w2);
                        if (!c.ok) {
                            failure = { why: `${w2.handler} (${w2.id}): ${c.why ?? "interferes"} (stale RHS ${x.path})`, trace: trace(x.readId, w2) };
                            break outer2;
                        }
                    }
                }
            }
            if (failure) {
                fail(failure.why, failure.trace);
                continue;
            }
            gi.classification = "stable";
            gi.proof = "interference-free";
            upgraded++;
        }
    }
    return { checked, upgraded, assumption: CLOSED_WORLD_ASSUMPTION };
}
//# sourceMappingURL=interference.js.map