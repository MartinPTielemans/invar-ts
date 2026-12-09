/**
 * Layer 2 evaluators: `lifecycle`, `row`, `frozen`, `unique`, `scoped`, `audit`.
 */

import type { Expr, FieldPath, WriteFact } from "../../ir/facts.js";
import type { DiagnosticSeverity, ProofBasis, ProofTier } from "../../ir/derived.js";
import type {
  AuditRuleSpec,
  EntityRulesSpec,
  FrozenRuleSpec,
  LifecycleRuleSpec,
  RulesSpec,
  ScopedRuleSpec,
  UniqueRuleSpec,
} from "../../ir/rules.js";
import { atomicOrStableGuards, type ClassifierResult, type WriteAnalysis } from "../../analysis/classifier.js";
import {
  canonicalJson,
  createFieldWrites,
  entrypointForWrite,
  exprHasOpaque,
  fieldRefs,
  firstOpaqueText,
  writesPath,
  type FactsIndex,
} from "../../analysis/context.js";
import { scopeChain } from "../../analysis/cfg.js";
import { matchField } from "../../prove/finite.js";
import { evaluateLifecycleWrite, lifecycleDomain, proveObligation, type HoareObligation, type PostConjunct } from "../../prove/hoare.js";
import type { ProofSession } from "../../prove/session.js";
import type { CheckResult, Finding, SiteResult } from "../types.js";

export interface Layer2Context {
  readonly result: ClassifierResult;
  readonly rules: RulesSpec;
  readonly session: ProofSession;
}

function severityFor(tier: ProofTier): DiagnosticSeverity | undefined {
  switch (tier) {
    case "VIOLATED":
    case "SEQUENTIAL":
      return "error";
    case "OPAQUE":
    case "UNCHECKED":
      return "warn";
    default:
      return undefined;
  }
}

function siteOf(w: WriteFact, tier: ProofTier, detail: string, extra: Partial<SiteResult> = {}): SiteResult {
  return { writeId: w.id, handler: w.handler, entity: w.entity, op: w.op, span: w.span, tier, detail, ...extra };
}

function findingsFromSites(ruleId: string, sites: readonly SiteResult[], opts: { field?: FieldPath; severity?: (s: SiteResult) => DiagnosticSeverity | undefined; suggestion?: string } = {}): Finding[] {
  const out: Finding[] = [];
  for (const s of sites) {
    const sev = opts.severity ? opts.severity(s) : severityFor(s.tier);
    if (!sev) continue;
    out.push({
      ruleId,
      layer: "layer2",
      severity: sev,
      tier: s.tier,
      ...(s.proof ? { proof: s.proof } : {}),
      entity: s.entity,
      ...(opts.field ? { field: opts.field } : {}),
      fields: s.fields ?? (opts.field ? [opts.field] : []),
      writeId: s.writeId,
      handler: s.handler,
      span: s.span,
      message: `${ruleId} on ${s.entity}${opts.field ? `.${opts.field}` : ""} [${s.tier}] ${s.handler}: ${s.detail}`,
      ...(s.counterexample ? { counterexample: s.counterexample } : {}),
      ...(opts.suggestion ? { suggestion: opts.suggestion } : {}),
    });
  }
  return out;
}

function resolver(idx: FactsIndex, entity: string) {
  return (e: Extract<Expr, { kind: "field" }>) => e.entity ?? (e.readId ? idx.reads.get(e.readId)?.entity : undefined) ?? entity;
}

