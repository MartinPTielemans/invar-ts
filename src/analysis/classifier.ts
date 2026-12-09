/**
 * §3 Guard & Read Atomicity Classifier (pure IR only).
 *
 * Classifies every guard source and guard into `atomic | stale | unchecked` (`stable` is assigned
 * later by the Owicki-Gries pass in `src/prove/`), and derives provenance caps, mutable-field
 * census, atomic existence backstops, and ownership facts.
 */

import type {
  EntitySchemaFact,
  Expr,
  FactsIR,
  FieldPath,
  GuardFact,
  GuardSource,
  ReadFact,
  ScopeFact,
  WriteFact,
} from "../ir/facts.js";
import type { DerivedGuard, DerivedWrite, GuardClass, GuardRole } from "../ir/derived.js";
import {
  buildFactsIndex,
  canonicalJson,
  entrypointForWrite,
  exprHasOpaque,
  fieldRefs,
  locKey,
  opaqueKeys,
  pathsOverlap,
  updateFieldWrites,
  allFieldWrites,
  walkExpr,
  type FactsIndex,
  type FieldRef,
} from "./context.js";
import { scopeChain, stepDominates, stepReaches } from "./cfg.js";

// ---------------------------------------------------------------------------
// Row identity matching
// ---------------------------------------------------------------------------

const ID_KEY_STRIP = new Set(["span"]);

function identityKey(preds: readonly Expr[], field: FieldPath): Expr | undefined {
  for (const p of preds) {
    if (p.kind !== "binary" || p.op !== "===") continue;
    if (p.left.kind === "field" && p.left.path === field && p.left.readId === undefined) return p.right;
    if (p.right.kind === "field" && p.right.path === field && p.right.readId === undefined) return p.left;
  }
  return undefined;
}

/**
 * `R` and `W` address the same row: for every `EntitySchema.identity` field, both pin it to the same
 * value (structurally), or `W` pins it to `R`'s own identity field.
 */
export function sameRow(idx: FactsIndex, r: Pick<ReadFact, "id" | "entity" | "identityPredicates">, w: WriteFact): boolean {
  if (r.entity !== w.entity) return false;
  const schema = idx.entity(w.entity);
  if (!schema || schema.identity.length === 0) return false;
  for (const f of schema.identity) {
    const kw = identityKey(w.identityPredicates, f);
    if (!kw) return false;
    if (kw.kind === "field" && kw.readId === r.id && kw.path === f) continue;
    const kr = identityKey(r.identityPredicates, f);
    if (!kr) return false;
    if (canonicalJson(kr, ID_KEY_STRIP) !== canonicalJson(kw, ID_KEY_STRIP)) return false;
  }
  return true;
}

/** `W` mutates identity, referenced, or unique-key columns (blocks `for_no_key_update` promotion). */
export function mutatesKeyColumns(schema: EntitySchemaFact | undefined, w: WriteFact): boolean {
  if (!schema) return true;
  const keys = new Set<FieldPath>([
    ...schema.identity,
    ...schema.references.map((r) => r.field),
    ...schema.uniqueness.flatMap((u) => u.fields),
  ]);
  if (w.op === "replace") return keys.size > 0;
  const ok = opaqueKeys(w);
  if (ok.unbounded) return true;
  const written = [...allFieldWrites(w).map((f) => f.path), ...ok.keys];
  return written.some((p) => [...keys].some((k) => pathsOverlap(p, k)));
}

function isMysqlRR(scope: ScopeFact): boolean {
  return /mysql|innodb|maria/i.test(scope.dialect ?? "") && scope.isolation === "repeatable_read";
}

/** `R` and `W` live in the same transaction: same scope, or `W` sits in savepoints nested in `R`'s tx scope. */
function sameTxScope(idx: FactsIndex, readScope: string, writeScope: string): ScopeFact | undefined {
  const outer = idx.scopes.get(readScope);
  if (!outer || outer.atomicity !== "tx") return undefined;
  if (readScope === writeScope) return outer;
  for (const s of scopeChain(idx, writeScope)) {
    if (s.id === readScope) return outer;
    if (s.atomicity !== "tx" || s.isSavepoint !== true) return undefined;
  }
  return undefined;
}

const LOCKING = new Set(["for_update", "for_no_key_update"]);

export interface SourceVerdict {
  readonly atomic: boolean;
  readonly reason: string;
  readonly readId?: string;
  readonly opaque?: boolean;
}

