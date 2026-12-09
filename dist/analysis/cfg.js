/**
 * CFG dominance / reachability over `ScopeFact.blocks`, with step ordering inside blocks and
 * cross-scope lifting through the scope tree. Pure IR only.
 */
import { compareSpan } from "./context.js";
const domCache = new WeakMap();
/** Iterative dominator sets (`dom(b)` = blocks dominating `b`, including `b`). */
export function dominatorSets(scope) {
    const cached = domCache.get(scope);
    if (cached)
        return cached;
    const ids = scope.blocks.map((b) => b.id);
    const all = new Set(ids);
    const preds = new Map(ids.map((id) => [id, []]));
    for (const b of scope.blocks)
        for (const s of b.succs)
            preds.get(s)?.push(b.id);
    const dom = new Map();
    for (const id of ids)
        dom.set(id, id === scope.entryBlock ? new Set([id]) : new Set(all));
    let changed = true;
    while (changed) {
        changed = false;
        for (const id of ids) {
            if (id === scope.entryBlock)
                continue;
            const ps = preds.get(id) ?? [];
            let next = null;
            for (const p of ps) {
                const pd = dom.get(p);
                if (next === null)
                    next = new Set(pd);
                else
                    for (const x of [...next])
                        if (!pd.has(x))
                            next.delete(x);
            }
            const result = next ?? new Set(all);
            result.add(id);
            const prev = dom.get(id);
            if (result.size !== prev.size || [...result].some((x) => !prev.has(x))) {
                dom.set(id, result);
                changed = true;
            }
        }
    }
    domCache.set(scope, dom);
    return dom;
}
/** `blockA` dominates `blockB` within `scope`. */
export function dominates(scope, blockA, blockB) {
    if (blockA === blockB)
        return true;
    return dominatorSets(scope).get(blockB)?.has(blockA) ?? false;
}
/** `blockB` is reachable from `blockA` (strictly, via at least one edge, or equal when `allowSelf`). */
export function blockReaches(scope, blockA, blockB, allowSelf = true) {
    if (allowSelf && blockA === blockB)
        return true;
    const succ = new Map(scope.blocks.map((b) => [b.id, b.succs]));
    const seen = new Set();
    const stack = [...(succ.get(blockA) ?? [])];
    while (stack.length) {
        const cur = stack.pop();
        if (cur === blockB)
            return true;
        if (seen.has(cur))
            continue;
        seen.add(cur);
        stack.push(...(succ.get(cur) ?? []));
    }
    return false;
}
/** Scope chain from `scopeId` up to the root (inclusive). */
export function scopeChain(idx, scopeId) {
    const out = [];
    const seen = new Set();
    let cur = scopeId;
    while (cur !== undefined && !seen.has(cur)) {
        seen.add(cur);
        const s = idx.scopes.get(cur);
        if (!s)
            break;
        out.push(s);
        cur = s.parentId;
    }
    return out;
}
export function isAncestorOrSelf(idx, ancestor, scopeId) {
    return scopeChain(idx, scopeId).some((s) => s.id === ancestor);
}
export function commonAncestor(idx, a, b) {
    const chainA = new Set(scopeChain(idx, a).map((s) => s.id));
    return scopeChain(idx, b).find((s) => chainA.has(s.id));
}
/** Source span of a step (reads/writes/... resolve through their facts). */
export function stepSpan(idx, step) {
    switch (step.kind) {
        case "read":
            return idx.reads.get(step.id)?.span;
        case "write":
            return idx.writes.get(step.id)?.span;
        case "invoke":
            return idx.invokes.get(step.id)?.span;
        case "external":
            return idx.externals.get(step.id)?.span;
        default:
            return step.span;
    }
}
/**
 * Position in `parent` at which child scope `child` is entered: just after the last step in `parent`
 * whose span starts at or before the child's span. Falls back to the start of the entry block.
 */
