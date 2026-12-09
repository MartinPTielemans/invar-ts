/**
 * Terminal formatters for `invar status` (default, `--by entity`, `--by handler`, `--opaque`),
 * `invar rules`, `invar verify`, and `invar diff`. Every top-level view prints the Assumptions header.
 */

import type { AnalysisReport, Diagnostic, ProofTier, RuleRollup, SiteEvaluation } from "../ir/derived.js";
import { PROOF_TIER_RANK, weakestProofTier } from "../ir/derived.js";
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

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
} as const;

type Paint = (code: keyof typeof ANSI, s: string) => string;

function painter(color: boolean | undefined): Paint {
  return color ? (code, s) => `${ANSI[code]}${s}${ANSI.reset}` : (_code, s) => s;
}

const TIER_STYLE: Readonly<Record<ProofTier, { icon: string; color: keyof typeof ANSI }>> = {
  PROVEN: { icon: "✓", color: "green" },
  RUNTIME: { icon: "◉", color: "cyan" },
  SEQUENTIAL: { icon: "~", color: "yellow" },
  OPAQUE: { icon: "?", color: "magenta" },
  UNCHECKED: { icon: "○", color: "gray" },
  VIOLATED: { icon: "✗", color: "red" },
};

const TIER_ORDER: readonly ProofTier[] = ["VIOLATED", "OPAQUE", "UNCHECKED", "SEQUENTIAL", "RUNTIME", "PROVEN"];

export function tierBadge(tier: ProofTier, paint: Paint = painter(false)): string {
  const s = TIER_STYLE[tier];
  return paint(s.color, `${s.icon} ${tier.padEnd(10)}`);
}

function rel(report: AnalysisReport, file: string, opts: FormatOptions): string {
  if (opts.relative === false) return file;
  const root = report.rootDir.replace(/\/$/, "");
  return root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
}

function countsLine(r: RuleRollup): string {
  const parts = TIER_ORDER.filter((t) => r.counts[t] > 0).map((t) => `${r.counts[t]} ${t}`);
  if (r.waivedCount) parts.push(`${r.waivedCount} waived`);
  return parts.join(" · ") || "no sites";
}

function rollupLabel(r: RuleRollup): string {
  if (r.layer === "layer2") return `${r.kind} ${r.entity ?? ""}${r.field ? `.${r.field}` : ""}${r.note && r.kind !== "lifecycle" ? ` (${r.note})` : ""}`.trim();
  return r.ruleId;
}

/** Overall weakest-link tier across Layer 1 + Layer 2 rollups. */
export function headlineTier(report: AnalysisReport): ProofTier {
  const tiers = [...report.layer1, ...report.layer2].map((r) => r.tier);
  if (tiers.length === 0) return report.summary.noAdapterMatched ? "UNCHECKED" : "PROVEN";
  return weakestProofTier(tiers);
}

export function formatAssumptions(report: AnalysisReport, opts: FormatOptions = {}): string {
  const paint = painter(opts.color);
  const a = report.assumptions;
  const lines = [paint("bold", "Assumptions")];
  lines.push(`  adapters:    ${a.adapters.length ? a.adapters.join(", ") : paint("yellow", "none matched")}`);
  lines.push(`  entrypoints: ${a.entrypoints.length ? a.entrypoints.join(", ") : "none"}`);
  if (a.dialect) lines.push(`  dialect:     ${a.dialect}`);
  for (const d of a.defaults) lines.push(`  default:     ${d}`);
  for (const n of a.notes) lines.push(`  note:        ${paint("dim", n)}`);
  return lines.join("\n");
}

function header(report: AnalysisReport, title: string, opts: FormatOptions): string {
  const paint = painter(opts.color);
  const s = report.summary;
  const head = headlineTier(report);
  const lines = [
    `${paint("bold", title)}  ${tierBadge(head, paint).trimEnd()}`,
    paint("dim", `${s.filesScanned} files · ${s.entitiesDiscovered} entities · ${s.writesDiscovered} writes · ${s.opaqueWrites} opaque · ${s.handleEscapes} handle escapes`),
  ];
  if (s.noAdapterMatched) lines.push(paint("yellow", "0 writes discovered (no store adapter matched) — nothing was verified."));
  lines.push("", formatAssumptions(report, opts));
  return lines.join("\n");
}

function footer(report: AnalysisReport, opts: FormatOptions): string {
  const paint = painter(opts.color);
  const s = report.summary;
  const parts = [
    s.errors ? paint("red", `${s.errors} error(s)`) : "0 errors",
    s.warnings ? paint("yellow", `${s.warnings} warning(s)`) : "0 warnings",
  ];
  if (s.infos) parts.push(`${s.infos} info`);
  if (s.waived) parts.push(paint("cyan", `${s.waived} waived`));
  return parts.join(" · ");
}

