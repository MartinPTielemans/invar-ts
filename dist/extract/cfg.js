/**
 * Per-scope basic-block CFG construction, ordered `StepRef`s, and dominators.
 *
 * The statement-level walk lives in `./analyze.ts`; this module owns the block graph data
 * structure so that block ids are stable (`<scopeId>/b<n>`) and serialization is deterministic.
 */
export class CfgBuilder {
    scopeId;
    blocks = [];
    byId = new Map();
    /** Current insertion block; `undefined` after an unconditional exit (dead code goes to a fresh block). */
    current;
    entry;
    constructor(scopeId) {
        this.scopeId = scopeId;
        this.current = this.create();
        this.entry = this.current.id;
    }
    create() {
        const b = { id: `${this.scopeId}/b${this.blocks.length}`, steps: [], succs: [] };
        this.blocks.push(b);
        this.byId.set(b.id, b);
        return b;
    }
    newBlock() {
        return this.create().id;
    }
    get currentBlock() {
        return this.current.id;
    }
    /** Whether the current block was terminated by return/throw/break/continue. */
    terminated = false;
    setCurrent(id) {
        const b = this.byId.get(id);
        if (!b)
            throw new Error(`unknown block ${id}`);
        this.current = b;
        this.terminated = false;
    }
    addEdge(from, to) {
        const b = this.byId.get(from);
        if (b && !b.succs.includes(to))
            b.succs.push(to);
    }
    emit(step) {
        if (this.terminated) {
            // Unreachable code after an exit: keep facts in a detached block.
            this.current = this.create();
            this.terminated = false;
        }
        this.current.steps.push(step);
        return this.current.id;
    }
    /** Emits into a specific block (e.g. a batch scope's single block) without moving the cursor. */
    emitInto(id, step) {
        this.byId.get(id)?.steps.push(step);
    }
    /** Marks the current block as exited (return/throw/break/continue). */
    terminate() {
        this.terminated = true;
    }
    /** Starts a new block reachable from the current one. */
    fallthroughTo(id) {
        if (!this.terminated)
            this.addEdge(this.current.id, id);
        this.setCurrent(id);
    }
    build() {
        // Prune trailing empty, unreachable, edge-less blocks for compact IR (except the entry).
        const reachable = reachableFrom(this.blocks, this.entry);
        return this.blocks
            .filter((b) => b.id === this.entry || b.steps.length > 0 || b.succs.length > 0 || reachable.has(b.id))
            .map((b) => ({ id: b.id, steps: [...b.steps], succs: [...b.succs] }));
    }
}
function reachableFrom(blocks, entry) {
    const byId = new Map(blocks.map((b) => [b.id, b]));
    const seen = new Set();
    const stack = [entry];
    while (stack.length) {
        const id = stack.pop();
        if (seen.has(id))
            continue;
        seen.add(id);
        for (const s of byId.get(id)?.succs ?? [])
            stack.push(s);
    }
    return seen;
}
/**
 * Iterative dominator sets (Cooper/Harvey/Kennedy-style data-flow over sets; CFGs here are small).
 * Unreachable blocks dominate only themselves.
 */
export function computeDominators(blocks, entry) {
    const ids = blocks.map((b) => b.id);
    const preds = new Map(ids.map((id) => [id, []]));
    for (const b of blocks)
        for (const s of b.succs)
            preds.get(s)?.push(b.id);
    const reachable = reachableFrom(blocks, entry);
    const all = new Set(ids.filter((id) => reachable.has(id)));
    const dom = new Map();
    for (const id of ids)
        dom.set(id, reachable.has(id) ? (id === entry ? new Set([entry]) : new Set(all)) : new Set([id]));
    let changed = true;
    while (changed) {
        changed = false;
        for (const id of ids) {
            if (id === entry || !reachable.has(id))
                continue;
            const ps = (preds.get(id) ?? []).filter((p) => reachable.has(p));
            let next;
            for (const p of ps) {
                const d = dom.get(p);
                next = next ? new Set([...next].filter((x) => d.has(x))) : new Set(d);
            }
            next = next ?? new Set();
            next.add(id);
            const cur = dom.get(id);
            if (next.size !== cur.size || [...next].some((x) => !cur.has(x))) {
                dom.set(id, next);
                changed = true;
            }
        }
    }
    return dom;
}
/** True when block `a` dominates block `b`. */
export function dominates(dom, a, b) {
    return dom.get(b)?.has(a) ?? false;
}
/** Index of a step within a block, for intra-block ordering. */
export function stepIndex(block, pred) {
    return block.steps.findIndex(pred);
}
//# sourceMappingURL=cfg.js.map