/**
 * Top-level pure-IR analysis: classifier → Owicki-Gries stability → Layer 1 → Layer 2 → dedupe →
 * waivers → fingerprints → weakest-link rollups → `AnalysisReport`.
 */

import { createHash } from "node:crypto";
import type { FactsIR, InlineWaiver, SourceSpan, WriteFact } from "../ir/facts.js";
import { IR_VERSION } from "../ir/facts.js";
import type {
  AnalysisReport,
  Diagnostic,
  ProofTier,
  RuleRollup,
  SiteEvaluation,
  WaiverInfo,
} from "../ir/derived.js";
import { weakestProofTier } from "../ir/derived.js";
import type { RulesSpec } from "../ir/rules.js";
import type { SmtSolverBackend } from "../solver.js";
import { classifyFacts, toDerivedWrites, type ClassifierResult } from "../analysis/classifier.js";
import { allFieldWrites, canonicalJson, compareSpan, opaqueKeys } from "../analysis/context.js";
import { ProofSession } from "../prove/session.js";
import { computeStableGuards, type StabilityReport } from "../prove/interference.js";
import { runLayer1 } from "./layer1/index.js";
import { dedupeLayer1Against, runLayer2 } from "./layer2/index.js";
import { inferRules } from "./infer.js";
import { ownerFieldsFromRules } from "./spec.js";
import type { CheckResult, Finding, SiteResult } from "./types.js";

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

export const ALL_TIERS: readonly ProofTier[] = ["VIOLATED", "OPAQUE", "UNCHECKED", "SEQUENTIAL", "RUNTIME", "PROVEN"];

function shortHash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 8);
}

function relFile(rootDir: string, file: string): string {
  const root = rootDir.replace(/\/$/, "");
  return root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
}

/** `ruleId#file#symbol#entity.op#fieldsHash#guardHash` (ordinal appended by the caller on collision). */
export function fingerprintBase(rootDir: string, f: Pick<Finding, "ruleId" | "handler" | "span" | "entity" | "fields" | "field" | "kind">, w: WriteFact | undefined): string {
  const file = relFile(rootDir, f.span.file);
  const entity = w?.entity ?? f.entity ?? "-";
  const op = w?.op ?? f.kind ?? "-";
  const fields = [...(f.fields ?? (f.field ? [f.field] : []))];
  const fieldSrc = fields.length ? fields : w ? allFieldWrites(w).map((x) => x.path) : [];
  const fieldsHash = shortHash([...new Set(fieldSrc)].sort().join(","));
  const guardHash = w ? shortHash(canonicalJson(w.guards.map((g) => ({ predicate: g.predicate, form: g.form })))) : "-";
  return `${f.ruleId}#${file}#${f.handler}#${entity}.${op}#${fieldsHash}#${guardHash}`;
}

function waiverMatches(w: InlineWaiver, ruleId: string, kind?: string): boolean {
  const r = w.rule.trim();
  return r === ruleId || r === "*" || r === "all" || (kind !== undefined && r === kind);
}

function findWaiver(facts: FactsIR, writes: ReadonlyMap<string, WriteFact>, ruleId: string, span: SourceSpan, writeId?: string, kind?: string): WaiverInfo | undefined {
  const own = writeId ? writes.get(writeId)?.waivers : undefined;
  const hit = own?.find((w) => waiverMatches(w, ruleId, kind));
  if (hit) return { rule: hit.rule, reason: hit.reason, span: hit.span };
  for (const w of facts.writes) {
    for (const wv of w.waivers ?? []) {
      if (wv.span.file !== span.file) continue;
      if (wv.span.line !== span.line && wv.span.line !== span.line - 1) continue;
      if (waiverMatches(wv, ruleId, kind)) return { rule: wv.rule, reason: wv.reason, span: wv.span };
    }
  }
  return undefined;
}

function emptyCounts(): Record<ProofTier, number> {
  return { VIOLATED: 0, OPAQUE: 0, UNCHECKED: 0, SEQUENTIAL: 0, RUNTIME: 0, PROVEN: 0 };
}

