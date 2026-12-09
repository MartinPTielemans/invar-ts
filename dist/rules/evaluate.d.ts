/**
 * Top-level pure-IR analysis: classifier → Owicki-Gries stability → Layer 1 → Layer 2 → dedupe →
 * waivers → fingerprints → weakest-link rollups → `AnalysisReport`.
 */
import type { FactsIR, WriteFact } from "../ir/facts.js";
import type { AnalysisReport, ProofTier } from "../ir/derived.js";
import type { RulesSpec } from "../ir/rules.js";
import type { SmtSolverBackend } from "../solver.js";
import { type ClassifierResult } from "../analysis/classifier.js";
import { ProofSession } from "../prove/session.js";
import { type StabilityReport } from "../prove/interference.js";
import type { Finding } from "./types.js";
export interface AnalyzeOptions {
    /** Inject an SMT backend, or `"none"` to skip SMT (obligations become `UNCHECKED`). */
    readonly solver?: SmtSolverBackend | "none";
    /** Reuse an existing proof session. */
    readonly session?: ProofSession;
    /** Restrict reported rule ids (Layer 1 ids and/or `lifecycle`, `row`, ...). */
    readonly only?: readonly string[];
}
export interface AnalysisRun {
    readonly report: AnalysisReport;
    readonly classifier: ClassifierResult;
    readonly stability: StabilityReport;
    readonly session: ProofSession;
}
export declare const ALL_TIERS: readonly ProofTier[];
/** `ruleId#file#symbol#entity.op#fieldsHash#guardHash` (ordinal appended by the caller on collision). */
export declare function fingerprintBase(rootDir: string, f: Pick<Finding, "ruleId" | "handler" | "span" | "entity" | "fields" | "field" | "kind">, w: WriteFact | undefined): string;
export declare function analyzeFactsDetailed(facts: FactsIR, rules?: RulesSpec, opts?: AnalyzeOptions): Promise<AnalysisRun>;
/** Analyze a Facts IR document (optionally with Layer 2 rules) into an `AnalysisReport`. */
export declare function analyzeFacts(facts: FactsIR, rules?: RulesSpec, opts?: AnalyzeOptions): Promise<AnalysisReport>;
/** Weakest tier across all non-advisory rollups (the headline status). */
export declare function overallTier(report: AnalysisReport): ProofTier;
//# sourceMappingURL=evaluate.d.ts.map