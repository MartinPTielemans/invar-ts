/**
 * Layer 1 universal checks — zero config, pure IR.
 *
 * 1. stale-guard-write      5. duplicate-insert-race
 * 2. writer-width           6. split-commit          (warn)
 * 3. unchecked-cas          7. retry-unsafe-effect   (warn)
 * 4. lost-update-counter    8. ownership-outlier     (advisory, outside the proof lattice, ≤ warn)
 */
import type { RulesSpec } from "../../ir/rules.js";
import { type ClassifierResult } from "../../analysis/classifier.js";
import type { CheckResult } from "../types.js";
export interface Layer1Context {
    readonly result: ClassifierResult;
    readonly rules?: RulesSpec;
}
export declare function checkStaleGuardWrite(ctx: Layer1Context): CheckResult;
export declare function checkWriterWidth(ctx: Layer1Context): CheckResult;
export declare function checkUncheckedCas(ctx: Layer1Context): CheckResult;
export declare function checkLostUpdateCounter(ctx: Layer1Context): CheckResult;
export declare function checkDuplicateInsertRace(ctx: Layer1Context): CheckResult;
export declare function checkSplitCommit(ctx: Layer1Context): CheckResult;
export declare function checkRetryUnsafeEffect(ctx: Layer1Context): CheckResult;
export declare function checkOwnershipOutlier(ctx: Layer1Context): CheckResult;
export declare const LAYER1_RULE_IDS: readonly ["stale-guard-write", "writer-width", "unchecked-cas", "lost-update-counter", "duplicate-insert-race", "split-commit", "retry-unsafe-effect", "ownership-outlier"];
export type Layer1RuleId = (typeof LAYER1_RULE_IDS)[number];
export declare function runLayer1(ctx: Layer1Context): CheckResult[];
//# sourceMappingURL=index.d.ts.map