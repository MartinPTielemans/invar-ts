/**
 * Ratchet baseline (`invar verify --baseline`, `invar diff`) keyed by stable fingerprints.
 */
import { type AnalysisReport, type BaselineFile, type Diagnostic, type DiagnosticSeverity } from "../ir/derived.js";
export type BaselineEntry = BaselineFile["entries"][number];
export interface BaselineDiff {
    /** Fingerprints absent from the baseline. */
    readonly newViolations: readonly Diagnostic[];
    /** Same fingerprint, weaker tier or harsher severity than the baseline. */
    readonly regressions: readonly {
        readonly diagnostic: Diagnostic;
        readonly previous: BaselineEntry;
    }[];
    /** Baseline entries no longer reported. */
    readonly resolved: readonly BaselineEntry[];
    readonly unchanged: readonly Diagnostic[];
}
/** Waived diagnostics are excluded (the waiver itself is the ratchet). */
export declare function createBaseline(report: AnalysisReport, now?: Date): BaselineFile;
export declare function parseBaseline(text: string): BaselineFile;
export declare function readBaseline(file: string): BaselineFile | undefined;
export declare function writeBaseline(file: string, baseline: BaselineFile): void;
export declare function diffAgainstBaseline(report: AnalysisReport, baseline: BaselineFile): BaselineDiff;
/** True when the diff should fail CI (`--baseline` ratchet). */
export declare function diffFails(diff: BaselineDiff, minSeverity?: DiagnosticSeverity): boolean;
//# sourceMappingURL=baseline.d.ts.map