function relFile(idx: FactsIndex, file: string): string {
  const root = idx.facts.rootDir.replace(/\/$/, "");
  return file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

export function evaluateLifecycle(ctx: Layer2Context, entity: string, spec: LifecycleRuleSpec): CheckResult {
  const idx = ctx.result.index;
  const domain = lifecycleDomain(spec, idx.entity(entity));
  const match = matchField(spec.field, resolver(idx, entity), entity);
  const sites: SiteResult[] = [];
  for (const w of idx.writersByEntity.get(entity) ?? []) {
    const wa = ctx.result.writes.get(w.id)!;
    const results = evaluateLifecycleWrite({
      spec,
      write: w,
      domain,
      match,
      guards: wa.guards.map((g) => ({ predicate: w.guards[g.guardIndex].predicate, classification: g.classification, opaque: g.hasOpaqueSource })),
      provenanceCapped: wa.provenanceCapped,
    });
    if (results.length === 0) continue;
    const allowed =
      !spec.allowedWriters ||
      spec.allowedWriters.some((a) => a === w.handler || a === `${w.span.file}#${w.handler}` || a === `${relFile(idx, w.span.file)}#${w.handler}`);
    for (const r of results) {
      if (!allowed && r.tier !== "VIOLATED") {
        sites.push(siteOf(w, "VIOLATED", `${w.handler} is not in allowedWriters for ${entity}.${spec.field}`, { fields: [spec.field], counterexample: r.edges[0] ? `${r.edges[0].from} → ${r.edges[0].to}` : undefined }));
        continue;
      }
      const ce = r.counterexample ?? (r.tier === "SEQUENTIAL" ? wa.guards.find((g) => g.interferenceCounterexample)?.interferenceCounterexample : undefined);
      sites.push(
        siteOf(w, r.tier, `${r.branch}: ${r.detail}`, {
          ...(r.proof ? { proof: r.proof } : {}),
          ...(ce ? { counterexample: ce } : {}),
          fields: [spec.field],
        }),
      );
    }
  }
  return {
    ruleId: "lifecycle",
    layer: "layer2",
    kind: "lifecycle",
    entity,
    field: spec.field,
    findings: findingsFromSites("lifecycle", sites, { field: spec.field, suggestion: `Guard the source state atomically (WHERE ${spec.field} IN (...)) or lock the row.` }),
    sitesChecked: sites.length,
    sites,
    note: [spec.assertAtomic ? "assertAtomic" : "", spec.legacy ? "legacy edges tolerated" : "", spec.allowedWriters ? `allowedWriters: ${spec.allowedWriters.join(", ")}` : ""].filter(Boolean).join("; ") || undefined,
  };
}

// ---------------------------------------------------------------------------
// row (Z3 Query A / B)
// ---------------------------------------------------------------------------

function obligationBase(ctx: Layer2Context, wa: WriteAnalysis): Pick<HoareObligation, "write" | "entities" | "readEntity" | "guardsA" | "guardsB" | "stableUsed" | "opaqueGuardControls" | "provenanceCapped"> {
  const idx = ctx.result.index;
  const w = wa.write;
  return {
    write: w,
    entities: idx.facts.entities,
    readEntity: (id) => idx.reads.get(id)?.entity,
    guardsA: atomicOrStableGuards(ctx.result, w.id),
    guardsB: [...w.guards],
    stableUsed: wa.guards.some((g) => g.classification === "stable"),
    opaqueGuardControls: wa.guards.some((g) => g.hasOpaqueSource) || w.guards.some((g) => exprHasOpaque(g.predicate)),
    ...(wa.provenanceCapped ? { provenanceCapped: wa.provenanceCapped } : {}),
  };
}

function touchesAny(w: WriteFact, fields: readonly FieldPath[]): boolean {
  if (w.op === "insert" || w.op === "upsert" || w.op === "replace") return true;
  return fields.some((f) => writesPath(w, f));
}

export async function evaluateRows(ctx: Layer2Context, entity: string, spec: EntityRulesSpec): Promise<CheckResult> {
  const idx = ctx.result.index;
  const sites: SiteResult[] = [];
  const parsed = spec.rows.filter((r) => r.expr && !exprHasOpaque(r.expr));
  const unparsed = spec.rows.filter((r) => !r.expr || exprHasOpaque(r.expr));
  const invariants = parsed.map((r) => r.expr!);
  const rowFields = [...new Set(invariants.flatMap((e) => fieldRefs(e).map((r) => r.path)))];
  for (const w of idx.writersByEntity.get(entity) ?? []) {
    if (w.op === "delete") continue;
    const wa = ctx.result.writes.get(w.id)!;
    for (const u of unparsed) {
      sites.push(siteOf(w, "UNCHECKED", `row(${u.name}) predicate not statically extractable${u.expr ? `: ${firstOpaqueText(u.expr)}` : ""}`, { fields: [] }));
    }
    if (parsed.length === 0) continue;
    if (!touchesAny(w, rowFields)) {
      sites.push(siteOf(w, "PROVEN", `frame: write does not touch ${rowFields.join(", ")}`, { proof: "atomic", fields: rowFields }));
      continue;
    }
    const posts: PostConjunct[] = parsed.map((r) => ({ name: `row(${r.name})`, expr: r.expr }));
    const v = await proveObligation(ctx.session, { ...obligationBase(ctx, wa), invariants, posts });
    const violatedFields = v.violated ? fieldRefs(parsed.find((p) => `row(${p.name})` === v.violated)?.expr ?? { kind: "null" }).map((r) => r.path) : rowFields;
    sites.push(
      siteOf(w, v.tier, v.detail, {
        ...(v.proof ? { proof: v.proof === "z3" ? "z3" : v.proof } : {}),
        ...(v.counterexample ? { counterexample: v.counterexample } : {}),
        fields: [...new Set(violatedFields)],
      }),
    );
  }
  return {
    ruleId: "row",
    layer: "layer2",
    kind: "row",
    entity,
    findings: findingsFromSites("row", sites),
    sitesChecked: sites.length,
    sites,
  };
}

// ---------------------------------------------------------------------------
// frozen
// ---------------------------------------------------------------------------

export async function evaluateFrozen(ctx: Layer2Context, entity: string, spec: FrozenRuleSpec, invariants: readonly Expr[]): Promise<CheckResult> {
  const idx = ctx.result.index;
  const sites: SiteResult[] = [];
  for (const w of idx.writersByEntity.get(entity) ?? []) {
    if (w.op === "insert" || w.op === "delete") continue;
    if (w.op === "upsert" && w.onConflict?.mode !== "update") continue;
    const touched = spec.fields.filter((f) => writesPath(w, f));
    if (touched.length === 0) continue;
    const wa = ctx.result.writes.get(w.id)!;
    if (spec.when && exprHasOpaque(spec.when)) {
      sites.push(siteOf(w, "OPAQUE", `frozen when-condition not extractable: ${firstOpaqueText(spec.when)}`, { fields: touched }));
      continue;
    }
    const posts: PostConjunct[] = touched.map((f) => ({
      name: `${spec.name}:${f}`,
      build: (enc) => {
        const o = enc.rowVar(entity, f, "old");
        const n = enc.rowVar(entity, f, "new");
        return { smt: `(= ${n} ${o})`, sort: "Bool", vars: new Set([n, o]) };
      },
    }));
    const v = await proveObligation(ctx.session, {
      ...obligationBase(ctx, wa),
      invariants,
      ...(spec.when ? { pre: [spec.when] } : {}),
      posts,
    });
    sites.push(
      siteOf(w, v.tier, v.tier === "VIOLATED" ? `writes frozen ${touched.join(", ")}${spec.when ? ` while ${spec.whenSourceText ?? "when"} may hold` : ""}` : v.detail, {
        ...(v.proof ? { proof: v.proof } : {}),
        ...(v.counterexample ? { counterexample: v.counterexample } : {}),
        fields: touched,
      }),
    );
  }
  return {
    ruleId: "frozen",
    layer: "layer2",
    kind: "frozen",
    entity,
    field: spec.fields.join(","),
    findings: findingsFromSites("frozen", sites, { suggestion: `Exclude frozen fields from this write or guard it with the negation of the freeze condition.` }),
    sitesChecked: sites.length,
    sites,
    note: spec.name,
  };
}

// ---------------------------------------------------------------------------
// unique
// ---------------------------------------------------------------------------

export function evaluateUnique(ctx: Layer2Context, entity: string, spec: UniqueRuleSpec): CheckResult {
  const idx = ctx.result.index;
  const schema = idx.entity(entity);
  const sites: SiteResult[] = [];
  const ruleFields = new Set(spec.fields);
  const constraint = schema?.uniqueness.find(
    (c) =>
      c.enforced === "constraint" &&
      c.fields.length > 0 &&
      c.fields.every((f) => ruleFields.has(f)) &&
      (c.partialWhere === undefined || (spec.where !== undefined && canonicalJson(c.partialWhere) === canonicalJson(spec.where))),
  );
  const writers = (idx.writersByEntity.get(entity) ?? []).filter((w) => {
    if (w.op === "delete") return false;
    if (w.op === "insert" || w.op === "upsert") return true;
    return spec.fields.some((f) => writesPath(w, f));
  });
  for (const w of writers) {
    const wa = ctx.result.writes.get(w.id)!;
    if (constraint) {
      sites.push(siteOf(w, "PROVEN", `schema constraint ${constraint.name ?? constraint.fields.join(",")}${constraint.partialWhere ? " (partial)" : ""}`, { proof: "schema", fields: [...spec.fields] }));
      continue;
    }
    if (wa.hasAtomicExistenceBackstop) {
      sites.push(siteOf(w, "PROVEN", "atomic existence check in serializable scope", { proof: "atomic", fields: [...spec.fields] }));
      continue;
    }
    const ex = wa.guards.find((g) => g.role === "existence");
    if (ex) {
      sites.push(
        siteOf(w, "SEQUENTIAL", `existence check is ${ex.classification} (${ex.reason})`, {
          fields: [...spec.fields],
          counterexample: "A: check (absent); B: check (absent); A: write; B: write → duplicate",
        }),
      );
      continue;
    }
    const createOnly = createFieldWrites(w).length > 0 && !spec.fields.some((f) => createFieldWrites(w).some((x) => x.path === f));
    sites.push(
      siteOf(w, createOnly ? "UNCHECKED" : "VIOLATED", createOnly ? `create does not set ${spec.fields.join(", ")}` : `no constraint or existence check guards ${spec.fields.join(", ")}`, {
        fields: [...spec.fields],
        ...(createOnly ? {} : { counterexample: "two writers produce the same key" }),
      }),
    );
  }
  return {
    ruleId: "unique",
    layer: "layer2",
    kind: "unique",
    entity,
    field: spec.fields.join(","),
    findings: findingsFromSites("unique", sites, { suggestion: `Add a unique constraint${spec.where ? " (partial)" : ""} on ${spec.fields.join(", ")} or check existence atomically in a serializable transaction.` }),
    sitesChecked: sites.length,
    sites,
    note: spec.name,
  };
}

// ---------------------------------------------------------------------------
// scoped
// ---------------------------------------------------------------------------

export function evaluateScoped(ctx: Layer2Context, entity: string, spec: ScopedRuleSpec): CheckResult {
  const { result } = ctx;
  const idx = result.index;
  const sites: SiteResult[] = [];
  const by = [spec.by, ...(spec.via ?? [])];
  for (const w of idx.writersByEntity.get(entity) ?? []) {
    const wa = result.writes.get(w.id)!;
    const ep = entrypointForWrite(idx, w);
    const exposure = ep?.exposure ?? "unknown";
    const auth = scopeChain(idx, w.scopeId).find((s) => s.authModel !== "unknown")?.authModel ?? "unknown";
    if (auth === "rls") {
      sites.push(siteOf(w, "OPAQUE", "ASSUMED (rls): row-level security policy enforces scoping (not visible to static analysis)", { proof: "assumed-rls", fields: by }));
      continue;
    }
    if (exposure === "internal" || exposure === "cron" || exposure === "webhook") {
      sites.push(siteOf(w, "SEQUENTIAL", `not client-exposed (${exposure}); scoping delegated to the caller`, { fields: by }));
      continue;
    }
    const clientParams = new Set(ep?.clientParams ?? []);
    if (w.op === "insert" || w.op === "upsert") {
      const fw = createFieldWrites(w).find((f) => by.includes(f.path));
      if (!fw) {
        sites.push(siteOf(w, "VIOLATED", `${exposure} create does not set ${spec.by}`, { fields: by, counterexample: `row created without ${spec.by}` }));
      } else if (fw.value.kind === "param" && fw.value.originReadId === undefined && clientParams.has(fw.value.name)) {
        sites.push(siteOf(w, "VIOLATED", `${spec.by} taken from client input ${fw.value.name}`, { fields: by, counterexample: `client sets ${spec.by} = another tenant` }));
      } else if (fw.value.kind === "opaque") {
        sites.push(siteOf(w, "OPAQUE", `${spec.by} from opaque ${fw.value.exprText ?? fw.value.reason}`, { fields: by }));
      } else {
        sites.push(siteOf(w, "PROVEN", `${spec.by} set from trusted value`, { proof: "atomic", fields: by }));
      }
      if (w.op === "insert") continue;
    }
    const own = wa.ownership;
    if (!own.checked || own.clientCompared) {
      sites.push(
        siteOf(w, "VIOLATED", own.clientCompared ? `${spec.by} compared to client-supplied input` : `${exposure} ${w.op} has no ${spec.by} predicate`, {
          fields: by,
          counterexample: `caller passes another tenant's ${entity} id → ${w.op} succeeds`,
        }),
      );
      continue;
    }
    if (own.via === "statement") {
      sites.push(siteOf(w, "PROVEN", `${spec.by} enforced in-statement`, { proof: "atomic", fields: by }));
      continue;
    }
    const mutable = by.some((f) => result.mutable.isMutable(entity, f));
    sites.push(
      mutable
        ? siteOf(w, "SEQUENTIAL", `post-read ${spec.by} check, but ${spec.by} is mutable`, { fields: by })
        : siteOf(w, "PROVEN", `post-read ${spec.by} check on an immutable owner field`, { proof: "interference-free", fields: by }),
    );
  }
  return {
    ruleId: "scoped",
    layer: "layer2",
    kind: "scoped",
    entity,
    field: spec.by,
    findings: findingsFromSites("scoped", sites, {
      field: spec.by,
      severity: (s) => (s.proof === "assumed-rls" ? "info" : s.detail.startsWith("not client-exposed") ? undefined : severityFor(s.tier)),
      suggestion: `Constrain the write by ${spec.by} = session identity.`,
    }),
    sitesChecked: sites.length,
    sites,
  };
}

// ---------------------------------------------------------------------------
// audit
// ---------------------------------------------------------------------------

export function evaluateAudit(ctx: Layer2Context, entity: string, spec: AuditRuleSpec): CheckResult {
  const idx = ctx.result.index;
  const tier: ProofTier = spec.runtimeWired ? "RUNTIME" : "UNCHECKED";
  const proof: ProofBasis | undefined = spec.runtimeWired ? "runtime" : undefined;
  const sites = (idx.writersByEntity.get(entity) ?? []).map((w) =>
    siteOf(w, tier, spec.runtimeWired ? `audit(${spec.name}) verified by runtime hook` : `audit(${spec.name}) not wired to a runtime hook`, proof ? { proof } : {}),
  );
  return {
    ruleId: "audit",
    layer: "layer2",
    kind: "audit",
    entity,
    findings: spec.runtimeWired
      ? []
      : [
          {
            ruleId: "audit",
            layer: "layer2",
            severity: "info",
            tier: "UNCHECKED",
            entity,
            handler: "(rules)",
            span: { file: ctx.rules.sourceFile ?? "invar.rules.ts", line: 1, col: 1 },
            message: `audit(${spec.name}) on ${entity} is UNCHECKED: wire wrapStoreWithInvariantChecks / a runtime hook in tests`,
          },
        ],
    sitesChecked: sites.length,
    sites,
    note: spec.name,
  };
}

// ---------------------------------------------------------------------------

export async function runLayer2(ctx: Layer2Context): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  for (const [entity, spec] of Object.entries(ctx.rules.entities)) {
    for (const l of spec.lifecycles) out.push(evaluateLifecycle(ctx, entity, l));
    if (spec.rows.length) out.push(await evaluateRows(ctx, entity, spec));
    const invariants = spec.rows.filter((r) => r.expr && !exprHasOpaque(r.expr)).map((r) => r.expr!);
    for (const f of spec.frozen) out.push(await evaluateFrozen(ctx, entity, f, invariants));
    for (const u of spec.unique) out.push(evaluateUnique(ctx, entity, u));
    if (spec.scoped) out.push(evaluateScoped(ctx, entity, spec.scoped));
    for (const a of spec.audits) out.push(evaluateAudit(ctx, entity, a));
  }
  return out;
}

/**
 * Drops Layer 1 `stale-guard-write` findings that overlap a Layer 2 `SEQUENTIAL` finding on the same
 * write + field (Layer 2 carries the richer, rule-named explanation).
 */
export function dedupeLayer1Against(layer1: readonly Finding[], layer2: readonly Finding[]): { kept: Finding[]; dropped: Finding[] } {
  const seq = new Set<string>();
  for (const f of layer2) {
    if (f.tier !== "SEQUENTIAL" || !f.writeId) continue;
    for (const p of f.fields ?? (f.field ? [f.field] : [])) seq.add(`${f.writeId}#${p}`);
  }
  const kept: Finding[] = [];
  const dropped: Finding[] = [];
  for (const f of layer1) {
    const fields = f.fields ?? (f.field ? [f.field] : []);
    if (f.ruleId === "stale-guard-write" && f.writeId && fields.some((p) => seq.has(`${f.writeId}#${p}`))) dropped.push(f);
    else kept.push(f);
  }
  return { kept, dropped };
}
