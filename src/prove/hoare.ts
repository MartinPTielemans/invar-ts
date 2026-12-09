/**
 * Single-obligation Hoare engine.
 *
 * - Query A (`atomic` + `stable` guards):  always(old) ∧ guardsA ∧ write ⇒ post(new)  valid → `PROVEN`
 * - Query B (all guards incl. `stale`):    always(old) ∧ guardsB ∧ write ⇒ post(new)  valid → `SEQUENTIAL`
 * - Query B invalid → `VIOLATED` or `OPAQUE` under the `opaqueVars` contract.
 *
 * Pure finite-domain `lifecycle` checks use finite-set inclusion with zero solver spawn.
 */

import type { EntitySchemaFact, Expr, FieldPath, FieldValue, FieldWrite, GuardFact, WriteFact } from "../ir/facts.js";
import type { GuardClass, ProofBasis, ProofTier } from "../ir/derived.js";
import type { LifecycleRuleSpec } from "../ir/rules.js";
import type { BatchQuery } from "../solver.js";
import { SmtEncoder, smtAnd, smtNot, type Encoded } from "./encode.js";
import { fromSet, setToString, toSet, type FieldMatcher } from "./finite.js";
import type { ProofSession } from "./session.js";

// ---------------------------------------------------------------------------
// Lifecycle (finite-set)
// ---------------------------------------------------------------------------

export interface ClassifiedGuard {
  readonly predicate: Expr;
  readonly classification: GuardClass;
  readonly opaque?: boolean;
}

export interface LifecycleEdge {
  readonly from: string;
  readonly to: string;
  readonly allowed: boolean;
  readonly legacy: boolean;
}

export interface LifecycleSiteResult {
  readonly field: FieldPath;
  readonly tier: ProofTier;
  readonly proof?: ProofBasis;
  readonly detail: string;
  readonly counterexample?: string;
  readonly edges: readonly LifecycleEdge[];
  readonly branch: "create" | "update";
}

export function lifecycleDomain(spec: LifecycleRuleSpec, schema?: EntitySchemaFact): string[] {
  const out = new Set<string>(spec.states ?? schema?.enumFields[spec.field] ?? []);
  for (const s of spec.initial) out.add(s);
  for (const [from, tos] of Object.entries(spec.moves)) {
    out.add(from);
    for (const t of tos) out.add(t);
  }
  for (const [from, tos] of Object.entries(spec.legacy ?? {})) {
    out.add(from);
    for (const t of tos) out.add(t);
  }
  for (const t of spec.terminal ?? []) out.add(t);
  return [...out];
}

function edgeAllowed(spec: LifecycleRuleSpec, from: string, to: string): { allowed: boolean; legacy: boolean } {
  if (spec.moves[from]?.includes(to)) return { allowed: true, legacy: false };
  if (spec.legacy?.[from]?.includes(to)) return { allowed: true, legacy: true };
  return { allowed: false, legacy: false };
}

function findFieldWrite(list: readonly FieldWrite[], path: FieldPath): FieldWrite | undefined {
  return list.find((f) => f.path === path);
}

function overlapsOpaque(w: WriteFact, path: FieldPath): string | undefined {
  for (const o of w.opaqueSpreads ?? []) {
    if (o.possibleKeys === "unbounded") return o.exprText ?? o.reason;
    if (o.possibleKeys.some((k) => k === path || path.startsWith(`${k}.`) || k.startsWith(`${path}.`))) return o.exprText ?? o.reason;
  }
  return undefined;
}

function nestedOverlap(list: readonly FieldWrite[], path: FieldPath): FieldWrite | undefined {
  return list.find((f) => f.path !== path && (path.startsWith(`${f.path}.`) || f.path.startsWith(`${path}.`)));
}

export interface LifecycleWriteInput {
  readonly spec: LifecycleRuleSpec;
  readonly write: WriteFact;
  readonly domain: readonly string[];
  readonly match: FieldMatcher;
  readonly guards: readonly ClassifiedGuard[];
  readonly provenanceCapped?: string;
}