/** Per-read atomicity relative to write `W` (§3 clauses 2 and 3). */
export function classifyRead(idx: FactsIndex, r: ReadFact, w: WriteFact): SourceVerdict {
  const rScope = idx.scopes.get(r.scopeId);
  const wScope = idx.scopes.get(w.scopeId);
  if (!rScope || !wScope) return { atomic: false, reason: `read ${r.id}: unknown scope`, readId: r.id };

  // Clause 2: same serializable tx scope (never batch).
  if (r.scopeId === w.scopeId && wScope.atomicity === "tx" && wScope.isolation === "serializable") {
    return { atomic: true, reason: `read ${r.id} in same serializable tx`, readId: r.id };
  }

  // Clause 3: same tx.
  const tx = sameTxScope(idx, r.scopeId, w.scopeId);
  if (tx) {
    // A `FOR UPDATE` lock on `r` prevents any concurrent transaction from mutating or deleting `r`'s
    // row until `tx` commits — even when `w` writes a companion entity (e.g. `INSERT INTO logs`).
    const schema = idx.entity(w.entity);
    const keyMut = r.entity === w.entity && mutatesKeyColumns(schema, w);
    if (r.lockMode === "for_update" || (r.lockMode === "for_no_key_update" && !keyMut)) {
      return { atomic: true, reason: `read ${r.id}: locking read (${r.lockMode}) held in tx`, readId: r.id };
    }
    if (sameRow(idx, r, w)) {
      // (a)
      if (tx.writeConflict === "abort") {
        return { atomic: true, reason: `read ${r.id}: same-row in tx with first-updater abort`, readId: r.id };
      }
      // (c)
      // Spec gate: `isolation === "read_committed" || writeConflict === "abort"`; the abort arm already
      // returned under (a), so only read_committed remains. InnoDB repeatable_read never qualifies.
      const gate = tx.isolation === "read_committed" && !isMysqlRR(tx);
      if (gate) {
        const rLoc = idx.locs.get(locKey("read", r.id));
        const wLoc = idx.locs.get(locKey("write", w.id));
        const wChain = scopeChain(idx, w.scopeId);
        for (const l of idx.readsByEntity.get(r.entity) ?? []) {
          if (l.id === r.id || !l.lockMode || !LOCKING.has(l.lockMode)) continue;
          if (l.lockMode === "for_no_key_update" && keyMut) continue;
          if (!sameRow(idx, l, w)) continue;
          const lScope = idx.scopes.get(l.scopeId);
          if (!lScope || lScope.atomicity !== "tx") continue;
          const inChain = l.scopeId === w.scopeId || wChain.some((s) => s.id === l.scopeId && s.isSavepoint !== true);
          // L must be in W's own scope or an enclosing non-savepoint scope (never a savepoint W does not share).
          if (!inChain) continue;
          const lLoc = idx.locs.get(locKey("read", l.id));
          if (!lLoc || !rLoc || !wLoc) continue;
          if (stepDominates(idx, lLoc, rLoc) && stepReaches(idx, rLoc, wLoc)) {
            return { atomic: true, reason: `read ${r.id}: dominated by same-row lock ${l.id} (${l.lockMode})`, readId: r.id };
          }
        }
      }
    }
  }

  const why =
    rScope.atomicity === "batch"
      ? "batch reads are unavailable to later batch statements"
      : r.scopeId !== w.scopeId
        ? "read outside the write's scope"
        : `${wScope.atomicity}/${wScope.isolation}/${wScope.writeConflict} scope without same-row lock or abort`;
  return { atomic: false, reason: `read ${r.id} (${r.entity}) is stale: ${why}`, readId: r.id };
}

/** Per-source atomicity (§3.1). */
export function classifySource(idx: FactsIndex, s: GuardSource, w: WriteFact): SourceVerdict {
  switch (s.kind) {
    case "statement":
      return { atomic: true, reason: "in-statement predicate" };
    case "opaque":
      return { atomic: false, reason: `opaque source: ${s.reason}`, opaque: true };
    case "param": {
      if (s.originReadId === undefined) return { atomic: true, reason: `argument ${s.name} (time-invariant)` };
      const r = idx.reads.get(s.originReadId);
      if (!r) return { atomic: false, reason: `argument ${s.name} traced to unknown read ${s.originReadId}`, readId: s.originReadId };
      return classifyRead(idx, r, w);
    }
    case "read": {
      const r = idx.reads.get(s.readId);
      if (!r) return { atomic: false, reason: `unknown read ${s.readId}`, readId: s.readId };
      return classifyRead(idx, r, w);
    }
  }
}

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

