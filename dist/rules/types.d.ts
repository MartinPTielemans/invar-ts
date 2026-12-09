import type { FieldPath, SourceSpan } from "../ir/facts.js";
import type { DiagnosticSeverity, ProofBasis, ProofTier } from "../ir/derived.js";
/** Pre-fingerprint finding emitted by Layer 1 / Layer 2 evaluators. */
export interface Finding {
    readonly ruleId: string;
    readonly layer: "layer1" | "layer2" | "advisory";
    readonly severity: DiagnosticSeverity;
    readonly tier?: ProofTier;
    readonly proof?: ProofBasis;
    readonly entity?: string;
    readonly field?: FieldPath;
    /** Fields this finding is about (used for Layer 1 / Layer 2 dedupe). */
    readonly fields?: readonly FieldPath[];
    readonly writeId?: string;
    readonly readId?: string;
    readonly handler: string;
    readonly span: SourceSpan;
    readonly message: string;
    readonly counterexample?: string;
    readonly suggestion?: string;
    /** Rollup grouping key (defaults to `ruleId`). */
    readonly rollupKey?: string;
    readonly kind?: string;
}
/** Per-site evaluation for Layer 2 (every site, passing or not). */
export interface SiteResult {
    readonly writeId: string;
    readonly handler: string;
    readonly entity: string;
    readonly op: string;
    readonly span: SourceSpan;
    readonly tier: ProofTier;
    readonly proof?: ProofBasis;
    readonly detail: string;
    readonly counterexample?: string;
    readonly fields?: readonly FieldPath[];
}
export interface CheckResult {
    readonly ruleId: string;
    readonly layer: "layer1" | "layer2" | "advisory";
    readonly kind: string;
    readonly entity?: string;
    readonly field?: FieldPath;
    readonly findings: Finding[];
    /** Applicable sites examined (Layer 1) — passing sites count as `PROVEN`. */
    readonly sitesChecked: number;
    /** Full per-site evaluations (Layer 2). */
    readonly sites?: SiteResult[];
    readonly note?: string;
}
//# sourceMappingURL=types.d.ts.map