export async function analyzeFactsDetailed(facts: FactsIR, rules?: RulesSpec, opts: AnalyzeOptions = {}): Promise<AnalysisRun> {
  const classifier = classifyFacts(facts, { ownerFields: ownerFieldsFromRules(rules) });
  const session = opts.session ?? new ProofSession({ solver: opts.solver });
  const stability = await computeStableGuards(classifier, session, rules);

  const only = opts.only ? new Set(opts.only) : undefined;
  const keep = (c: CheckResult) => !only || only.has(c.ruleId);
  const l1 = runLayer1({ result: classifier, rules }).filter(keep);
  const l2 = rules ? (await runLayer2({ result: classifier, rules, session })).filter(keep) : [];

  const l2Findings = l2.flatMap((c) => c.findings);
  const l1All = l1.flatMap((c) => c.findings);
  const { kept, dropped } = dedupeLayer1Against(l1All, l2Findings);
  const droppedSet = new Set(dropped);

  const writes = classifier.index.writes;
  const allFindings = [...kept, ...l2Findings].sort(
    (a, b) => compareSpan(a.span, b.span) || a.ruleId.localeCompare(b.ruleId) || a.message.localeCompare(b.message),
  );

  // Fingerprints with ordinal tiebreakers.
  const seen = new Map<string, number>();
  const diagByFinding = new Map<Finding, Diagnostic>();
  const diagnostics: Diagnostic[] = [];
  for (const f of allFindings) {
    const w = f.writeId ? writes.get(f.writeId) : undefined;
    const base = fingerprintBase(facts.rootDir, f, w);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    const fingerprint = n === 0 ? base : `${base}#${n}`;
    const waived = findWaiver(facts, writes, f.ruleId, f.span, f.writeId, f.kind);
    const d: Diagnostic = {
      fingerprint,
      ruleId: f.ruleId,
      layer: f.layer,
      severity: f.severity,
      ...(f.tier ? { tier: f.tier } : {}),
      ...(f.proof ? { proof: f.proof } : {}),
      ...(waived ? { waived } : {}),
      ...(f.entity ? { entity: f.entity } : {}),
      ...(f.field ? { field: f.field } : {}),
      ...(f.writeId ? { writeId: f.writeId } : {}),
      ...(f.readId ? { readId: f.readId } : {}),
      handler: f.handler,
      span: f.span,
      message: f.message,
      ...(f.counterexample ? { counterexample: f.counterexample } : {}),
      ...(f.suggestion ? { suggestion: f.suggestion } : {}),
    };
    diagnostics.push(d);
    diagByFinding.set(f, d);
  }

  // Rollups.
  const rollupFromFindings = (c: CheckResult): RuleRollup => {
    // Deduped findings stay in the rollup (so they never count as PROVEN) but emit no diagnostic.
    const sites: SiteEvaluation[] = c.findings.map((f) => {
      const d = diagByFinding.get(f);
      const dedupNote = droppedSet.has(f) ? " (reported by Layer 2)" : "";
      const waived = d?.waived ?? (droppedSet.has(f) ? findWaiver(facts, writes, f.ruleId, f.span, f.writeId, f.kind) : undefined);
      return {
        writeId: f.writeId ?? f.readId ?? `${relFile(facts.rootDir, f.span.file)}:${f.span.line}`,
        handler: f.handler,
        entity: f.entity ?? "-",
        op: (f.writeId && writes.get(f.writeId)?.op) || f.kind || "-",
        span: f.span,
        tier: f.tier ?? "UNCHECKED",
        ...(f.proof ? { proof: f.proof } : {}),
        ...(waived ? { waived } : {}),
        detail: `${f.message}${dedupNote}`,
        ...(f.counterexample ? { counterexample: f.counterexample } : {}),
      };
    });
    const counts = emptyCounts();
    for (const s of sites) counts[s.tier]++;
    const sitesWithFindings = new Set(c.findings.map((f) => f.writeId ?? `${f.span.file}:${f.span.line}`)).size;
    counts.PROVEN += Math.max(0, c.sitesChecked - sitesWithFindings);
    const active = sites.filter((s) => !s.waived).map((s) => s.tier);
    return {
      ruleId: c.ruleId,
      layer: c.layer,
      ...(c.entity ? { entity: c.entity } : {}),
      ...(c.field ? { field: c.field } : {}),
      kind: c.kind,
      tier: c.layer === "advisory" ? (active.length ? "UNCHECKED" : "PROVEN") : active.length ? weakestProofTier(active) : "PROVEN",
      sitesTotal: Math.max(c.sitesChecked, sites.length),
      counts,
      waivedCount: sites.length - active.length,
      sites,
      ...(c.note ? { note: c.note } : {}),
    };
  };

  const rollupFromSites = (c: CheckResult): RuleRollup => {
    const sites: SiteEvaluation[] = (c.sites ?? []).map((s: SiteResult) => {
      const waived = findWaiver(facts, writes, c.ruleId, s.span, s.writeId, c.kind);
      return {
        writeId: s.writeId,
        handler: s.handler,
        entity: s.entity,
        op: s.op,
        span: s.span,
        tier: s.tier,
        ...(s.proof ? { proof: s.proof } : {}),
        ...(waived ? { waived } : {}),
        detail: s.detail,
        ...(s.counterexample ? { counterexample: s.counterexample } : {}),
      };
    });
    const counts = emptyCounts();
    for (const s of sites) counts[s.tier]++;
    const active = sites.filter((s) => !s.waived).map((s) => s.tier);
    const emptyTier: ProofTier = c.kind === "audit" ? "UNCHECKED" : "PROVEN";
    return {
      ruleId: c.ruleId,
      layer: c.layer,
      ...(c.entity ? { entity: c.entity } : {}),
      ...(c.field ? { field: c.field } : {}),
      kind: c.kind,
      tier: active.length ? weakestProofTier(active) : emptyTier,
      sitesTotal: sites.length,
      counts,
      waivedCount: sites.length - active.length,
      sites,
      ...(c.note ? { note: c.note } : {}),
    };
  };

  const layer1 = l1.filter((c) => c.layer === "layer1").map(rollupFromFindings);
  const advisory = l1.filter((c) => c.layer === "advisory").map(rollupFromFindings);
  const layer2 = l2.map(rollupFromSites);

  const inferred = inferRules(facts, classifier, rules);

  const opaqueSites: AnalysisReport["opaqueSites"][number][] = [];
  for (const w of facts.writes) {
    const ok = opaqueKeys(w);
    const valueOpaque = allFieldWrites(w).filter((f) => f.value.kind === "opaque");
    if (!ok.reasons.length && !valueOpaque.length) continue;
    const reasons = [...ok.reasons, ...valueOpaque.map((f) => `${f.path}: ${f.value.kind === "opaque" ? (f.value.exprText ?? f.value.reason) : ""}`)];
    opaqueSites.push({
      writeId: w.id,
      handler: w.handler,
      entity: w.entity,
      span: w.span,
      reason: reasons.join("; "),
      ...(ok.reasons.length ? { possibleKeys: ok.unbounded ? ("unbounded" as const) : [...ok.keys].sort() } : {}),
    });
  }

  const active = diagnostics.filter((d) => !d.waived);
  const notes = [...facts.assumptions.notes];
  if (stability.checked > 0) notes.push(stability.assumption);
  if (stability.upgraded > 0) notes.push(`${stability.upgraded}/${stability.checked} stale guard(s) upgraded to stable (interference-free).`);
  if (session.unavailableReason) notes.push(`SMT: ${session.unavailableReason} — affected obligations reported as UNCHECKED.`);
  if (facts.writes.length === 0) notes.push("0 writes discovered (no store adapter matched).");
  if (!rules) notes.push("No invar.rules.ts loaded — Layer 2 skipped (run `invar infer` to draft one).");

  const report: AnalysisReport = {
    irVersion: IR_VERSION,
    rootDir: facts.rootDir,
    assumptions: {
      adapters: [...facts.assumptions.adapters],
      entrypoints: [...facts.assumptions.entrypoints],
      ...(facts.assumptions.dialect ? { dialect: facts.assumptions.dialect } : {}),
      defaults: [...facts.assumptions.defaults],
      notes,
    },
    summary: {
      filesScanned: facts.filesScanned,
      entitiesDiscovered: Object.keys(facts.entities).length,
      writesDiscovered: facts.writes.length,
      opaqueWrites: opaqueSites.length,
      handleEscapes: facts.handleEscapes.length,
      errors: active.filter((d) => d.severity === "error").length,
      warnings: active.filter((d) => d.severity === "warn").length,
      infos: active.filter((d) => d.severity === "info").length,
      waived: diagnostics.length - active.length,
      noAdapterMatched: facts.writes.length === 0,
    },
    layer1,
    layer2,
    advisory,
    ungoverned: inferred.ungoverned,
    diagnostics,
    opaqueSites,
    handleEscapes: facts.handleEscapes.map((h) => ({ file: h.file, line: h.line, reason: h.reason, ...(h.store ? { store: h.store } : {}) })),
    derivedWrites: toDerivedWrites(classifier),
  };
  return { report, classifier, stability, session };
}

/** Analyze a Facts IR document (optionally with Layer 2 rules) into an `AnalysisReport`. */
export async function analyzeFacts(facts: FactsIR, rules?: RulesSpec, opts: AnalyzeOptions = {}): Promise<AnalysisReport> {
  return (await analyzeFactsDetailed(facts, rules, opts)).report;
}

/** Weakest tier across all non-advisory rollups (the headline status). */
export function overallTier(report: AnalysisReport): ProofTier {
  const tiers = [...report.layer1, ...report.layer2].map((r) => r.tier);
  return tiers.length ? weakestProofTier(tiers) : report.summary.noAdapterMatched ? "UNCHECKED" : "PROVEN";
}