const OWNER_FIELD_RE = /^(user|owner|author|account|org|organization|tenant|team|workspace|creator|member|customer|profile)(_?id)$/i;
const FENCE_FIELD_RE = /(^|\.)(version|etag|revision|rev|updatedAt|updated_at|lockedBy|locked_by|leaseUntil|lease_until|leaseId|lease_id|fencingToken)$/i;

export function isOwnerField(path: FieldPath, configured?: ReadonlySet<string>): boolean {
  if (configured?.has(path)) return true;
  const leaf = path.split(".").pop() ?? path;
  return OWNER_FIELD_RE.test(leaf);
}

function predicateIsAbsenceCheck(e: Expr): boolean {
  let found = false;
  walkExpr(e, (n) => {
    if (n.kind === "null" || n.kind === "absent") found = true;
  });
  return found;
}

export function guardRole(
  idx: FactsIndex,
  g: GuardFact,
  w: WriteFact,
  ownerFields: ReadonlyMap<string, ReadonlySet<string>>,
): GuardRole {
  const refs = fieldRefs(g.predicate, idx, w.entity);
  const existenceRead = g.sources.some((s) => s.kind === "read" && idx.reads.get(s.readId)?.existenceCheck === true);
  if (existenceRead) return "existence";
  for (const r of refs) {
    const schema = r.entity ? idx.entity(r.entity) : undefined;
    if (schema && schema.enumFields[r.path]) return "lifecycle";
  }
  for (const r of refs) if (isOwnerField(r.path, r.entity ? ownerFields.get(r.entity) : undefined)) return "ownership";
  for (const r of refs) if (FENCE_FIELD_RE.test(r.path)) return "fence";
  if (refs.length === 0 && predicateIsAbsenceCheck(g.predicate)) return "existence";
  return "predicate";
}

// ---------------------------------------------------------------------------
// Mutable-field census
// ---------------------------------------------------------------------------

export interface MutableFieldIndex {
  readonly byEntity: ReadonlyMap<string, ReadonlySet<FieldPath>>;
  /** Entities written by an unbounded opaque payload or `replace` (every field is mutable). */
  readonly allMutable: ReadonlySet<string>;
  isMutable(entity: string, path: FieldPath): boolean;
}

/**
 * Fields written by `patch` / `replace` / `upsert`-update, including `TypeBoundedOpaque.possibleKeys`.
 * `delete` and `insert` never make a field mutable.
 */
export function computeMutableFields(facts: FactsIR): MutableFieldIndex {
  const byEntity = new Map<string, Set<FieldPath>>();
  const allMutable = new Set<string>();
  for (const w of facts.writes) {
    if (w.op === "insert" || w.op === "delete") continue;
    if (w.op === "upsert" && w.onConflict?.mode !== "update") continue;
    const set = byEntity.get(w.entity) ?? new Set<FieldPath>();
    for (const f of updateFieldWrites(w)) set.add(f.path);
    const ok = opaqueKeys(w);
    for (const k of ok.keys) set.add(k);
    if (ok.unbounded || w.op === "replace") allMutable.add(w.entity);
    byEntity.set(w.entity, set);
  }
  return {
    byEntity,
    allMutable,
    isMutable(entity, path) {
      if (allMutable.has(entity)) {
        const schema = facts.entities[entity];
        return !(schema?.identity.includes(path) ?? false);
      }
      const set = byEntity.get(entity);
      if (!set) return false;
      for (const p of set) if (pathsOverlap(p, path)) return true;
      return false;
    },
  };
}

// ---------------------------------------------------------------------------
// Ownership facts
// ---------------------------------------------------------------------------

export interface OwnershipFact {
  readonly writeId: string;
  readonly entity: string;
  readonly checked: boolean;
  readonly via: "statement" | "post-read" | "none";
  /** Owner field compared against a client-supplied parameter (IDOR shape). */
  readonly clientCompared: boolean;
  readonly ownerFields: readonly FieldPath[];
}

function ownerComparisons(e: Expr, owners: (p: FieldPath) => boolean): Expr[] {
  const others: Expr[] = [];
  walkExpr(e, (n) => {
    if (n.kind !== "binary" || n.op !== "===") return;
    if (n.left.kind === "field" && owners(n.left.path)) others.push(n.right);
    else if (n.right.kind === "field" && owners(n.right.path)) others.push(n.left);
  });
  return others;
}

