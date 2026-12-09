/**
 * Per-scope basic-block CFG construction, ordered `StepRef`s, and dominators.
 *
 * The statement-level walk lives in `./analyze.ts`; this module owns the block graph data
 * structure so that block ids are stable (`<scopeId>/b<n>`) and serialization is deterministic.
 */
import type { BasicBlock, BlockId, StepRef } from "../ir/facts.js";
export declare class CfgBuilder {
    readonly scopeId: string;
    private readonly blocks;
    private readonly byId;
    /** Current insertion block; `undefined` after an unconditional exit (dead code goes to a fresh block). */
    private current;
    readonly entry: BlockId;
    constructor(scopeId: string);
    private create;
    newBlock(): BlockId;
    get currentBlock(): BlockId;
    /** Whether the current block was terminated by return/throw/break/continue. */
    terminated: boolean;
    setCurrent(id: BlockId): void;
    addEdge(from: BlockId, to: BlockId): void;
    emit(step: StepRef): BlockId;
    /** Emits into a specific block (e.g. a batch scope's single block) without moving the cursor. */
    emitInto(id: BlockId, step: StepRef): void;
    /** Marks the current block as exited (return/throw/break/continue). */
    terminate(): void;
    /** Starts a new block reachable from the current one. */
    fallthroughTo(id: BlockId): void;
    build(): BasicBlock[];
}
/**
 * Iterative dominator sets (Cooper/Harvey/Kennedy-style data-flow over sets; CFGs here are small).
 * Unreachable blocks dominate only themselves.
 */
export declare function computeDominators(blocks: readonly BasicBlock[], entry: BlockId): Map<BlockId, Set<BlockId>>;
/** True when block `a` dominates block `b`. */
export declare function dominates(dom: Map<BlockId, Set<BlockId>>, a: BlockId, b: BlockId): boolean;
/** Index of a step within a block, for intra-block ordering. */
export declare function stepIndex(block: BasicBlock, pred: (s: StepRef) => boolean): number;
//# sourceMappingURL=cfg.d.ts.map