/** Evaluates one write against one lifecycle. Returns `[]` when the write does not touch the field. */
export function evaluateLifecycleWrite(input: LifecycleWriteInput): LifecycleSiteResult[] {
  const { spec, write: w, domain, match, guards } = input;
  if (w.op === "delete") return [];
  const out: LifecycleSiteResult[] = [];
  const opaque = overlapsOpaque(w, spec.field);

  const valueResult = (list: readonly FieldWrite[], mode: "create" | "update"): { value?: FieldValue; opaqueText?: string } | undefined => {
    const fw = findFieldWrite(list, spec.field);
    if (fw) return { value: fw.value };
    const nested = nestedOverlap(list, spec.field);
    if (nested) return { opaqueText: `nested write ${nested.path}` };
    if (opaque) return { opaqueText: opaque };
    if (mode === "create") return { opaqueText: `${spec.field} omitted on create (schema default)` };
    if (w.op === "replace") return { opaqueText: `${spec.field} omitted by replace (becomes absent)` };
    return undefined;
  };

  // Create branch.
  if (w.op === "insert" || w.op === "upsert") {
    const list = w.op === "insert" ? w.fields : (w.createFields ?? w.fields);
    const vr = valueResult(list, "create")!;
    const ts = vr.value ? toSet(vr.value, domain) : { kind: "opaque" as const, text: vr.opaqueText ?? "opaque" };
    if (ts.kind === "opaque") {
      out.push({ field: spec.field, tier: "OPAQUE", detail: `create sets ${spec.field} from opaque ${ts.text}`, edges: [], branch: "create" });
    } else {
      const bad = [...ts.values].filter((v) => !spec.initial.includes(v));
      out.push(
        bad.length
          ? {
              field: spec.field,
              tier: "VIOLATED",
              detail: `create sets ${spec.field} to ${setToString(bad)} outside initial ${setToString(spec.initial)}`,
              counterexample: `∅ → ${bad[0]}`,
              edges: bad.map((b) => ({ from: "∅", to: b, allowed: false, legacy: false })),
              branch: "create",
            }
          : {
              field: spec.field,
              tier: "PROVEN",
              proof: "finite-set",
              detail: `create sets ${spec.field} to ${setToString(ts.values)} ⊆ initial`,
              edges: [...ts.values].map((v) => ({ from: "∅", to: v, allowed: true, legacy: false })),
              branch: "create",
            },
      );
    }
  }

  // Update branch.
  const updList = w.op === "upsert" ? (w.onConflict?.mode === "update" ? (w.onConflict.updateFields ?? []) : null) : w.op === "insert" ? null : w.fields;
  if (updList) {
    const vr = valueResult(updList, "update");
    if (vr) {
      const extraGuards: ClassifiedGuard[] =
        w.op === "upsert" ? (w.onConflict?.updateGuards ?? []).map((g) => ({ predicate: g.predicate, classification: "atomic" as const })) : [];
      const all = [...guards, ...extraGuards];
      const preds = (pred: (g: ClassifiedGuard) => boolean) => all.filter(pred).map((g) => g.predicate);
      const fromAtomic = fromSet(preds((g) => g.classification === "atomic"), match, domain);
      const fromA = fromSet(preds((g) => g.classification === "atomic" || g.classification === "stable"), match, domain);
      const fromB = fromSet(preds(() => true), match, domain);
      const ts = vr.value ? toSet(vr.value, domain) : { kind: "opaque" as const, text: vr.opaqueText ?? "opaque" };
      if (ts.kind === "opaque") {
        out.push({ field: spec.field, tier: "OPAQUE", detail: `update sets ${spec.field} from opaque ${ts.text}`, edges: [], branch: "update" });
      } else {
        const edgesOf = (from: Set<string>) =>
          [...from].flatMap((f) => [...ts.values].map((t) => ({ from: f, to: t, ...edgeAllowed(spec, f, t) })));
        const ok = (from: Set<string>) => edgesOf(from).every((e) => e.allowed);
        const edgesB = edgesOf(fromB);
        const legacyUsed = edgesB.some((e) => e.legacy);
        const legacyNote = legacyUsed ? " (uses legacy edge)" : "";
        let r: LifecycleSiteResult;
        if (!ok(fromB)) {
          const bad = edgesB.find((e) => !e.allowed)!;
          r = {
            field: spec.field,
            tier: "VIOLATED",
            detail: `${spec.field}: ${bad.from} → ${bad.to} is not an allowed move (guards admit from-set ${setToString(fromB)})`,
            counterexample: `${bad.from} → ${bad.to}`,
            edges: edgesB,
            branch: "update",
          };
        } else if (ok(fromAtomic)) {
          r = { field: spec.field, tier: "PROVEN", proof: "atomic", detail: `from ${setToString(fromAtomic)} → ${setToString(ts.values)} under atomic guards${legacyNote}`, edges: edgesB, branch: "update" };
        } else if (ok(fromA) && !spec.assertAtomic) {
          r = { field: spec.field, tier: "PROVEN", proof: "interference-free", detail: `from ${setToString(fromA)} → ${setToString(ts.values)} under atomic + interference-free guards${legacyNote}`, edges: edgesB, branch: "update" };
        } else if (spec.assertAtomic) {
          const bad = edgesOf(fromAtomic).find((e) => !e.allowed);
          r = {
            field: spec.field,
            tier: "VIOLATED",
            detail: `assertAtomic: ${spec.field} transition is only sequentially guarded (atomic from-set ${setToString(fromAtomic)})`,
            counterexample: bad ? `concurrent: ${bad.from} → ${bad.to}` : undefined,
            edges: edgesB,
            branch: "update",
          };
        } else {
          const bad = edgesOf(fromA).find((e) => !e.allowed);
          r = {
            field: spec.field,
            tier: "SEQUENTIAL",
            detail: `${spec.field} guard is stale: atomic from-set ${setToString(fromA)} admits ${bad ? `${bad.from} → ${bad.to}` : "disallowed moves"}${legacyNote}`,
            counterexample: bad ? `concurrent: ${bad.from} → ${bad.to}` : undefined,
            edges: edgesB,
            branch: "update",
          };
        }
        out.push(r);
      }
    }
  }

  if (input.provenanceCapped) {
    return out.map((r) => (r.tier === "PROVEN" ? { ...r, tier: "SEQUENTIAL", proof: undefined, detail: `${r.detail}; capped: ${input.provenanceCapped}` } : r));
  }
  return out;
}

