/**
 * CFG dominance / reachability over `ScopeFact.blocks`, with step ordering inside blocks and
 * cross-scope lifting through the scope tree. Pure IR only.
 */
import type { ScopeFact, SourceSpan, StepRef } from "../ir/facts.js";
import { type FactsIndex, type StepLoc } from "./context.js";
/** Iterative dominator sets (`dom(b)` = blocks dominating `b`, including `b`). */
export declare function dominatorSets(scope: ScopeFact): Map<string, Set<string>>;
/** `blockA` dominates `blockB` within `scope`. */
export declare function dominates(scope: ScopeFact, blockA: string, blockB: string): boolean;
/** `blockB` is reachable from `blockA` (strictly, via at least one edge, or equal when `allowSelf`). */
export declare function blockReaches(scope: ScopeFact, blockA: string, blockB: string, allowSelf?: boolean): boolean;
/** Scope chain from `scopeId` up to the root (inclusive). */
export declare function scopeChain(idx: FactsIndex, scopeId: string): ScopeFact[];
export declare function isAncestorOrSelf(idx: FactsIndex, ancestor: string, scopeId: string): boolean;
export declare function commonAncestor(idx: FactsIndex, a: string, b: string): ScopeFact | undefined;
/** Source span of a step (reads/writes/... resolve through their facts). */
export declare function stepSpan(idx: FactsIndex, step: StepRef): SourceSpan | undefined;
interface Pos {
    readonly blockId: string;
    /** Fractional indexes are allowed for anchors (position "just after" a step). */
    readonly index: number;
}
/**
 * Position in `parent` at which child scope `child` is entered: just after the last step in `parent`
 * whose span starts at or before the child's span. Falls back to the start of the entry block.
 */
export declare function anchorInParent(idx: FactsIndex, parent: ScopeFact, child: ScopeFact): Pos;
/** The step at `loc` executes on every normal completion of its own scope. */
export declare function mustExecuteInScope(idx: FactsIndex, loc: StepLoc): boolean;
/**
 * `a` dominates `b`: every execution reaching `b` has executed `a` before.
 * Works across scopes: when `a` lives in a nested scope, it must also execute on every normal
 * completion of each nested scope up to the common ancestor.
 */
export declare function stepDominates(idx: FactsIndex, a: StepLoc, b: StepLoc): boolean;
/** `b` may execute after `a` (a CFG path exists from `a` to `b`). */
export declare function stepReaches(idx: FactsIndex, a: StepLoc, b: StepLoc): boolean;
/** All steps (with locations) of a scope, in block order. */
export declare function scopeSteps(scope: ScopeFact): {
    step: StepRef;
    blockId: string;
    index: number;
}[];
/** Steps executable after `loc` in the same scope (rest of block + reachable blocks). */
export declare function stepsAfter(scope: ScopeFact, loc: {
    blockId: string;
    index: number;
}): {
    step: StepRef;
    blockId: string;
    index: number;
}[];
export {};
//# sourceMappingURL=cfg.d.ts.map