function rollupLines(rollups: readonly RuleRollup[], paint: Paint, width: number): string[] {
  return [...rollups]
    .sort((a, b) => PROOF_TIER_RANK[a.tier] - PROOF_TIER_RANK[b.tier] || rollupLabel(a).localeCompare(rollupLabel(b)))
    .map((r) => `  ${tierBadge(r.tier, paint)} ${rollupLabel(r).padEnd(width)} ${paint("dim", countsLine(r))}`);
}

function byRule(report: AnalysisReport, paint: Paint): string[] {
  const all = [...report.layer1, ...report.layer2, ...report.advisory];
  const width = Math.min(48, Math.max(16, ...all.map((r) => rollupLabel(r).length)));
  const out: string[] = [];
  out.push("", paint("bold", "Layer 1 — universal checks"));
  out.push(...(report.layer1.length ? rollupLines(report.layer1, paint, width) : ["  (none)"]));
  out.push("", paint("bold", "Layer 2 — invar.rules.ts"));
  out.push(...(report.layer2.length ? rollupLines(report.layer2, paint, width) : [paint("dim", "  no rules loaded")]));
  if (report.advisory.length) {
    out.push("", paint("bold", "Advisory (outside proof lattice)"));
    for (const r of report.advisory) {
      const n = r.sites.filter((s) => !s.waived).length;
      out.push(`  ${n ? paint("yellow", "! warn      ") : paint("green", "✓ ok        ")} ${r.ruleId.padEnd(width)} ${paint("dim", `${n} finding(s)${r.note ? ` — ${r.note}` : ""}`)}`);
    }
  }
  if (report.ungoverned.length) {
    out.push("", paint("bold", "Ungoverned lifecycles") + paint("dim", "  (run `invar infer --write`)"));
    for (const u of report.ungoverned) {
      const tier = u.edges.length ? weakestProofTier(u.edges.map((e) => e.tier)) : "UNCHECKED";
      out.push(`  ${tierBadge(tier, paint)} ${`${u.entity}.${u.field}`.padEnd(width)} ${paint("dim", `${u.states.length} states · ${u.writerCount} writer(s) · ${u.edges.length} edge(s)`)}`);
    }
  }
  return out;
}

function allSites(report: AnalysisReport): { rollup: RuleRollup; site: SiteEvaluation }[] {
  return [...report.layer1, ...report.layer2].flatMap((rollup) => rollup.sites.map((site) => ({ rollup, site })));
}

function byEntity(report: AnalysisReport, paint: Paint): string[] {
  const groups = new Map<string, RuleRollup[]>();
  for (const r of [...report.layer1, ...report.layer2]) {
    const ents = r.entity ? [r.entity] : [...new Set(r.sites.map((s) => s.entity))];
    for (const e of ents) {
      if (!e || e === "-") continue;
      const list = groups.get(e) ?? [];
      list.push(r);
      groups.set(e, list);
    }
  }
  const out: string[] = [];
  const entities = [...groups.keys()].sort();
  for (const e of entities) {
    const rs = groups.get(e)!;
    const entityTiers = rs.map((r) => {
      const own = r.entity ? r.sites : r.sites.filter((s) => s.entity === e);
      const active = own.filter((s) => !s.waived).map((s) => s.tier);
      return r.entity ? r.tier : active.length ? weakestProofTier(active) : "PROVEN";
    });
    const tier = weakestProofTier(entityTiers);
    out.push("", `${tierBadge(tier, paint)} ${paint("bold", e)}`);
    rs.forEach((r, i) => {
      const own = r.entity ? r.sites : r.sites.filter((s) => s.entity === e);
      out.push(`    ${tierBadge(entityTiers[i], paint)} ${rollupLabel(r)} ${paint("dim", r.entity ? countsLine(r) : `${own.length} finding(s)`)}`);
    });
  }
  if (out.length === 0) out.push("", paint("dim", "  no entity-scoped results"));
  return out;
}

