/**
 * SARIF 2.1.0 output for a v0.9 `AnalysisReport`.
 */
import type { AnalysisReport } from "../ir/derived.js";
export interface SarifOptions {
    readonly toolVersion?: string;
    readonly informationUri?: string;
    /** Include waived diagnostics as suppressed results (default true). */
    readonly includeWaived?: boolean;
}
export declare function toSarifV09(report: AnalysisReport, opts?: SarifOptions): Record<string, unknown>;
export declare function formatSarifV09(report: AnalysisReport, opts?: SarifOptions): string;
//# sourceMappingURL=sarif-v09.d.ts.map