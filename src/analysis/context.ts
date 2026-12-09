/**
 * Indexed view over a `FactsIR` document. Pure IR only.
 */

import type {
  EntitySchemaFact,
  EntrypointFact,
  Expr,
  ExternalFact,
  FactsIR,
  FieldPath,
  FieldValue,
  FieldWrite,
  GuardFact,
  InvokeFact,
  ReadFact,
  ScopeFact,
  ScopeId,
  SourceSpan,
  WriteFact,
} from "../ir/facts.js";

export interface StepLoc {
  readonly scopeId: ScopeId;
  readonly blockId: string;
  /** Index of the step within its block; `-1` when the step was not found in `blocks`. */
  readonly index: number;
}

export interface FactsIndex {
  readonly facts: FactsIR;
  readonly scopes: ReadonlyMap<string, ScopeFact>;
  readonly reads: ReadonlyMap<string, ReadFact>;
  readonly writes: ReadonlyMap<string, WriteFact>;
  readonly invokes: ReadonlyMap<string, InvokeFact>;
  readonly externals: ReadonlyMap<string, ExternalFact>;
  readonly children: ReadonlyMap<string, readonly ScopeFact[]>;
  readonly writersByEntity: ReadonlyMap<string, readonly WriteFact[]>;
  readonly readsByEntity: ReadonlyMap<string, readonly ReadFact[]>;
  /** Step locations keyed by `kind:id` (e.g. `read:r1`). */
  readonly locs: ReadonlyMap<string, StepLoc>;
  entity(name: string): EntitySchemaFact | undefined;
}

export function locKey(kind: "read" | "write" | "invoke" | "external", id: string): string {
  return `${kind}:${id}`;
}

export function buildFactsIndex(facts: FactsIR): FactsIndex {
  const scopes = new Map(facts.scopes.map((s) => [s.id, s] as const));
  const reads = new Map(facts.reads.map((r) => [r.id, r] as const));
  const writes = new Map(facts.writes.map((w) => [w.id, w] as const));
  const invokes = new Map(facts.invokes.map((i) => [i.id, i] as const));
  const externals = new Map(facts.externals.map((x) => [x.id, x] as const));

  const children = new Map<string, ScopeFact[]>();
  for (const s of facts.scopes) {
    if (s.parentId === undefined) continue;
    const list = children.get(s.parentId) ?? [];
    list.push(s);
    children.set(s.parentId, list);
  }

  const writersByEntity = new Map<string, WriteFact[]>();
  for (const w of facts.writes) {
    const list = writersByEntity.get(w.entity) ?? [];
    list.push(w);
    writersByEntity.set(w.entity, list);
  }
  const readsByEntity = new Map<string, ReadFact[]>();
  for (const r of facts.reads) {
    const list = readsByEntity.get(r.entity) ?? [];
    list.push(r);
    readsByEntity.set(r.entity, list);
  }

  const locs = new Map<string, StepLoc>();
  for (const s of facts.scopes) {
    for (const b of s.blocks) {
      b.steps.forEach((step, index) => {
        if (step.kind === "read" || step.kind === "write" || step.kind === "invoke" || step.kind === "external") {
          locs.set(locKey(step.kind, step.id), { scopeId: s.id, blockId: b.id, index });
        }
      });
    }
  }
  // Fall back to the fact's own block when the CFG does not list the step.
  const fallback = (kind: "read" | "write" | "invoke" | "external", id: string, scopeId: string, blockId: string) => {
    const k = locKey(kind, id);
    if (!locs.has(k)) locs.set(k, { scopeId, blockId, index: -1 });
  };
  for (const r of facts.reads) fallback("read", r.id, r.scopeId, r.blockId);
  for (const w of facts.writes) fallback("write", w.id, w.scopeId, w.blockId);
  for (const i of facts.invokes) fallback("invoke", i.id, i.callerScopeId, i.blockId);
  for (const x of facts.externals) fallback("external", x.id, x.scopeId, x.blockId);

  return {
    facts,
    scopes,
    reads,
    writes,
    invokes,
    externals,
    children,
    writersByEntity,
    readsByEntity,
    locs,
    entity: (name) => facts.entities[name],
  };
}

// ---------------------------------------------------------------------------
// Expression helpers
// ---------------------------------------------------------------------------

export function isOpaqueValue(v: FieldValue): v is Extract<FieldValue, { kind: "opaque" }> {
  return v.kind === "opaque";
}

/** Visits every sub-expression (pre-order). */
export function walkExpr(e: Expr, visit: (e: Expr) => void): void {
  visit(e);
  switch (e.kind) {
    case "unary":
      walkExpr(e.arg, visit);
      break;
    case "binary":
      walkExpr(e.left, visit);
      walkExpr(e.right, visit);
      break;
    case "in":
      walkExpr(e.target, visit);
      break;
    default:
      break;
  }
}

export interface FieldRef {
  readonly path: FieldPath;
  readonly entity?: string;
  readonly readId?: string;
}