function computeOwnership(
  idx: FactsIndex,
  w: WriteFact,
  roles: readonly GuardRole[],
  ownerFields: ReadonlyMap<string, ReadonlySet<string>>,
): OwnershipFact {
  const configured = ownerFields.get(w.entity);
  const isOwner = (p: FieldPath) => isOwnerField(p, configured);
  const ep = entrypointForWrite(idx, w);
  const clientParams = new Set(ep?.clientParams ?? []);
  const isClient = (x: Expr) => x.kind === "param" && x.originReadId === undefined && clientParams.has(x.name);

  const stmtExprs = [
    ...w.identityPredicates,
    ...w.guards.filter((g) => g.form === "where").map((g) => g.predicate),
  ];
  const postExprs = w.guards.filter((g, i) => g.form !== "where" || roles[i] === "ownership").map((g) => g.predicate);
  // Reads of the same row whose statement predicates pin an owner field.
  for (const r of idx.readsByEntity.get(w.entity) ?? []) {
    if (!sameRow(idx, r, w)) continue;
    if (r.scopeId !== w.scopeId && !scopeChain(idx, w.scopeId).some((s) => s.id === r.scopeId)) continue;
    stmtExprs.push(...r.predicates);
  }
  const stmt = stmtExprs.flatMap((e) => ownerComparisons(e, isOwner));
  const post = postExprs.flatMap((e) => ownerComparisons(e, isOwner));
  const owners = [...new Set([...stmtExprs, ...postExprs].flatMap((e) => fieldRefs(e).map((r) => r.path).filter(isOwner)))];
  const cmp = [...stmt, ...post];
  const clientCompared = cmp.length > 0 && cmp.every(isClient);
  const checked = cmp.some((x) => !isClient(x));
  return {
    writeId: w.id,
    entity: w.entity,
    checked,
    via: stmt.some((x) => !isClient(x)) ? "statement" : post.some((x) => !isClient(x)) ? "post-read" : "none",
    clientCompared,
    ownerFields: owners,
  };
}

// ---------------------------------------------------------------------------
// Provenance cutoff
// ---------------------------------------------------------------------------

function argParamsUsed(w: WriteFact): string[] {
  const names = new Set<string>();
  const visit = (e: Expr) =>
    walkExpr(e, (n) => {
      if (n.kind === "param" && n.originReadId === undefined) names.add(n.name);
    });
  for (const f of allFieldWrites(w)) {
    if (f.value.kind !== "opaque") visit(f.value);
    if (f.when) visit(f.when);
  }
  return [...names].sort();
}

