/**
 * Formal Owicki-Gries interference-freedom (`computeStableGuards`).
 *
 * Upgrades a `stale` guard `g` on write `W` to `stable` iff, for every non-atomic source read `R`
 * of `g`, every writer `W' ∈ Writers(entityOf(R))` (including a second concurrent instance of `W`)
 * satisfies `{g ∧ atomicGuards(W')} W' {g}`, and every stale-RHS field `f` of `W` is preserved by every
 * writer of `entityOf(R_f)`. Only `atomicGuards(W')` are assumed (no fixpoint over `stable`).
 */
import type { FieldPath, GuardFact, WriteFact } from "../ir/facts.js";
import type { RulesSpec } from "../ir/rules.js";
import { type ClassifierResult, type GuardInfo } from "../analysis/classifier.js";
import type { ProofSession } from "./session.js";
export declare const CLOSED_WORLD_ASSUMPTION = "Interference-freedom (stable guards) assumes a closed write census: every writer of each entity was discovered by an adapter; unrecognized store handles would invalidate `stable` proofs.";
export interface StabilityReport {
    readonly checked: number;
    readonly upgraded: number;
    readonly assumption: string;
}
interface Check {
    readonly ok: boolean;
    readonly why?: string;
}
export declare class InterferenceChecker {
    private readonly result;
    private readonly session;
    constructor(result: ClassifierResult, session: ProofSession);
    private get idx();
    private matcherFor;
    /** Single enum field `f` such that `g` is pure over it (finite-set fast path). */
    private pureEnumField;
    private smtUnsat;
    /** `g ∧ atomicGuards(W')` is unsatisfiable (on the shared row). */
    private preUnsat;
    /** `{g ∧ atomicGuards(W')} W' {g}` on entity `entity`. */
    preserves(g: GuardFact, gi: GuardInfo | undefined, entity: string, w2: WriteFact): Promise<Check>;
    /** `W'` preserves field `f` of `entity` under `g ∧ atomicGuards(W')`. */
    preservesField(f: FieldPath, g: GuardFact, entity: string, w2: WriteFact): Promise<Check>;
}
/**
 * Upgrades qualifying `stale` guards to `stable` in-place on the classifier result, recording
 * `proof: "interference-free"` or a `read; W'; W` counterexample trace.
 */
export declare function computeStableGuards(result: ClassifierResult, session: ProofSession, rules?: RulesSpec): Promise<StabilityReport>;
export {};
//# sourceMappingURL=interference.d.ts.map