function byHandler(report: AnalysisReport, paint: Paint, opts: FormatOptions): string[] {
  const groups = new Map<string, { rollup: RuleRollup; site: SiteEvaluation }[]>();
  for (const x of allSites(report)) {
    const list = groups.get(x.site.handler) ?? [];
    list.push(x);
    groups.set(x.site.handler, list);
  }
  const out: string[] = [];
  const entries = [...groups].map(([h, xs]) => {
    const active = xs.filter((x) => !x.site.waived).map((x) => x.site.tier);
    return { h, xs, tier: active.length ? weakestProofTier(active) : ("PROVEN" as ProofTier) };
  });
  entries.sort((a, b) => PROOF_TIER_RANK[a.tier] - PROOF_TIER_RANK[b.tier] || a.h.localeCompare(b.h));
  for (const { h, xs, tier } of entries) {
    out.push("", `${tierBadge(tier, paint)} ${paint("bold", h)} ${paint("dim", rel(report, xs[0].site.span.file, opts))}`);
    for (const { rollup, site } of xs.sort((a, b) => PROOF_TIER_RANK[a.site.tier] - PROOF_TIER_RANK[b.site.tier])) {
      const badge = site.waived ? paint("cyan", " [WAIVED]") : "";
      out.push(`    ${tierBadge(site.tier, paint)} ${rollupLabel(rollup)} ${site.entity === "-" ? site.op : `${site.entity}.${site.op}`} ${paint("dim", `:${site.span.line}`)}${badge}`);
    }
  }
  if (out.length === 0) out.push("", paint("dim", "  no sites"));
  return out;
}

function opaqueView(report: AnalysisReport, paint: Paint, opts: FormatOptions): string[] {
  const out = ["", paint("bold", `Opaque writes (${report.opaqueSites.length})`)];
  for (const o of report.opaqueSites) {
    const keys = o.possibleKeys === undefined ? "" : o.possibleKeys === "unbounded" ? paint("red", " keys: unbounded") : ` keys: ${o.possibleKeys.join(", ")}`;
    out.push(`  ${paint("magenta", "?")} ${o.handler} ${o.entity} ${paint("dim", `${rel(report, o.span.file, opts)}:${o.span.line}`)}${keys}`);
    out.push(`      ${paint("dim", o.reason)}`);
  }
  out.push("", paint("bold", `Handle escapes (${report.handleEscapes.length})`));
  for (const h of report.handleEscapes) out.push(`  ${paint("yellow", "!")} ${rel(report, h.file, opts)}:${h.line} ${h.store ? `[${h.store}] ` : ""}${h.reason}`);
  return out;
}

/** `invar status` */
export function formatStatus(report: AnalysisReport, opts: StatusOptions = {}): string {
  const paint = painter(opts.color);
  const body = opts.opaque
    ? opaqueView(report, paint, opts)
    : opts.by === "entity"
      ? byEntity(report, paint)
      : opts.by === "handler"
        ? byHandler(report, paint, opts)
        : byRule(report, paint);
  return [header(report, "invar status", opts), ...body, "", footer(report, opts)].join("\n");
}

function siteLines(report: AnalysisReport, r: RuleRollup, paint: Paint, opts: FormatOptions): string[] {
  const max = opts.maxSites ?? 50;
  const sorted = [...r.sites].sort((a, b) => PROOF_TIER_RANK[a.tier] - PROOF_TIER_RANK[b.tier] || a.handler.localeCompare(b.handler));
  const out: string[] = [];
  for (const s of sorted.slice(0, max)) {
    const proof = s.proof ? paint("dim", ` (${s.proof})`) : "";
    const waived = s.waived ? paint("cyan", ` [WAIVED: ${s.waived.reason}]`) : "";
    out.push(`    ${tierBadge(s.tier, paint)} ${s.handler} ${s.op} ${paint("dim", `${rel(report, s.span.file, opts)}:${s.span.line}`)}${proof}${waived}`);
    out.push(`        ${s.detail}`);
    if (s.counterexample && s.tier !== "PROVEN") out.push(`        ${paint("dim", `counterexample: ${s.counterexample}`)}`);
  }
  if (sorted.length > max) out.push(paint("dim", `    … ${sorted.length - max} more`));
  return out;
}

/** `invar rules` — Layer 2 rule-by-rule detail. */
export function formatRules(report: AnalysisReport, opts: FormatOptions = {}): string {
  const paint = painter(opts.color);
  const out = [header(report, "invar rules", opts)];
  if (report.layer2.length === 0) out.push("", paint("dim", "No Layer 2 rules loaded. Draft one with `invar infer --write`."));
  for (const r of [...report.layer2].sort((a, b) => (a.entity ?? "").localeCompare(b.entity ?? "") || a.kind.localeCompare(b.kind))) {
    out.push("", `${tierBadge(r.tier, paint)} ${paint("bold", rollupLabel(r))} ${paint("dim", countsLine(r))}`);
    if (r.note) out.push(`    ${paint("dim", r.note)}`);
    out.push(...siteLines(report, r, paint, opts));
  }
  if (report.ungoverned.length) {
    out.push("", paint("bold", "Ungoverned lifecycles"));
    for (const u of report.ungoverned) {
      out.push(`  ${u.entity}.${u.field} ${paint("dim", `{${u.states.join(", ")}}`)}`);
      for (const e of u.edges) out.push(`    ${tierBadge(e.tier, paint)} ${e.from} → ${e.to}`);
    }
  }
  out.push("", footer(report, opts));
  return out.join("\n");
}

