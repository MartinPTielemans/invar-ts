/**
 * Layer 2 evaluators: `lifecycle`, `row`, `frozen`, `unique`, `scoped`, `audit`.
 */
import type { Expr } from "../../ir/facts.js";
import type { AuditRuleSpec, EntityRulesSpec, FrozenRuleSpec, LifecycleRuleSpec, RulesSpec, ScopedRuleSpec, UniqueRuleSpec } from "../../ir/rules.js";
import { type ClassifierResult } from "../../analysis/classifier.js";
import type { ProofSession } from "../../prove/session.js";
import type { CheckResult, Finding } from "../types.js";
export interface Layer2Context {
    readonly result: ClassifierResult;
    readonly rules: RulesSpec;
    readonly session: ProofSession;
}
export declare function evaluateLifecycle(ctx: Layer2Context, entity: string, spec: LifecycleRuleSpec): CheckResult;
export declare function evaluateRows(ctx: Layer2Context, entity: string, spec: EntityRulesSpec): Promise<CheckResult>;
export declare function evaluateFrozen(ctx: Layer2Context, entity: string, spec: FrozenRuleSpec, invariants: readonly Expr[]): Promise<CheckResult>;
export declare function evaluateUnique(ctx: Layer2Context, entity: string, spec: UniqueRuleSpec): CheckResult;
export declare function evaluateScoped(ctx: Layer2Context, entity: string, spec: ScopedRuleSpec): CheckResult;
export declare function evaluateAudit(ctx: Layer2Context, entity: string, spec: AuditRuleSpec): CheckResult;
export declare function runLayer2(ctx: Layer2Context): Promise<CheckResult[]>;
/**
 * Drops Layer 1 `stale-guard-write` findings that overlap a Layer 2 `SEQUENTIAL` finding on the same
 * write + field (Layer 2 carries the richer, rule-named explanation).
 */
export declare function dedupeLayer1Against(layer1: readonly Finding[], layer2: readonly Finding[]): {
    kept: Finding[];
    dropped: Finding[];
};
//# sourceMappingURL=index.d.ts.map