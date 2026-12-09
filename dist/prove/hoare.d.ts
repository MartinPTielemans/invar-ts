/**
 * Single-obligation Hoare engine.
 *
 * - Query A (`atomic` + `stable` guards):  always(old) ∧ guardsA ∧ write ⇒ post(new)  valid → `PROVEN`
 * - Query B (all guards incl. `stale`):    always(old) ∧ guardsB ∧ write ⇒ post(new)  valid → `SEQUENTIAL`
 * - Query B invalid → `VIOLATED` or `OPAQUE` under the `opaqueVars` contract.
 *
 * Pure finite-domain `lifecycle` checks use finite-set inclusion with zero solver spawn.
 */
import type { EntitySchemaFact, Expr, FieldPath, GuardFact, WriteFact } from "../ir/facts.js";
import type { GuardClass, ProofBasis, ProofTier } from "../ir/derived.js";
import type { LifecycleRuleSpec } from "../ir/rules.js";
import { SmtEncoder, type Encoded } from "./encode.js";
import { type FieldMatcher } from "./finite.js";
import type { ProofSession } from "./session.js";
export interface ClassifiedGuard {
    readonly predicate: Expr;
    readonly classification: GuardClass;
    readonly opaque?: boolean;
}
export interface LifecycleEdge {
    readonly from: string;
    readonly to: string;
    readonly allowed: boolean;
    readonly legacy: boolean;
}
export interface LifecycleSiteResult {
    readonly field: FieldPath;
    readonly tier: ProofTier;
    readonly proof?: ProofBasis;
    readonly detail: string;
    readonly counterexample?: string;
    readonly edges: readonly LifecycleEdge[];
    readonly branch: "create" | "update";
}
export declare function lifecycleDomain(spec: LifecycleRuleSpec, schema?: EntitySchemaFact): string[];
export interface LifecycleWriteInput {
    readonly spec: LifecycleRuleSpec;
    readonly write: WriteFact;
    readonly domain: readonly string[];
    readonly match: FieldMatcher;
    readonly guards: readonly ClassifiedGuard[];
    readonly provenanceCapped?: string;
}
/** Evaluates one write against one lifecycle. Returns `[]` when the write does not touch the field. */
export declare function evaluateLifecycleWrite(input: LifecycleWriteInput): LifecycleSiteResult[];
export interface PostConjunct {
    readonly name: string;
    readonly expr?: Expr;
    /** Custom post builder (e.g. frozen field equality). */
    readonly build?: (enc: SmtEncoder) => Encoded;
}
export interface HoareObligation {
    readonly write: WriteFact;
    readonly entities: Readonly<Record<string, EntitySchemaFact>>;
    readonly readEntity: (readId: string) => string | undefined;
    /** Row invariants assumed on the old row (when present). */
    readonly invariants: readonly Expr[];
    /** Extra old-state assumptions (e.g. frozen `when`). */
    readonly pre?: readonly Expr[];
    readonly posts: readonly PostConjunct[];
    readonly guardsA: readonly GuardFact[];
    readonly guardsB: readonly GuardFact[];
    /** True when `guardsA` includes a guard upgraded to `stable` (proof = interference-free). */
    readonly stableUsed: boolean;
    /** True when some guard controlling the write has an opaque source or predicate. */
    readonly opaqueGuardControls: boolean;
    readonly provenanceCapped?: string;
}
export interface HoareVerdict {
    readonly tier: ProofTier;
    readonly proof?: ProofBasis;
    readonly detail: string;
    readonly violated?: string;
    readonly counterexample?: string;
    readonly opaqueExpr?: string;
}
/** Runs Query A then Query B for each post conjunct. */
export declare function proveObligation(session: ProofSession, ob: HoareObligation): Promise<HoareVerdict>;
//# sourceMappingURL=hoare.d.ts.map