/**
 * `src/extract/` public API: TypeScript program → primitive Facts IR (`irVersion: 1`).
 *
 * The ONLY layer (with `src/adapters/`) allowed to import `typescript`.
 */
import { type FactsIR } from "../ir/facts.js";
import type { InvarConfig } from "../ir/rules.js";
import { type DataAdapter, type EntrypointRecognizer, type SchemaRegistry } from "../adapters/index.js";
import { type LoadedProgram } from "./program.js";
export { loadProgram, isAnalyzedFile, isTestLikeFile, type LoadProgramOptions, type LoadedProgram } from "./program.js";
export { CfgBuilder, computeDominators, dominates } from "./cfg.js";
export { ValueNormalizer, canonicalizeSources, negate, andAll, orAll, conjuncts, mapExpr, walkExpr, typeKeys, indexWaivers, waiversFor, ROW_EXISTS, } from "./values.js";
export { resolveCallTarget, substituteParams, traceParamOrigins, type FunctionSummary, type ParamBinding } from "./summaries.js";
export { loadRulesSpec, rulesSpecFromSource, loadInvarConfig, configFromSource, detectConstantHydrates, constantHydratesInSource, staticJson, type ConstantHydrateWarning, } from "./rules-loader.js";
export { flattenChain, isChainTop, type CallChain, type ChainLink } from "./ast.js";
export interface ExtractFactsOptions {
    /** Project root (tsconfig.json location). */
    readonly rootDir: string;
    /** In-memory files keyed by root-relative path (synthetic conformance corpus mode). */
    readonly files?: Readonly<Record<string, string>>;
    /** Analyze test/spec/seed files too (excluded by default). */
    readonly includeTests?: boolean;
    readonly exclude?: readonly string[];
    readonly tsconfigPath?: string;
    /** Explicit config (default: statically loaded `invar.config.ts`). */
    readonly config?: InvarConfig;
    /** Override the store adapter set (default: auto-detected built-ins). */
    readonly adapters?: readonly DataAdapter[];
    readonly entrypointRecognizers?: readonly EntrypointRecognizer[];
    /** Reuse an already-loaded program. */
    readonly program?: LoadedProgram;
}
export declare function createSchemaRegistry(): SchemaRegistry;
/** Extracts the primitive Facts IR for a project. Never executes application code. */
export declare function extractFacts(options: ExtractFactsOptions): FactsIR;
//# sourceMappingURL=index.d.ts.map