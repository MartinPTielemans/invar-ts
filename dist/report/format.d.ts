/**
 * Terminal formatters for `invar status` (default, `--by entity`, `--by handler`, `--opaque`),
 * `invar rules`, `invar verify`, and `invar diff`. Every top-level view prints the Assumptions header.
 */
import type { AnalysisReport, ProofTier } from "../ir/derived.js";
import type { BaselineDiff } from "./baseline.js";
export interface FormatOptions {
    readonly color?: boolean;
    /** Make file paths relative to the report root (default true). */
    readonly relative?: boolean;
    /** Max sites listed per rollup in detailed views. */
    readonly maxSites?: number;
}
export type StatusGrouping = "rule" | "entity" | "handler";
export interface StatusOptions extends FormatOptions {
    readonly by?: StatusGrouping;
    readonly opaque?: boolean;
}
declare const ANSI: {
    readonly reset: "\u001B[0m";
    readonly bold: "\u001B[1m";
    readonly dim: "\u001B[2m";
    readonly red: "\u001B[31m";
    readonly green: "\u001B[32m";
    readonly yellow: "\u001B[33m";
    readonly magenta: "\u001B[35m";
    readonly cyan: "\u001B[36m";
    readonly gray: "\u001B[90m";
};
type Paint = (code: keyof typeof ANSI, s: string) => string;
export declare function tierBadge(tier: ProofTier, paint?: Paint): string;
/** Overall weakest-link tier across Layer 1 + Layer 2 rollups. */
export declare function headlineTier(report: AnalysisReport): ProofTier;
export declare function formatAssumptions(report: AnalysisReport, opts?: FormatOptions): string;
/** `invar status` */
export declare function formatStatus(report: AnalysisReport, opts?: StatusOptions): string;
/** `invar rules` — Layer 2 rule-by-rule detail. */
export declare function formatRules(report: AnalysisReport, opts?: FormatOptions): string;
/** `invar verify` — every diagnostic, then the weakest-link summary (and baseline diff when given). */
export declare function formatVerify(report: AnalysisReport, diff?: BaselineDiff, opts?: FormatOptions): string;
/** `invar diff` */
export declare function formatDiff(diff: BaselineDiff, report?: AnalysisReport, opts?: FormatOptions): string;
export {};
//# sourceMappingURL=format.d.ts.map