function diagnosticLines(report: AnalysisReport, d: Diagnostic, paint: Paint, opts: FormatOptions): string[] {
  const sev = d.severity === "error" ? paint("red", "error") : d.severity === "warn" ? paint("yellow", "warn ") : paint("cyan", "info ");
  const tier = d.tier ? ` ${tierBadge(d.tier, paint).trimEnd()}` : "";
  const waived = d.waived ? paint("cyan", ` [WAIVED: ${d.waived.reason}]`) : "";
  const out = [`${sev} ${paint("bold", d.ruleId)}${tier} ${paint("dim", `${rel(report, d.span.file, opts)}:${d.span.line}:${d.span.col}`)}${waived}`, `  ${d.message}`];
  if (d.counterexample) out.push(`  ${paint("dim", `counterexample: ${d.counterexample}`)}`);
  if (d.suggestion) out.push(`  ${paint("dim", `fix: ${d.suggestion}`)}`);
  return out;
}

/** `invar verify` — every diagnostic, then the weakest-link summary (and baseline diff when given). */
export function formatVerify(report: AnalysisReport, diff?: BaselineDiff, opts: FormatOptions = {}): string {
  const paint = painter(opts.color);
  const out = [header(report, "invar verify", opts)];
  const sevRank = { error: 0, warn: 1, info: 2 } as const;
  const active = report.diagnostics.filter((d) => !d.waived).sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
  const waived = report.diagnostics.filter((d) => d.waived);
  const newSet = diff ? new Set(diff.newViolations.map((d) => d.fingerprint)) : undefined;
  for (const d of active) {
    out.push("", ...diagnosticLines(report, d, paint, opts).map((l, i) => (i === 0 && newSet?.has(d.fingerprint) ? `${l} ${paint("red", "[NEW]")}` : l)));
  }
  if (waived.length) {
    out.push("", paint("bold", `Waived (${waived.length})`));
    for (const d of waived) out.push(...diagnosticLines(report, d, paint, opts).slice(0, 2));
  }
  out.push("", paint("bold", "Weakest links"));
  out.push(...rollupLines([...report.layer1, ...report.layer2].filter((r) => r.tier !== "PROVEN"), paint, 32));
  if (![...report.layer1, ...report.layer2].some((r) => r.tier !== "PROVEN")) out.push(paint("green", "  all rules PROVEN"));
  if (diff) out.push("", formatDiffSummary(diff, paint));
  out.push("", footer(report, opts));
  return out.join("\n");
}

function formatDiffSummary(diff: BaselineDiff, paint: Paint): string {
  return [
    paint("bold", "Baseline"),
    `  ${diff.newViolations.length ? paint("red", `${diff.newViolations.length} new`) : "0 new"} · ${diff.regressions.length ? paint("red", `${diff.regressions.length} regressed`) : "0 regressed"} · ${paint("green", `${diff.resolved.length} resolved`)} · ${diff.unchanged.length} unchanged`,
  ].join("\n");
}

/** `invar diff` */
export function formatDiff(diff: BaselineDiff, report?: AnalysisReport, opts: FormatOptions = {}): string {
  const paint = painter(opts.color);
  const out: string[] = [];
  if (report) out.push(header(report, "invar diff", opts), "");
  out.push(formatDiffSummary(diff, paint));
  const loc = (d: Diagnostic) => `${report ? rel(report, d.span.file, opts) : d.span.file}:${d.span.line}`;
  if (diff.newViolations.length) {
    out.push("", paint("bold", "New"));
    for (const d of diff.newViolations) out.push(`  ${paint("red", "+")} ${d.ruleId} ${d.tier ? `${d.tier} ` : ""}${paint("dim", loc(d))}  ${d.message}`);
  }
  if (diff.regressions.length) {
    out.push("", paint("bold", "Regressed"));
    for (const { diagnostic: d, previous: p } of diff.regressions) {
      out.push(`  ${paint("red", "↓")} ${d.ruleId} ${p.tier ?? p.severity} → ${d.tier ?? d.severity} ${paint("dim", loc(d))}  ${d.message}`);
    }
  }
  if (diff.resolved.length) {
    out.push("", paint("bold", "Resolved"));
    for (const e of diff.resolved) out.push(`  ${paint("green", "-")} ${e.ruleId} ${paint("dim", e.fingerprint)}`);
  }
  return out.join("\n");
}