/** Returns a cap reason when an `internal` target's arg-derived write has unresolved callers. */
export function provenanceCap(idx: FactsIndex, w: WriteFact): string | undefined {
  const ep = entrypointForWrite(idx, w);
  if (!ep || ep.exposure !== "internal") return undefined;
  const used = argParamsUsed(w);
  if (used.length === 0) return undefined;
  const callers = idx.facts.invokes.filter(
    (i) => i.resolvedCallee === ep.symbol || i.resolvedCallee === ep.id || i.callee === ep.symbol,
  );
  if (callers.length === 0) return "provenance unresolved";
  for (const c of callers) {
    if (c.resolvedCallee === undefined) return "provenance unresolved";
    const named = c.argFlow.filter((a) => a.paramName !== undefined);
    if (named.length > 0 && !used.every((p) => named.some((a) => a.paramName === p))) return "provenance unresolved";
    if (c.argFlow.length === 0) return "provenance unresolved";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Top-level classification
// ---------------------------------------------------------------------------

export interface GuardInfo {
  readonly guardIndex: number;
  classification: GuardClass;
  readonly role: GuardRole;
  reason: string;
  /** Non-atomic `ReadId` sources (including `ParamRef` traced to a read). */
  readonly nonAtomicReads: readonly string[];
  readonly hasOpaqueSource: boolean;
  readonly fields: readonly FieldRef[];
  proof?: "atomic" | "interference-free";
  interferenceCounterexample?: string;
}

export interface WriteAnalysis {
  readonly write: WriteFact;
  readonly guards: GuardInfo[];
  hasAtomicExistenceBackstop: boolean;
  readonly provenanceCapped?: string;
  readonly ownership: OwnershipFact;
}

export interface ClassifierResult {
  readonly index: FactsIndex;
  readonly writes: ReadonlyMap<string, WriteAnalysis>;
  readonly mutable: MutableFieldIndex;
  readonly ownerFields: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface ClassifyOptions {
  /** Owner fields per entity (e.g. from Layer 2 `scoped({ by })`). */
  readonly ownerFields?: ReadonlyMap<string, ReadonlySet<string>>;
}

export function classifyGuard(idx: FactsIndex, g: GuardFact, w: WriteFact): Pick<GuardInfo, "classification" | "reason" | "nonAtomicReads" | "hasOpaqueSource"> {
  if (g.sources.length === 0) {
    return { classification: "unchecked", reason: "empty dependency cone", nonAtomicReads: [], hasOpaqueSource: false };
  }
  const verdicts = g.sources.map((s) => classifySource(idx, s, w));
  const nonAtomic = verdicts.filter((v) => !v.atomic);
  const hasOpaque = verdicts.some((v) => v.opaque === true) || exprHasOpaque(g.predicate);
  if (nonAtomic.length === 0) {
    return { classification: "atomic", reason: verdicts.map((v) => v.reason).join("; "), nonAtomicReads: [], hasOpaqueSource: hasOpaque };
  }
  return {
    classification: "stale",
    reason: nonAtomic.length ? nonAtomic.map((v) => v.reason).join("; ") : "opaque predicate",
    nonAtomicReads: [...new Set(nonAtomic.map((v) => v.readId).filter((x): x is string => x !== undefined))],
    hasOpaqueSource: hasOpaque,
  };
}

export function classifyFacts(facts: FactsIR, opts: ClassifyOptions = {}): ClassifierResult {
  const idx = buildFactsIndex(facts);
  const ownerFields = opts.ownerFields ?? new Map<string, ReadonlySet<string>>();
  const mutable = computeMutableFields(facts);
  const writes = new Map<string, WriteAnalysis>();
  for (const w of facts.writes) {
    const guards: GuardInfo[] = w.guards.map((g, guardIndex) => {
      const c = classifyGuard(idx, g, w);
      return {
        guardIndex,
        ...c,
        role: guardRole(idx, g, w, ownerFields),
        fields: fieldRefs(g.predicate, idx, w.entity),
        proof: c.classification === "atomic" ? "atomic" : undefined,
      };
    });
    const scope = idx.scopes.get(w.scopeId);
    const serializableTx = scope?.atomicity === "tx" && scope.isolation === "serializable";
    const hasAtomicExistenceBackstop =
      serializableTx && guards.some((g) => g.role === "existence" && g.classification === "atomic");
    writes.set(w.id, {
      write: w,
      guards,
      hasAtomicExistenceBackstop,
      provenanceCapped: provenanceCap(idx, w),
      ownership: computeOwnership(idx, w, guards.map((g) => g.role), ownerFields),
    });
  }
  return { index: idx, writes, mutable, ownerFields };
}

/** Atomic guards (only) of a write — used by Owicki-Gries (`atomicGuards(W')`). */
export function atomicGuards(result: ClassifierResult, writeId: string): GuardFact[] {
  const wa = result.writes.get(writeId);
  if (!wa) return [];
  return wa.guards.filter((g) => g.classification === "atomic").map((g) => wa.write.guards[g.guardIndex]);
}

/** Guards classified `atomic` or `stable` (Query A hypotheses). */
export function atomicOrStableGuards(result: ClassifierResult, writeId: string): GuardFact[] {
  const wa = result.writes.get(writeId);
  if (!wa) return [];
  return wa.guards
    .filter((g) => g.classification === "atomic" || g.classification === "stable")
    .map((g) => wa.write.guards[g.guardIndex]);
}

export function toDerivedWrites(result: ClassifierResult): DerivedWrite[] {
  return [...result.writes.values()].map((wa) => ({
    writeId: wa.write.id,
    guards: wa.guards.map(
      (g): DerivedGuard => ({
        guardIndex: g.guardIndex,
        classification: g.classification,
        role: g.role,
        reason: g.proof === "interference-free" ? `${g.reason}; stable (interference-free)` : g.reason,
        ...(g.interferenceCounterexample ? { interferenceCounterexample: g.interferenceCounterexample } : {}),
      }),
    ),
    hasAtomicExistenceBackstop: wa.hasAtomicExistenceBackstop,
    ...(wa.provenanceCapped ? { provenanceCapped: wa.provenanceCapped } : {}),
  }));
}