// ---------------------------------------------------------------------------
// SMT obligations (Query A / Query B)
// ---------------------------------------------------------------------------

export interface PostConjunct {
  readonly name: string;
  readonly expr?: Expr;
  /** Custom post builder (e.g. frozen field equality). */
  readonly build?: (enc: SmtEncoder) => Encoded;
}

export interface HoareObligation {
  readonly write: WriteFact;
  readonly entities: Readonly<Record<string, EntitySchemaFact>>;
  readonly readEntity: (readId: string) => string | undefined;
  /** Row invariants assumed on the old row (when present). */
  readonly invariants: readonly Expr[];
  /** Extra old-state assumptions (e.g. frozen `when`). */
  readonly pre?: readonly Expr[];
  readonly posts: readonly PostConjunct[];
  readonly guardsA: readonly GuardFact[];
  readonly guardsB: readonly GuardFact[];
  /** True when `guardsA` includes a guard upgraded to `stable` (proof = interference-free). */
  readonly stableUsed: boolean;
  /** True when some guard controlling the write has an opaque source or predicate. */
  readonly opaqueGuardControls: boolean;
  readonly provenanceCapped?: string;
}

export interface HoareVerdict {
  readonly tier: ProofTier;
  readonly proof?: ProofBasis;
  readonly detail: string;
  readonly violated?: string;
  readonly counterexample?: string;
  readonly opaqueExpr?: string;
}

interface BuiltQuery {
  readonly enc: SmtEncoder;
  readonly query: BatchQuery;
  readonly postVars: ReadonlySet<string>;
}

function buildQuery(ob: HoareObligation, guards: readonly GuardFact[] | null, post: PostConjunct, negatePost: boolean): BuiltQuery {
  const ent = ob.write.entity;
  const enc = new SmtEncoder({ entities: ob.entities, readEntity: ob.readEntity });
  enc.prepare([...ob.invariants, ...(ob.pre ?? []), ...ob.posts.map((p) => p.expr), ...(guards ?? []).map((g) => g.predicate)], ent, [ob.write]);
  const postEnc = post.expr ? enc.encodeBool(post.expr, { entity: ent, side: "new" }) : post.build!(enc);
  const inv = ob.invariants.map((e) => enc.encodeBool(e, { entity: ent, side: "old" }).smt);
  const pre = (ob.pre ?? []).map((e) => enc.encodeBool(e, { entity: ent, side: "old" }).smt);
  const g = guards ? enc.encodeGuards(guards, ent).smt : "true";
  const pOld = enc.presentVar(ent, "old");
  const tr = enc.encodeWrite(ob.write);
  const assertions = [
    ...enc.domainAssertions(),
    `(=> ${pOld} ${smtAnd(inv)})`,
    ...pre,
    g,
    ...tr.assertions,
    negatePost ? smtNot(postEnc.smt) : postEnc.smt,
  ].filter((a) => a !== "true");
  const cone = enc.cone(postEnc.vars);
  const getValues = [...cone].filter((v) => /^(e_|p_|v_|x_)/.test(v)).sort().slice(0, 24);
  return { enc, query: { decls: enc.declarations(), assertions, getValues }, postVars: postEnc.vars };
}