/** Collects field references, resolving entities through `readId` when possible. */
export function fieldRefs(e: Expr, idx?: FactsIndex, defaultEntity?: string): FieldRef[] {
  const out: FieldRef[] = [];
  walkExpr(e, (n) => {
    if (n.kind === "field") {
      const entity = n.entity ?? (n.readId && idx ? idx.reads.get(n.readId)?.entity : undefined) ?? defaultEntity;
      out.push({ path: n.path, entity, readId: n.readId });
    }
  });
  return out;
}

export function exprHasOpaque(e: Expr): boolean {
  let found = false;
  walkExpr(e, (n) => {
    if (n.kind === "opaque") found = true;
  });
  return found;
}

export function firstOpaqueText(e: Expr): string | undefined {
  let text: string | undefined;
  walkExpr(e, (n) => {
    if (n.kind === "opaque" && text === undefined) text = n.exprText ?? n.reason;
  });
  return text;
}

/** Fields written by a write fact for its "update" semantics (`fields` + upsert `updateFields`). */
export function updateFieldWrites(w: WriteFact): readonly FieldWrite[] {
  if (w.op === "upsert") return w.onConflict?.mode === "update" ? (w.onConflict.updateFields ?? []) : [];
  if (w.op === "delete" || w.op === "insert") return [];
  return w.fields;
}

/** Fields written when a row is created (`insert` fields or upsert `createFields`). */
export function createFieldWrites(w: WriteFact): readonly FieldWrite[] {
  if (w.op === "insert") return w.fields;
  if (w.op === "upsert") return w.createFields ?? w.fields;
  return [];
}

export function allFieldWrites(w: WriteFact): readonly FieldWrite[] {
  if (w.op === "upsert") return [...(w.createFields ?? w.fields), ...(w.onConflict?.updateFields ?? [])];
  return w.fields;
}

export function allGuards(w: WriteFact): readonly GuardFact[] {
  return w.guards;
}

/** Possible keys of an opaque payload: `"unbounded"` or the explicit list. */
export function opaqueKeys(w: WriteFact): { keys: Set<string>; unbounded: boolean; reasons: string[] } {
  const keys = new Set<string>();
  let unbounded = false;
  const reasons: string[] = [];
  const add = (pk: readonly string[] | "unbounded" | undefined, reason: string) => {
    reasons.push(reason);
    if (pk === undefined || pk === "unbounded") unbounded = true;
    else for (const k of pk) keys.add(k);
  };
  for (const o of w.opaqueSpreads ?? []) add(o.possibleKeys, o.exprText ?? o.reason);
  for (const f of allFieldWrites(w)) {
    if (f.value.kind === "opaque" && f.value.possibleKeys !== undefined && f.value.possibleKeys !== "unbounded") {
      // An opaque value on a known path with bounded sub-keys mutates `path.<key>`.
      for (const k of f.value.possibleKeys) keys.add(`${f.path}.${k}`);
    }
  }
  return { keys, unbounded, reasons };
}

export function isUnboundedOpaqueWriter(w: WriteFact): boolean {
  return opaqueKeys(w).unbounded;
}

/** `a` is the same path as `b`, or one is a dotted prefix of the other. */
export function pathsOverlap(a: FieldPath, b: FieldPath): boolean {
  return a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
}

export function writesPath(w: WriteFact, path: FieldPath): boolean {
  if (w.op === "delete") return false;
  if (w.op === "replace") return true;
  for (const f of allFieldWrites(w)) if (pathsOverlap(f.path, path)) return true;
  const ok = opaqueKeys(w);
  if (ok.unbounded) return true;
  for (const k of ok.keys) if (pathsOverlap(k, path)) return true;
  return false;
}

export function compareSpan(a: SourceSpan, b: SourceSpan): number {
  if (a.file !== b.file) return a.file < b.file ? -1 : 1;
  if (a.line !== b.line) return a.line - b.line;
  return a.col - b.col;
}

/** Canonical JSON for hashing (sorted keys, ids/spans stripped). */
export function canonicalJson(value: unknown, strip: ReadonlySet<string> = new Set(["readId", "originReadId", "span"])): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        if (strip.has(k)) continue;
        out[k] = norm((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

export function entrypointForScope(idx: FactsIndex, scopeId: string): EntrypointFact | undefined {
  let cur: string | undefined = scopeId;
  const seen = new Set<string>();
  while (cur !== undefined && !seen.has(cur)) {
    seen.add(cur);
    const ep = idx.facts.entrypoints.find((e) => e.scopeId === cur);
    if (ep) return ep;
    cur = idx.scopes.get(cur)?.parentId;
  }
  return undefined;
}

export function entrypointForWrite(idx: FactsIndex, w: WriteFact): EntrypointFact | undefined {
  return entrypointForScope(idx, w.scopeId) ?? idx.facts.entrypoints.find((e) => e.symbol === w.handler);
}
