/**
 * Shared v0.9.0 repo-analysis runner used by CLI (`status`, `rules`, `infer`, `verify`, `diff`)
 * and MCP (`invar_status`, `invar_rules`, `invar_infer`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { AnalysisReport, FactsIR, RulesSpec } from "./ir/index.js";
import {
  detectConstantHydrates,
  extractFacts,
  loadInvarConfig,
  loadRulesSpec,
  type ConstantHydrateWarning,
  type ExtractFactsOptions,
} from "./extract/index.js";
import {
  analyzeFactsDetailed,
  inferRules,
  renderInferredRulesTs,
  type AnalyzeOptions,
  type InferredRules,
} from "./rules/index.js";

const DEFAULT_RULES_CANDIDATES = [
  "invar.rules.ts",
  "src/invar.rules.ts",
  "src/invariants/invar.rules.ts",
  "invar.rules.mts",
  "src/invar.rules.mts",
];

export function discoverRulesFile(rootDir: string, explicit?: string): string | undefined {
  if (explicit) {
    const abs = path.resolve(rootDir, explicit);
    if (!fs.existsSync(abs)) throw new Error(`Rules file not found: ${abs}`);
    return abs;
  }
  const config = loadInvarConfig(rootDir);
  if (config?.rulesFile) {
    const abs = path.resolve(rootDir, config.rulesFile);
    if (fs.existsSync(abs)) return abs;
  }
  for (const rel of DEFAULT_RULES_CANDIDATES) {
    const abs = path.join(rootDir, rel);
    if (fs.existsSync(abs)) return abs;
  }
  return undefined;
}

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

export async function runProjectAnalysis(opts: RunProjectAnalysisOptions): Promise<ProjectAnalysisResult> {
  const rootDir = path.resolve(opts.rootDir);
  const facts = extractFacts({
    rootDir,
    files: opts.files,
    includeTests: opts.includeTests,
    ...opts.extractOptions,
  });

  const rulesFile = opts.files ? undefined : discoverRulesFile(rootDir, opts.rulesFile);
  const rules = rulesFile ? loadRulesSpec(rulesFile, undefined, Object.keys(facts.entities)) : undefined;

  const analyzeOpts: AnalyzeOptions = {
    ...(opts.noZ3 ? { solver: "none" } : {}),
    ...(opts.only?.length ? { only: opts.only } : {}),
  };
  const run = await analyzeFactsDetailed(facts, rules, analyzeOpts);
  const inferred = inferRules(facts, run.classifier, rules);
  const constantHydrates = detectConstantHydrates(rootDir, {
    files: opts.files,
    includeTests: opts.includeTests,
  });

  return {
    facts,
    rules,
    rulesFile,
    report: run.report,
    inferred,
    constantHydrates,
  };
}

export { renderInferredRulesTs };