function renderCounterexample(enc: SmtEncoder, entity: string, values: ReadonlyMap<string, string> | undefined): string | undefined {
  if (!values || values.size === 0) return undefined;
  const prefix = `e_${entity.replace(/\./g, "__").replace(/[^A-Za-z0-9_]/g, "_")}_`;
  const rows = new Map<string, { old?: string; new?: string }>();
  const other: string[] = [];
  for (const [k, raw] of values) {
    const v = enc.renderValue(raw);
    if (k.startsWith(prefix)) {
      const rest = k.slice(prefix.length);
      const side = rest.startsWith("old_") ? "old" : rest.startsWith("new_") ? "new" : undefined;
      if (side) {
        const field = rest.slice(4).replace(/__/g, ".");
        const row = rows.get(field) ?? {};
        row[side] = v;
        rows.set(field, row);
        continue;
      }
    }
    other.push(`${k.replace(/^p_/, "arg ").replace(/^v_/, "").replace(/^x_/, "")}=${v}`);
  }
  const parts = [...rows].map(([f, r]) => `${f}: ${r.old ?? "?"} → ${r.new ?? "?"}`);
  return [...parts, ...other].join(", ");
}

/** Runs Query A then Query B for each post conjunct. */
export async function proveObligation(session: ProofSession, ob: HoareObligation): Promise<HoareVerdict> {
  if (ob.posts.length === 0) return { tier: "PROVEN", proof: "z3", detail: "no obligations" };
  const qa = ob.posts.map((p) => buildQuery(ob, ob.guardsA, p, true));
  const ra = await session.check(qa.map((q) => q.query));
  if (ra.every((r) => r.status === "unsat")) {
    const proof: ProofBasis = ob.stableUsed ? "interference-free" : "atomic";
    if (ob.provenanceCapped) return { tier: "SEQUENTIAL", detail: `valid under atomic guards; capped: ${ob.provenanceCapped}` };
    return { tier: "PROVEN", proof, detail: `Query A valid (${proof} guards)` };
  }
  const qb = ob.posts.map((p) => buildQuery(ob, ob.guardsB, p, true));
  const rb = await session.check(qb.map((q) => q.query));
  if (rb.every((r) => r.status === "unsat")) {
    const failing = ob.posts[ra.findIndex((r) => r.status !== "unsat")];
    const ce = renderCounterexample(qa[ra.findIndex((r) => r.status !== "unsat")].enc, ob.write.entity, ra.find((r) => r.status === "sat")?.values);
    return {
      tier: "SEQUENTIAL",
      detail: `holds sequentially; concurrent interleaving may break ${failing?.name ?? "post"}`,
      violated: failing?.name,
      counterexample: ce ? `concurrent: ${ce}` : undefined,
    };
  }
  const i = rb.findIndex((r) => r.status !== "unsat");
  const res = rb[i];
  const built = qb[i];
  const post = ob.posts[i];
  if (res.status === "unknown") {
    const why = session.unavailableReason;
    return why
      ? { tier: "UNCHECKED", detail: `${post.name}: ${why}`, violated: post.name }
      : { tier: "OPAQUE", detail: `${post.name}: solver returned unknown`, violated: post.name };
  }
  const opaqueInCone = built.enc.opaqueInCone(built.postVars);
  if (opaqueInCone.length > 0) {
    return {
      tier: "OPAQUE",
      detail: `${post.name} depends on opaque ${opaqueInCone.map((o) => o.text).join(", ")}`,
      violated: post.name,
      opaqueExpr: opaqueInCone[0].text,
    };
  }
  if (ob.opaqueGuardControls) {
    // Violated regardless of guards only if ∀ old. always(old) ⇒ ¬post(new).
    const forall = buildQuery(ob, null, post, false);
    const [rf] = await session.check([forall.query]);
    if (rf.status !== "unsat") {
      return { tier: "OPAQUE", detail: `${post.name}: an opaque guard controls this write`, violated: post.name, opaqueExpr: "guard" };
    }
  }
  return {
    tier: "VIOLATED",
    detail: `${post.name} can be violated`,
    violated: post.name,
    counterexample: renderCounterexample(built.enc, ob.write.entity, res.values),
  };
}