export function anchorInParent(idx, parent, child) {
    let best;
    for (const b of parent.blocks) {
        b.steps.forEach((step, i) => {
            const sp = stepSpan(idx, step);
            if (!sp || sp.file !== child.sourceSpan.file)
                return;
            if (compareSpan(sp, child.sourceSpan) > 0)
                return;
            if (!best || compareSpan(sp, best.span) >= 0)
                best = { pos: { blockId: b.id, index: i + 0.5 }, span: sp };
        });
    }
    return best?.pos ?? { blockId: parent.entryBlock, index: -0.5 };
}
/** Lifts a step location to a position inside ancestor scope `target`. */
function liftTo(idx, loc, target) {
    const chain = scopeChain(idx, loc.scopeId);
    const ti = chain.findIndex((s) => s.id === target);
    if (ti < 0)
        return undefined;
    if (ti === 0)
        return { blockId: loc.blockId, index: loc.index };
    return anchorInParent(idx, chain[ti], chain[ti - 1]);
}
function posDominates(scope, a, b, strict) {
    if (a.index < -0.5 || b.index < -0.5)
        return false; // unknown positions never dominate
    if (a.blockId === b.blockId)
        return strict ? a.index < b.index : a.index <= b.index;
    return dominates(scope, a.blockId, b.blockId);
}
function posReaches(scope, a, b) {
    if (a.blockId === b.blockId) {
        if (a.index < 0 || b.index < 0)
            return true; // unknown ordering: conservatively reachable
        if (a.index < b.index)
            return true;
        return blockReaches(scope, a.blockId, b.blockId, false);
    }
    return blockReaches(scope, a.blockId, b.blockId);
}
/** Every normal exit of the scope (blocks with no successors whose last step is not `throw`). */
function normalExits(scope) {
    return scope.blocks
        .filter((b) => b.succs.length === 0 && b.steps[b.steps.length - 1]?.kind !== "throw")
        .map((b) => b.id);
}
/** The step at `loc` executes on every normal completion of its own scope. */
export function mustExecuteInScope(idx, loc) {
    const scope = idx.scopes.get(loc.scopeId);
    if (!scope || loc.index < 0)
        return false;
    const exits = normalExits(scope);
    return exits.length > 0 && exits.every((e) => dominates(scope, loc.blockId, e));
}
/**
 * `a` dominates `b`: every execution reaching `b` has executed `a` before.
 * Works across scopes: when `a` lives in a nested scope, it must also execute on every normal
 * completion of each nested scope up to the common ancestor.
 */
export function stepDominates(idx, a, b) {
    const common = commonAncestor(idx, a.scopeId, b.scopeId);
    if (!common)
        return false;
    // Ensure `a` must execute through every scope between it and the common ancestor.
    const chainA = scopeChain(idx, a.scopeId);
    const ci = chainA.findIndex((s) => s.id === common.id);
    for (let i = 0; i < ci; i++) {
        const s = chainA[i];
        const local = i === 0
            ? a
            : (() => {
                const p = anchorInParent(idx, s, chainA[i - 1]);
                return { scopeId: s.id, blockId: p.blockId, index: Math.max(0, Math.floor(p.index)) };
            })();
        if (!mustExecuteInScope(idx, local))
            return false;
    }
    const pa = liftTo(idx, a, common.id);
    const pb = liftTo(idx, b, common.id);
    if (!pa || !pb)
        return false;
    if (a.scopeId !== common.id && b.scopeId !== common.id && pa.blockId === pb.blockId && pa.index === pb.index) {
        return false; // sibling nested scopes entered at the same point: unordered
    }
    return posDominates(common, pa, pb, a.scopeId === common.id && b.scopeId === common.id);
}
/** `b` may execute after `a` (a CFG path exists from `a` to `b`). */
export function stepReaches(idx, a, b) {
    const common = commonAncestor(idx, a.scopeId, b.scopeId);
    if (!common)
        return false;
    const pa = liftTo(idx, a, common.id);
    const pb = liftTo(idx, b, common.id);
    if (!pa || !pb)
        return false;
    return posReaches(common, pa, pb);
}
/** All steps (with locations) of a scope, in block order. */
export function scopeSteps(scope) {
    const out = [];
    for (const b of scope.blocks)
        b.steps.forEach((step, index) => out.push({ step, blockId: b.id, index }));
    return out;
}
/** Steps executable after `loc` in the same scope (rest of block + reachable blocks). */
export function stepsAfter(scope, loc) {
    const out = [];
    const byId = new Map(scope.blocks.map((b) => [b.id, b]));
    const start = byId.get(loc.blockId);
    if (!start)
        return out;
    start.steps.forEach((step, index) => {
        if (index > loc.index)
            out.push({ step, blockId: start.id, index });
    });
    const seen = new Set();
    const stack = [...start.succs];
    while (stack.length) {
        const id = stack.pop();
        if (seen.has(id))
            continue;
        seen.add(id);
        const b = byId.get(id);
        if (!b)
            continue;
        b.steps.forEach((step, index) => out.push({ step, blockId: b.id, index }));
        stack.push(...b.succs);
    }
    return out;
}
//# sourceMappingURL=cfg.js.map