/**
 * Shared v0.9.0 repo-analysis runner used by CLI (`status`, `rules`, `infer`, `verify`, `diff`)
 * and MCP (`invar_status`, `invar_rules`, `invar_infer`).
 */
import type { AnalysisReport, FactsIR, RulesSpec } from "./ir/index.js";
import { type ConstantHydrateWarning, type ExtractFactsOptions } from "./extract/index.js";
import { renderInferredRulesTs, type InferredRules } from "./rules/index.js";
export declare function discoverRulesFile(rootDir: string, explicit?: string): string | undefined;
export interface RunProjectAnalysisOptions {
    readonly rootDir: string;
    readonly rulesFile?: string;
    readonly includeTests?: boolean;
    readonly noZ3?: boolean;
    readonly only?: readonly string[];
    readonly files?: Readonly<Record<string, string>>;
    readonly extractOptions?: Partial<ExtractFactsOptions>;
}
export interface ProjectAnalysisResult {
    readonly facts: FactsIR;
    readonly rules?: RulesSpec;
    readonly rulesFile?: string;
    readonly report: AnalysisReport;
    readonly inferred: InferredRules;
    readonly constantHydrates: readonly ConstantHydrateWarning[];
}
export declare function runProjectAnalysis(opts: RunProjectAnalysisOptions): Promise<ProjectAnalysisResult>;
export { renderInferredRulesTs };
//# sourceMappingURL=v09-runner.d.ts.map