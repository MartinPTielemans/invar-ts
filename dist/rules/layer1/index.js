/**
 * Layer 1 universal checks — zero config, pure IR.
 *
 * 1. stale-guard-write      5. duplicate-insert-race
 * 2. writer-width           6. split-commit          (warn)
 * 3. unchecked-cas          7. retry-unsafe-effect   (warn)
 * 4. lost-update-counter    8. ownership-outlier     (advisory, outside the proof lattice, ≤ warn)
 */
import { classifyRead } from "../../analysis/classifier.js";
import { anchorInParent, commonAncestor, dominates, scopeChain, stepDominates, stepReaches, stepsAfter, } from "../../analysis/cfg.js";
import { compareSpan, createFieldWrites, entrypointForWrite, fieldRefs, locKey, updateFieldWrites, walkExpr, writesPath, } from "../../analysis/context.js";
import { evalK, fromSet, isNegatedOnly, matchField, setToString } from "../../prove/finite.js";
const site = (w) => ({ handler: w.handler, span: w.span, writeId: w.id, entity: w.entity });
const VERB = { insert: "inserts", patch: "patches", replace: "replaces", upsert: "upserts", delete: "deletes" };
function entityMatcher(idx, path, entity) {
    return matchField(path, (e) => e.entity ?? (e.readId ? idx.reads.get(e.readId)?.entity : undefined) ?? entity, entity);
}
function lifecycleFields(idx, rules, entity) {
    const out = new Set(Object.keys(idx.entity(entity)?.enumFields ?? {}));
    for (const l of rules?.entities[entity]?.lifecycles ?? [])
        out.add(l.field);
    return out;
}
// ---------------------------------------------------------------------------
// 1. stale-guard-write
// ---------------------------------------------------------------------------
export function checkStaleGuardWrite(ctx) {
    const { result } = ctx;
    const idx = result.index;
    const findings = [];
    let sites = 0;
    for (const wa of result.writes.values()) {
        const w = wa.write;
        if (wa.guards.length === 0)
            continue;
        sites++;
        const seen = new Set();
        for (const gi of wa.guards) {
            if (gi.classification !== "stale")
                continue;
            if (gi.role === "existence") {
                const schema = idx.entity(w.entity);
                if (schema?.uniqueness.some((u) => u.enforced === "constraint"))
                    continue; // owned by duplicate-insert-race
            }
            for (const ref of gi.fields) {
                if (!ref.entity || !ref.readId)
                    continue; // statement-side fields are evaluated in-statement
                if (!result.mutable.isMutable(ref.entity, ref.path))
                    continue;
                const key = `${ref.entity}.${ref.path}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                const writers = (idx.writersByEntity.get(ref.entity) ?? [])
                    .filter((x) => x.op !== "insert" && x.op !== "delete" && writesPath(x, ref.path))
                    .map((x) => x.handler);
                findings.push({
                    ruleId: "stale-guard-write",
                    layer: "layer1",
                    severity: "error",
                    tier: "SEQUENTIAL",
                    ...site(w),
                    field: ref.path,
                    fields: [ref.path],
                    readId: ref.readId,
                    message: `${w.handler} ${VERB[w.op]} ${w.entity} behind a stale check of ${key} (also written by ${[...new Set(writers)].join(", ") || "other writers"}): ${gi.reason}`,
                    counterexample: gi.interferenceCounterexample ?? `read ${ref.readId}; concurrent write of ${key}; ${w.handler}:${w.op} ${w.entity}`,
                    suggestion: `Move the check into the write's WHERE clause (compare-and-set), lock the row (FOR UPDATE), or run in a serializable transaction.`,
                });
            }
        }
    }
    return { ruleId: "stale-guard-write", layer: "layer1", kind: "stale-guard-write", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 2. writer-width / unbounded-state-source
// ---------------------------------------------------------------------------
export function checkWriterWidth(ctx) {
    const idx = ctx.result.index;
    const findings = [];
    let sites = 0;
    for (const [entity, schema] of Object.entries(idx.facts.entities)) {
        for (const [field, domain] of Object.entries(schema.enumFields)) {
            if (domain.length < 2)
                continue;
            const match = entityMatcher(idx, field, entity);
            const infos = [];
            for (const w of idx.writersByEntity.get(entity) ?? []) {
                const fw = updateFieldWrites(w).find((f) => f.path === field);
                if (!fw || fw.value.kind !== "literal")
                    continue;
                const preds = [...w.guards.map((g) => g.predicate), ...(w.onConflict?.updateGuards ?? []).map((g) => g.predicate)];
                infos.push({ w, to: String(fw.value.value), from: fromSet(preds, match, domain), negOnly: isNegatedOnly(preds, match) });
            }
            for (const info of infos) {
                sites++;
                const siblings = infos.filter((o) => o !== info && o.to === info.to);
                const narrowerExists = infos.some((o) => o !== info && o.from.size < domain.length);
                const siblingUnion = new Set(siblings.flatMap((s) => [...s.from]));
                const wider = siblings.length > 0 && [...siblingUnion].every((s) => info.from.has(s)) && info.from.size > siblingUnion.size;
                const wildcard = info.from.size === domain.length && narrowerExists;
                if (!info.negOnly && !wildcard && !wider)
                    continue;
                const kind = info.negOnly ? "unbounded-state-source" : "writer-width";
                const why = info.negOnly
                    ? `from-set ${setToString(info.from)} is defined by negation only — new states silently become valid sources`
                    : wildcard
                        ? `writes "${info.to}" from any state (no guard on ${field}) while sibling writers constrain the source state`
                        : `from-set ${setToString(info.from)} is strictly wider than sibling writers of "${info.to}" (${setToString(siblingUnion)})`;
                findings.push({
                    ruleId: "writer-width",
                    layer: "layer1",
                    severity: "warn",
                    tier: "UNCHECKED",
                    kind,
                    ...site(info.w),
                    field,
                    fields: [field],
                    message: `${info.w.handler} sets ${entity}.${field} = "${info.to}": ${why}`,
                    suggestion: `Guard on the explicit source states (e.g. ${field} in [...]) in the write's WHERE clause.`,
                });
            }
        }
    }
    return { ruleId: "writer-width", layer: "layer1", kind: "writer-width", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 3. unchecked-cas
// ---------------------------------------------------------------------------
const SELECTOR_FIELD_RE = /^(id|uuid|uid|email|identifier|slug|key|name|.*Id|.*_id|.*Uuid|.*_uuid|.*Key|.*_key)$/;
const IDENTITY_LIKE_RE = /^(id|uuid|uid|token|code|slug|.*Id|.*_id)$/;
function hasNonEqualityCondition(e, identity) {
    if (e.kind === "unary" && e.op === "!")
        return true;
    if (e.kind === "binary") {
        if (e.op === "&&" || e.op === "||")
            return hasNonEqualityCondition(e.left, identity) || hasNonEqualityCondition(e.right, identity);
        if (e.op === "!==" || e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=")
            return true;
        // `col IS NULL` / `col === null` on a non-identity column is a claim/unclaimed CAS guard.
        if (e.op === "===") {
            const f = e.left.kind === "field" ? e.left : e.right.kind === "field" ? e.right : undefined;
            const other = f === e.left ? e.right : e.left;
            if (f && !f.readId && !identity.has(f.path) && (other.kind === "null" || other.kind === "absent"))
                return true;
        }
    }
    return false;
}
/** Positive-equality field paths in a predicate (ignores negations like `id !== x` / `id: { not: x }`). */
function positiveEqualityFields(e) {
    const out = new Set();
    const walk = (n, negated) => {
        if (n.kind === "unary" && n.op === "!") {
            walk(n.arg, !negated);
            return;
        }
        if (n.kind === "binary") {
            if (n.op === "&&" || n.op === "||") {
                walk(n.left, negated);
                walk(n.right, negated);
                return;
            }
            if (!negated && n.op === "===") {
                const f = n.left.kind === "field" ? n.left : n.right.kind === "field" ? n.right : undefined;
                const other = f === n.left ? n.right : n.left;
                if (f && !f.readId && other.kind !== "null" && other.kind !== "absent")
                    out.add(f.path);
            }
        }
    };
    walk(e, false);
    return out;
}
/**
 * True when a write is a row-level compare-and-swap (CAS), not a plain key lookup or a
 * set-oriented bulk sweep (`UPDATE ... WHERE teamId = ? AND status = 'running'`):
 * requires BOTH a full row-identity/unique positive equality AND a non-selector condition predicate.
 */
function isStatementCas(idx, w) {
    const schema = idx.entity(w.entity);
    const identity = new Set(schema?.identity ?? []);
    const uniqueFields = new Set(schema?.uniqueness.flatMap((u) => u.fields) ?? []);
    const fkFields = new Set(schema?.references.map((r) => r.field) ?? []);
    const selectorKeys = new Set([...identity, ...fkFields, ...uniqueFields]);
    const isSelector = (p) => selectorKeys.has(p) || SELECTOR_FIELD_RE.test(p);
    const whereGuards = w.guards.filter((g) => g.form === "where" && g.sources.every((s) => s.kind === "statement" || (s.kind === "param" && s.originReadId === undefined)));
    if (whereGuards.length === 0)
        return false;
    const hasCondition = whereGuards.some((g) => fieldRefs(g.predicate).some((r) => !r.readId && !isSelector(r.path)) || hasNonEqualityCondition(g.predicate, identity));
    if (!hasCondition)
        return false;
    // Collect positively-equated fields (`field === value`, NOT `field !== value` / `id: { not: x }`).
    const eqFields = new Set();
    for (const g of whereGuards)
        for (const f of positiveEqualityFields(g.predicate))
            eqFields.add(f);
    if (eqFields.size === 0)
        return false;
    if (schema && (schema.identity.length > 0 || schema.uniqueness.length > 0)) {
        if (schema.identity.length > 0 && schema.identity.every((f) => eqFields.has(f)))
            return true;
        if (schema.uniqueness.some((u) => u.fields.length > 0 && u.fields.every((f) => eqFields.has(f))))
            return true;
        return false;
    }
    // Without schema identity info, require an explicit `id`/`uuid`/`token` equality (not FK-only `teamId`/`userId`).
    return [...eqFields].some((p) => p === "id" ||
        p === "uuid" ||
        p === "token" ||
        (IDENTITY_LIKE_RE.test(p) && !/^(user|org|organization|team|workspace|project|tenant|account|schedule|parent|owner|creator|author|installation)(Id|_id)$/i.test(p)));
}
/** Cleanup delete right before inserting into the same entity (replace pattern): 0 rows deleted is normal. */
function isCleanupDeleteBeforeInsert(idx, w, own) {
    if (w.op !== "delete")
        return false;
    for (const { step } of own) {
        if (step.kind === "write") {
            const nextW = idx.writes.get(step.id);
            return !!nextW && nextW.entity === w.entity && (nextW.op === "insert" || nextW.op === "upsert");
        }
        if (step.kind === "invoke") {
            const inv = idx.invokes.get(step.id);
            if (inv?.resolvedCallee) {
                const calleeWrites = (idx.writersByEntity.get(w.entity) ?? []).filter((cw) => cw.handler === inv.resolvedCallee);
                if (calleeWrites.some((cw) => cw.op === "insert" || cw.op === "upsert"))
                    return true;
            }
            return false;
        }
    }
    return false;
}
function isEffectStep(s) {
    return s.kind === "write" || s.kind === "external" || s.kind === "invoke" || (s.kind === "return" && s.ok);
}
function blockReaches(scope, from, to) {
    if (from === to)
        return true;
    const byId = new Map(scope.blocks.map((b) => [b.id, b]));
    const seen = new Set([from]);
    const q = [from];
    while (q.length) {
        const cur = q.shift();
        for (const s of byId.get(cur)?.succs ?? []) {
            if (s === to)
                return true;
            if (!seen.has(s)) {
                seen.add(s);
                q.push(s);
            }
        }
    }
    return false;
}
export function checkUncheckedCas(ctx) {
    const idx = ctx.result.index;
    const findings = [];
    let sites = 0;
    for (const w of idx.facts.writes) {
        if (!isStatementCas(idx, w))
            continue;
        if (w.onNoMatch === "throws")
            continue;
        const loc = idx.locs.get(locKey("write", w.id));
        const scope = idx.scopes.get(w.scopeId);
        if (!loc || !scope)
            continue;
        const own = stepsAfter(scope, { blockId: loc.blockId, index: loc.index }).filter((s) => isEffectStep(s.step));
        if (isCleanupDeleteBeforeInsert(idx, w, own))
            continue;
        sites++;
        let offending;
        if (w.ackUse === "returned") {
            // Returning the CAS outcome (`return claimed.length > 0`) delegates the check to the caller,
            // but any intervening side effect BEFORE the return is still unchecked.
            offending = own.find((s) => s.step.kind !== "return")?.step;
        }
        else if (w.ackUse === "branched" && w.ackBranch) {
            // A step is safe if it is dominated by the success branch (`ackBranch`), OR if it lives
            // exclusively inside an early-exiting CAS-failure handler (mutually unreachable with `ackBranch`).
            offending = own.find((s) => s.step.kind !== "return" &&
                !dominates(scope, w.ackBranch, s.blockId) &&
                (blockReaches(scope, w.ackBranch, s.blockId) || blockReaches(scope, s.blockId, w.ackBranch)))?.step;
        }
        else {
            offending = own[0]?.step;
            if (!offending) {
                const chain = scopeChain(idx, w.scopeId);
                for (let i = 1; i < chain.length && !offending; i++) {
                    const anchor = anchorInParent(idx, chain[i], chain[i - 1]);
                    offending = stepsAfter(chain[i], { blockId: anchor.blockId, index: Math.floor(anchor.index) }).find((s) => isEffectStep(s.step))?.step;
                }
            }
        }
        if (!offending)
            continue;
        const what = offending.kind === "return" ? "a success return" : `a subsequent ${offending.kind}`;
        findings.push({
            ruleId: "unchecked-cas",
            layer: "layer1",
            severity: "error",
            tier: "VIOLATED",
            ...site(w),
            message: `${w.handler}: conditional ${w.op} on ${w.entity} can match 0 rows (onNoMatch: ${w.onNoMatch}, ack ${w.ackUse}) yet ${what} proceeds`,
            counterexample: `guard fails → 0 rows affected → ${what} runs anyway`,
            suggestion: `Check the affected-row count / returned rows and abort (throw) when the compare-and-set did not match.`,
        });
    }
    return { ruleId: "unchecked-cas", layer: "layer1", kind: "unchecked-cas", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 4. lost-update-counter
// ---------------------------------------------------------------------------
function counterSource(fw) {
    for (const rs of fw.readSources ?? [])
        if (rs.path === fw.path)
            return rs;
    const v = fw.value;
    if (v.kind !== "binary" || (v.op !== "+" && v.op !== "-"))
        return undefined;
    const isSelf = (e) => e.kind === "field" && e.path === fw.path && e.readId !== undefined;
    const isK = (e) => e.kind === "literal" || e.kind === "param" || e.kind === "var" || (e.kind === "unary" && e.op === "-");
    if (isSelf(v.left) && isK(v.right))
        return { readId: v.left.readId, path: fw.path };
    if (v.op === "+" && isSelf(v.right) && isK(v.left))
        return { readId: v.right.readId, path: fw.path };
    return undefined;
}
function isArithmeticExpr(e) {
    return e.kind === "binary" && (e.op === "+" || e.op === "-" || e.op === "*" || e.op === "/");
}
/** True when `r` clearly queries a different/sibling row than `w` targets (e.g. `ne(id, targetId)` or sibling lookup without `w`'s PK). */
function isDifferentRowRead(idx, r, w, fw) {
    const identity = new Set(idx.entity(w.entity)?.identity ?? []);
    // Explicit exclusion `id !== targetId` in read predicates.
    const hasIdExclusion = r.predicates.some((p) => {
        let excl = false;
        walkExpr(p, (n) => {
            if (n.kind === "binary" && n.op === "!==") {
                const f = n.left.kind === "field" ? n.left : n.right.kind === "field" ? n.right : undefined;
                if (f && (identity.has(f.path) || /^(id|.*Id|.*_id)$/.test(f.path)))
                    excl = true;
            }
        });
        return excl;
    });
    if (hasIdExclusion)
        return true;
    // Write targets a specific identity key, read filters by non-identity fields only, and RHS is not an arithmetic update.
    if (!isArithmeticExpr(fw.value) && r.predicates.length > 0 && identity.size > 0) {
        const wIds = new Set(w.guards.filter((g) => g.form === "where").flatMap((g) => fieldRefs(g.predicate).filter((f) => !f.readId && identity.has(f.path)).map((f) => f.path)));
        const rFields = new Set([...r.predicates, ...r.identityPredicates].flatMap((p) => fieldRefs(p).map((f) => f.path)));
        if (wIds.size > 0 && [...wIds].every((id) => !rFields.has(id)))
            return true;
    }
    return false;
}
export function checkLostUpdateCounter(ctx) {
    const idx = ctx.result.index;
    const findings = [];
    let sites = 0;
    for (const w of idx.facts.writes) {
        for (const fw of updateFieldWrites(w)) {
            if (fw.atomicSqlExpr) {
                sites++;
                continue;
            }
            const src = counterSource(fw);
            if (!src)
                continue;
            const r = idx.reads.get(src.readId);
            if (!r || r.entity !== w.entity)
                continue;
            if (isDifferentRowRead(idx, r, w, fw))
                continue;
            sites++;
            // An in-statement CAS on the counter field closes the race.
            const cas = w.guards.some((g) => g.form === "where" && fieldRefs(g.predicate).some((x) => !x.readId && x.path === fw.path));
            if (cas)
                continue;
            const v = classifyRead(idx, r, w);
            if (v.atomic)
                continue; // never suppressed by `stable`: only §3 atomicity counts
            findings.push({
                ruleId: "lost-update-counter",
                layer: "layer1",
                severity: "error",
                tier: "SEQUENTIAL",
                ...site(w),
                field: fw.path,
                fields: [fw.path],
                readId: r.id,
                message: `${w.handler} writes back ${w.entity}.${fw.path} computed from a non-atomic read (${v.reason})`,
                counterexample: `read ${r.id} (n); concurrent read (n); write n±k; write n±k → one update lost`,
                suggestion: `Use an atomic update expression (e.g. sql\`${fw.path} + 1\` / { increment: 1 }) or a compare-and-set on ${fw.path}.`,
            });
        }
    }
    return { ruleId: "lost-update-counter", layer: "layer1", kind: "lost-update-counter", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 5. duplicate-insert-race
// ---------------------------------------------------------------------------
function isAbsencePredicate(e) {
    if (e.kind === "unary" && e.op === "!") {
        const a = e.arg;
        if (a.kind === "field" && a.path === "$exists")
            return true;
        if (a.kind === "binary" && (a.op === ">" || a.op === ">=" || a.op === "!=="))
            return true;
        return true;
    }
    if (e.kind === "binary") {
        if (e.op === "&&" || e.op === "||")
            return isAbsencePredicate(e.left) || isAbsencePredicate(e.right);
        if (e.op === "===" && (e.left.kind === "null" || e.right.kind === "null" || e.left.kind === "absent" || e.right.kind === "absent"))
            return true;
        if (e.op === "===" && ((e.left.kind === "literal" && (e.left.value === false || e.left.value === 0)) || (e.right.kind === "literal" && (e.right.value === false || e.right.value === 0))))
            return true;
        if (e.op === "<=" && e.right.kind === "literal" && e.right.value === 0)
            return true;
        if (e.op === "<" && e.right.kind === "literal" && e.right.value === 1)
            return true;
    }
    return false;
}
function existenceReads(idx, wa) {
    const w = wa.write;
    const out = new Map();
    for (const gi of wa.guards) {
        if (gi.role !== "existence")
            continue;
        const g = w.guards[gi.guardIndex];
        if (!isAbsencePredicate(g.predicate))
            continue;
        for (const s of g.sources) {
            const id = s.kind === "read" ? s.readId : s.kind === "param" ? s.originReadId : undefined;
            const r = id ? idx.reads.get(id) : undefined;
            if (r && r.entity === w.entity)
                out.set(r.id, r);
        }
    }
    return [...out.values()];
}
function evalWithValues(e, values) {
    // Substitute literal insert values and evaluate under Kleene logic (one pseudo-state per field).
    const subst = (x) => {
        if (x.kind === "field") {
            const v = values.get(x.path);
            if (v && (v.kind === "literal" || v.kind === "null"))
                return v;
            return x;
        }
        if (x.kind === "unary")
            return { ...x, arg: subst(x.arg) };
        if (x.kind === "binary")
            return { ...x, left: subst(x.left), right: subst(x.right) };
        if (x.kind === "in")
            return { ...x, target: subst(x.target) };
        return x;
    };
    return evalK(subst(e), () => false, "");
}
export function checkDuplicateInsertRace(ctx) {
    const { result } = ctx;
    const idx = result.index;
    const findings = [];
    let sites = 0;
    for (const wa of result.writes.values()) {
        const w = wa.write;
        if (w.op !== "insert" && w.op !== "upsert")
            continue;
        // `ON CONFLICT DO NOTHING` / `skipDuplicates` suppresses duplicate inserts atomically in the DB.
        if (w.op === "upsert" && w.onConflict?.mode === "nothing")
            continue;
        const checks = existenceReads(idx, wa);
        if (checks.length === 0)
            continue;
        sites++;
        if (wa.hasAtomicExistenceBackstop)
            continue;
        const schema = idx.entity(w.entity);
        const create = createFieldWrites(w);
        const values = new Map(create.map((f) => [f.path, f.value]));
        const checked = new Set(checks.flatMap((r) => [...r.predicates, ...r.identityPredicates].flatMap((p) => fieldRefs(p).map((x) => x.path))));
        let covered = false;
        let nullsWarn;
        for (const u of schema?.uniqueness ?? []) {
            if (u.enforced !== "constraint")
                continue;
            if (checked.size > 0 && !u.fields.every((f) => checked.has(f)))
                continue;
            if (w.op === "upsert") {
                const t = new Set(w.onConflict?.target ?? []);
                if (t.size !== u.fields.length || !u.fields.every((f) => t.has(f)))
                    continue;
            }
            if (u.partialWhere && evalWithValues(u.partialWhere, values) !== true)
                continue;
            const omitted = u.fields.filter((f) => !values.has(f) || values.get(f)?.kind === "null");
            if (omitted.some((f) => !(schema?.nullableFields.includes(f) ?? false))) {
                if (omitted.length === u.fields.length)
                    continue;
            }
            covered = true;
            const hasOpaquePayload = (w.opaqueSpreads?.length ?? 0) > 0;
            const nullable = omitted.filter((f) => schema?.nullableFields.includes(f) && (!hasOpaquePayload || values.get(f)?.kind === "null"));
            if (nullable.length && u.nullsDistinct !== false)
                nullsWarn = `${u.name ?? u.fields.join(",")}: nullable key ${nullable.join(", ")} omitted — NULLs are distinct, duplicates still possible`;
            break;
        }
        if (covered && !nullsWarn)
            continue;
        findings.push({
            ruleId: "duplicate-insert-race",
            layer: "layer1",
            severity: covered ? "warn" : "error",
            tier: "SEQUENTIAL",
            ...site(w),
            fields: [...checked],
            readId: checks[0].id,
            message: covered
                ? `${w.handler}: ${nullsWarn}`
                : `${w.handler} checks ${w.entity} for existence (${checks.map((r) => r.id).join(", ")}) then ${VERB[w.op]} without a covering unique constraint or serializable atomic check`,
            counterexample: `A: read (absent); B: read (absent); A: insert; B: insert → duplicate`,
            suggestion: `Add a unique constraint on the checked key (and use onConflict), or run the check + insert in a serializable transaction.`,
        });
    }
    return { ruleId: "duplicate-insert-race", layer: "layer1", kind: "duplicate-insert-race", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 6. split-commit
// ---------------------------------------------------------------------------
function interruptibleBetween(idx, scopeId, a, b) {
    const scope = idx.scopes.get(scopeId);
    if (!scope)
        return undefined;
    for (const blk of scope.blocks) {
        for (const s of blk.steps) {
            let span;
            let label;
            if (s.kind === "await") {
                span = s.span;
                label = "await";
            }
            else if (s.kind === "external") {
                const x = idx.externals.get(s.id);
                span = x?.span;
                label = x ? `external ${x.label}` : undefined;
            }
            else if (s.kind === "invoke") {
                const i = idx.invokes.get(s.id);
                if (i && !i.sharesScopeWithCaller && i.enqueue !== "transactional") {
                    span = i.span;
                    label = `invoke ${i.callee}`;
                }
            }
            if (!span || !label)
                continue;
            if (compareSpan(span, a.span) > 0 && compareSpan(span, b.span) < 0)
                return label;
        }
    }
    return undefined;
}
export function checkSplitCommit(ctx) {
    const idx = ctx.result.index;
    const findings = [];
    let sites = 0;
    const writes = [...idx.facts.writes].sort((a, b) => compareSpan(a.span, b.span));
    const rootOf = (w) => {
        const ch = scopeChain(idx, w.scopeId);
        return ch[ch.length - 1]?.id ?? w.scopeId;
    };
    const flagged = new Set();
    for (let i = 0; i < writes.length; i++) {
        for (let j = i + 1; j < writes.length; j++) {
            const a = writes[i];
            const b = writes[j];
            if (rootOf(a) !== rootOf(b))
                continue;
            const common = commonAncestor(idx, a.scopeId, b.scopeId);
            if (!common)
                continue;
            if (scopeChain(idx, common.id).some((s) => s.atomicity === "tx" || s.atomicity === "batch"))
                continue;
            const la = idx.locs.get(locKey("write", a.id));
            const lb = idx.locs.get(locKey("write", b.id));
            if (!la || !lb || !stepReaches(idx, la, lb))
                continue;
            const lfA = [...lifecycleFields(idx, ctx.rules, a.entity)].filter((f) => updateFieldWrites(a).some((x) => x.path === f) || createFieldWrites(a).some((x) => x.path === f));
            if (lfA.length === 0)
                continue;
            sites++;
            const boundary = interruptibleBetween(idx, common.id, a, b);
            if (!boundary)
                continue;
            const lfB = [...lifecycleFields(idx, ctx.rules, b.entity)].filter((f) => updateFieldWrites(b).some((x) => x.path === f) || createFieldWrites(b).some((x) => x.path === f));
            const sameField = a.entity === b.entity && lfA.find((f) => lfB.includes(f));
            let why;
            if (sameField && a.scopeId !== b.scopeId)
                why = `${a.entity}.${sameField} is written in two separate scopes`;
            else if (!sameField)
                why = `lifecycle ${a.entity}.${lfA[0]} commits before companion ${b.op} of ${b.entity}`;
            if (!why)
                continue;
            const key = `${a.id}>${b.id}`;
            if (flagged.has(key))
                continue;
            flagged.add(key);
            findings.push({
                ruleId: "split-commit",
                layer: "layer1",
                severity: "warn",
                tier: "SEQUENTIAL",
                ...site(a),
                field: lfA[0],
                fields: lfA,
                message: `${a.handler}: ${why}, with an interruptible ${boundary} between them and no shared transaction/batch`,
                counterexample: `${a.op} ${a.entity} commits; crash/timeout at ${boundary}; ${b.op} ${b.entity} never runs`,
                suggestion: `Commit both writes in one transaction or batch, or write the payload first and flip the lifecycle state last.`,
            });
        }
    }
    return { ruleId: "split-commit", layer: "layer1", kind: "split-commit", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 7. retry-unsafe-effect
// ---------------------------------------------------------------------------
export function checkRetryUnsafeEffect(ctx) {
    const idx = ctx.result.index;
    const findings = [];
    let sites = 0;
    const handlerHasWrites = (callee) => {
        const scopes = new Set(idx.facts.scopes.filter((s) => s.handler === callee).map((s) => s.id));
        return idx.facts.writes.some((w) => scopes.has(w.scopeId) || w.handler === callee);
    };
    const seenNonTx = new Set();
    for (const x of idx.facts.externals) {
        if (x.effect === "read")
            continue;
        const scope = idx.scopes.get(x.scopeId);
        const chain = scopeChain(idx, x.scopeId);
        const handler = scope?.handler ?? "unknown";
        const xLoc = idx.locs.get(locKey("external", x.id));
        const inTx = chain.find((s) => s.atomicity === "tx");
        if (inTx) {
            sites++;
            findings.push({
                ruleId: "retry-unsafe-effect",
                layer: "layer1",
                severity: "warn",
                tier: "SEQUENTIAL",
                handler,
                span: x.span,
                kind: "in-transaction",
                message: `${handler}: ${x.kind} effect "${x.label}" (${x.effect}) runs inside a transaction (${inTx.id}); a retry or rollback re-runs or orphans it`,
                counterexample: `tx starts; ${x.label} fires; tx aborts/retries → effect repeated or orphaned`,
                suggestion: `Move the effect after commit (outbox / transactional enqueue) or make it idempotent with a key.`,
            });
            continue;
        }
        if (chain.some((s) => s.atomicity === "batch"))
            continue;
        if (!xLoc)
            continue;
        const root = chain[chain.length - 1]?.id;
        const inHandler = (scopeId) => root !== undefined && scopeChain(idx, scopeId).some((s) => s.id === root);
        const hasHandlerStateMutation = idx.facts.writes.some((w) => inHandler(w.scopeId)) ||
            idx.facts.invokes.some((i) => inHandler(i.callerScopeId) && handlerHasWrites(i.resolvedCallee ?? i.callee));
        if (!hasHandlerStateMutation)
            continue;
        sites++;
        const reservedByWrite = idx.facts.writes.some((w) => {
            if (!inHandler(w.scopeId))
                return false;
            const l = idx.locs.get(locKey("write", w.id));
            return l !== undefined && stepDominates(idx, l, xLoc);
        });
        const reservedByInvoke = idx.facts.invokes.some((i) => {
            if (!inHandler(i.callerScopeId))
                return false;
            const l = idx.locs.get(locKey("invoke", i.id));
            return l !== undefined && stepDominates(idx, l, xLoc) && handlerHasWrites(i.resolvedCallee ?? i.callee);
        });
        if (reservedByWrite || reservedByInvoke)
            continue;
        const leaf = x.label.split(" → ").pop() ?? x.label;
        const dedupeKey = `${handler}#${x.span.file}:${x.span.line}#${leaf}`;
        if (seenNonTx.has(dedupeKey))
            continue;
        seenNonTx.add(dedupeKey);
        findings.push({
            ruleId: "retry-unsafe-effect",
            layer: "layer1",
            severity: "warn",
            tier: "SEQUENTIAL",
            handler,
            span: x.span,
            kind: "unreserved",
            message: `${handler}: ${x.kind} effect "${x.label}" (${x.effect}) has no dominating reservation/state write — a retry repeats it`,
            counterexample: `attempt 1: ${x.label} succeeds, response lost; attempt 2: ${x.label} runs again`,
            suggestion: `Record a reservation (state write / idempotency key) before the effect, or pass an idempotency key to the provider.`,
        });
    }
    return { ruleId: "retry-unsafe-effect", layer: "layer1", kind: "retry-unsafe-effect", findings, sitesChecked: sites };
}
// ---------------------------------------------------------------------------
// 8. ownership-outlier (advisory)
// ---------------------------------------------------------------------------
export function checkOwnershipOutlier(ctx) {
    const { result } = ctx;
    const idx = result.index;
    const findings = [];
    let sites = 0;
    let rlsSkipped = 0;
    const byEntity = new Map();
    for (const wa of result.writes.values()) {
        const ep = entrypointForWrite(idx, wa.write);
        if (!ep || (ep.exposure !== "public" && ep.exposure !== "unknown"))
            continue;
        const auth = scopeChain(idx, wa.write.scopeId).find((s) => s.authModel !== "unknown")?.authModel ?? "unknown";
        if (auth === "rls") {
            rlsSkipped++;
            continue;
        }
        const list = byEntity.get(wa.write.entity) ?? [];
        list.push(wa);
        byEntity.set(wa.write.entity, list);
    }
    for (const [entity, peers] of byEntity) {
        sites += peers.length;
        const checked = peers.filter((p) => p.ownership.checked);
        for (const p of peers) {
            if (p.ownership.clientCompared) {
                findings.push({
                    ruleId: "ownership-outlier",
                    layer: "advisory",
                    severity: "warn",
                    ...site(p.write),
                    kind: "client-owner",
                    fields: p.ownership.ownerFields,
                    message: `${p.write.handler}: ${entity} owner field ${p.ownership.ownerFields.join(", ")} is compared to a client-supplied parameter`,
                    suggestion: `Compare ownership against the authenticated session identity, not request input.`,
                });
            }
        }
        if (peers.length < 2 || checked.length === 0 || checked.length * 2 < peers.length)
            continue;
        const via = [...new Set(checked.map((c) => c.ownership.via))].join("/");
        for (const p of peers) {
            if (p.ownership.checked || p.ownership.clientCompared)
                continue;
            findings.push({
                ruleId: "ownership-outlier",
                layer: "advisory",
                severity: "warn",
                ...site(p.write),
                kind: "outlier",
                fields: [...new Set(checked.flatMap((c) => c.ownership.ownerFields))],
                message: `${p.write.handler} ${VERB[p.write.op]} ${entity} without the ownership check ${checked.length}/${peers.length} peer handlers perform (${via}: ${[...new Set(checked.flatMap((c) => c.ownership.ownerFields))].join(", ")})`,
                counterexample: `caller supplies another tenant's ${entity} id → ${p.write.op} succeeds`,
                suggestion: `Add the same ownership predicate as ${checked[0].write.handler} (e.g. WHERE ${checked[0].ownership.ownerFields[0] ?? "ownerId"} = session user).`,
            });
        }
    }
    return {
        ruleId: "ownership-outlier",
        layer: "advisory",
        kind: "ownership-outlier",
        findings,
        sitesChecked: sites,
        note: `outside proof lattice (capped at warn)${rlsSkipped ? `; ${rlsSkipped} write(s) skipped (rls)` : ""}`,
    };
}
// ---------------------------------------------------------------------------
export const LAYER1_RULE_IDS = [
    "stale-guard-write",
    "writer-width",
    "unchecked-cas",
    "lost-update-counter",
    "duplicate-insert-race",
    "split-commit",
    "retry-unsafe-effect",
    "ownership-outlier",
];
export function runLayer1(ctx) {
    return [
        checkStaleGuardWrite(ctx),
        checkWriterWidth(ctx),
        checkUncheckedCas(ctx),
        checkLostUpdateCounter(ctx),
        checkDuplicateInsertRace(ctx),
        checkSplitCommit(ctx),
        checkRetryUnsafeEffect(ctx),
        checkOwnershipOutlier(ctx),
    ];
}
//# sourceMappingURL=index.js.map