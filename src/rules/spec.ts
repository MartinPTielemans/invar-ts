/**
 * Layer 2 rules DSL (`invar.rules.ts`). Pure runtime — zero `typescript` / ORM imports, zero handler imports.
 *
 * ```ts
 * export default defineRules(
 *   entity<Invoice>("invoices",
 *     lifecycle({ field: "status", initial: ["draft"], moves: { draft: ["sent"], sent: ["paid", "void"] } }),
 *     row({ nonNegative: (r) => r.total >= 0 }),
 *     frozen(["total"], { when: (r) => r.status !== "draft" }),
 *     unique(["number"]),
 *     scoped({ by: "orgId" }),
 *   ),
 * );
 * ```
 *
 * The produced `RulesSpec` is JSON-serializable; runtime predicate functions are kept off-object and
 * reachable through `getEntityRuntime()` for `audit()` / runtime hooks.
 */

import type { Expr, FieldPath } from "../ir/facts.js";
import type {
  AuditRuleSpec,
  EntityRulesSpec,
  FrozenRuleSpec,
  LifecycleRuleSpec,
  RowPredicateSpec,
  RulesSpec,
  ScopedRuleSpec,
  UniqueRuleSpec,
} from "../ir/rules.js";
import { parsePredicateSource } from "./predicate.js";

// ---------------------------------------------------------------------------
// Type-level helpers
// ---------------------------------------------------------------------------

type Prev = [never, 0, 1, 2, 3];
type Primitive = string | number | boolean | bigint | symbol | null | undefined | Date;

/** Dotted field paths of `Row` (depth-limited). Falls back to `string` for untyped rows. */
export type FieldPathOf<Row, D extends number = 3> = string extends keyof Row
  ? string
  : [D] extends [never]
    ? never
    : {
        [K in keyof Row & string]: NonNullable<Row[K]> extends Primitive | readonly unknown[]
          ? K
          : K | `${K}.${FieldPathOf<NonNullable<Row[K]>, Prev[D]>}`;
      }[keyof Row & string];

/** Value type at a dotted path. */
export type ValueAt<Row, P extends string> = P extends `${infer H}.${infer T}`
  ? H extends keyof Row
    ? ValueAt<NonNullable<Row[H]>, T>
    : unknown
  : P extends keyof Row
    ? Row[P]
    : unknown;

/** String-literal states for a lifecycle field (or `string` when not a literal union). */
export type StateOf<Row, P extends string> = Extract<NonNullable<ValueAt<Row, P>>, string> extends never
  ? string
  : Extract<NonNullable<ValueAt<Row, P>>, string>;

export type RowFn<Row> = (row: Row) => boolean;

// ---------------------------------------------------------------------------
// Rule items
// ---------------------------------------------------------------------------

declare const ROW: unique symbol;

export type EntityRule<Row = any> =
  | { readonly kind: "lifecycle"; readonly spec: LifecycleRuleSpec; readonly [ROW]?: Row }
  | { readonly kind: "row"; readonly specs: readonly RowPredicateSpec[]; readonly fns: Readonly<Record<string, RowFn<Row>>> }
  | { readonly kind: "frozen"; readonly spec: FrozenRuleSpec; readonly when?: RowFn<Row> }
  | { readonly kind: "unique"; readonly spec: UniqueRuleSpec; readonly where?: RowFn<Row> }
  | { readonly kind: "scoped"; readonly spec: ScopedRuleSpec }
  | { readonly kind: "audit"; readonly spec: AuditRuleSpec; readonly fn?: AuditFn<Row> };

export type AuditFn<Row> = (after: Row | null, before: Row | null) => boolean | string | void;

export interface EntityRuntime<Row = any> {
  readonly rows: Readonly<Record<string, RowFn<Row>>>;
  readonly frozenWhen: Readonly<Record<string, RowFn<Row>>>;
  readonly uniqueWhere: Readonly<Record<string, RowFn<Row>>>;
  readonly audits: Readonly<Record<string, AuditFn<Row>>>;
}

const RUNTIME = new WeakMap<object, EntityRuntime>();

/** Runtime predicate functions for an entity rules object (for `audit()` / runtime hooks). */
export function getEntityRuntime<Row = any>(spec: EntityRulesSpec): EntityRuntime<Row> | undefined {
  return RUNTIME.get(spec) as EntityRuntime<Row> | undefined;
}

function fnExpr(fn: ((row: never) => boolean) | undefined): { expr?: Expr; text?: string } {
  if (!fn) return {};
  const text = Function.prototype.toString.call(fn);
  return { expr: parsePredicateSource(text), text };
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

export interface LifecycleOptions<Row, P extends string, S extends string> {
  readonly field: P;
  readonly states?: readonly S[];
  readonly initial: readonly S[];
  readonly moves: Partial<Readonly<Record<S, readonly S[]>>>;
  /** Pre-existing edges tolerated for current writers (reported, never silently trusted). */
  readonly legacy?: Partial<Readonly<Record<S, readonly S[]>>>;
  readonly terminal?: readonly S[];
  /** Require every transition to be guarded atomically (no interference-freedom upgrade). */
  readonly assertAtomic?: boolean;
  /** Handler allowlist (`"handlerName"` or `"file#symbol"`). */
  readonly allowedWriters?: readonly string[];
}

function cleanRecord<S extends string>(r: Partial<Readonly<Record<S, readonly S[]>>> | undefined): Record<string, string[]> | undefined {
  if (!r) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(r)) if (Array.isArray(v)) out[k] = [...(v as string[])];
  return out;
}

export function lifecycle<Row = any, P extends FieldPathOf<Row> & string = FieldPathOf<Row> & string, S extends StateOf<Row, P> = StateOf<Row, P>>(
  opts: LifecycleOptions<Row, P, S>,
): EntityRule<Row> {
  const spec: LifecycleRuleSpec = {
    kind: "lifecycle",
    field: opts.field,
    ...(opts.states ? { states: [...opts.states] } : {}),
    initial: [...opts.initial],
    moves: cleanRecord(opts.moves) ?? {},
    ...(opts.legacy ? { legacy: cleanRecord(opts.legacy) } : {}),
    ...(opts.terminal ? { terminal: [...opts.terminal] } : {}),
    ...(opts.assertAtomic !== undefined ? { assertAtomic: opts.assertAtomic } : {}),
    ...(opts.allowedWriters ? { allowedWriters: [...opts.allowedWriters] } : {}),
  };
  return { kind: "lifecycle", spec };
}

/** Row invariants: `row({ nonNegative: (r) => r.total >= 0 })`. */
export function row<Row = any>(preds: Readonly<Record<string, RowFn<Row>>>): EntityRule<Row> {
  const specs: RowPredicateSpec[] = Object.entries(preds).map(([name, fn]) => {
    const { expr, text } = fnExpr(fn as (row: never) => boolean);
    return { name, ...(expr ? { expr } : {}), ...(text ? { sourceText: text } : {}) };
  });
  return { kind: "row", specs, fns: preds };
}

export function frozen<Row = any>(
  fields: readonly (FieldPathOf<Row> & string)[],
  opts: { readonly when?: RowFn<Row>; readonly name?: string } = {},
): EntityRule<Row> {
  const { expr, text } = fnExpr(opts.when as ((row: never) => boolean) | undefined);
  const spec: FrozenRuleSpec = {
    kind: "frozen",
    name: opts.name ?? `frozen(${fields.join(",")})`,
    fields: [...fields],
    ...(expr ? { when: expr } : {}),
    ...(text ? { whenSourceText: text } : {}),
  };
  return { kind: "frozen", spec, when: opts.when };
}

export function unique<Row = any>(
  fields: readonly (FieldPathOf<Row> & string)[],
  opts: { readonly where?: RowFn<Row>; readonly name?: string } = {},
): EntityRule<Row> {
  const { expr, text } = fnExpr(opts.where as ((row: never) => boolean) | undefined);
  const spec: UniqueRuleSpec = {
    kind: "unique",
    name: opts.name ?? `unique(${fields.join(",")})`,
    fields: [...fields],
    ...(expr ? { where: expr } : {}),
    ...(text ? { whereSourceText: text } : {}),
  };
  return { kind: "unique", spec, where: opts.where };
}

export function scoped<Row = any>(opts: { readonly by: FieldPathOf<Row> & string; readonly via?: readonly FieldPath[] }): EntityRule<Row> {
  return { kind: "scoped", spec: { kind: "scoped", by: opts.by, ...(opts.via ? { via: [...opts.via] } : {}) } };
}

/** Runtime-only invariant checked by `wrapStoreWithInvariantChecks` / runtime hooks. */
export function audit<Row = any>(name: string, fn?: AuditFn<Row>, opts: { readonly description?: string; readonly runtimeWired?: boolean } = {}): EntityRule<Row> {
  return {
    kind: "audit",
    spec: {
      kind: "audit",
      name,
      ...(opts.description ? { description: opts.description } : {}),
      ...(opts.runtimeWired !== undefined ? { runtimeWired: opts.runtimeWired } : {}),
    },
    fn,
  };
}

// ---------------------------------------------------------------------------
// Entity binding
// ---------------------------------------------------------------------------

/** A table/model reference: a name, a Drizzle table, a Prisma model delegate, or `{ name }`. */
export type EntityRef = string | object;

const DRIZZLE_NAME = Symbol.for("drizzle:Name");

export function entityName(ref: EntityRef): string {
  if (typeof ref === "string") return ref;
  const r = ref as Record<string | symbol, unknown>;
  const candidates = [r[DRIZZLE_NAME], r.tableName, r.modelName, (r._ as Record<string, unknown> | undefined)?.name, r.name, r.$name];
  for (const c of candidates) if (typeof c === "string" && c.length > 0) return c;
  throw new Error("entity(): could not determine entity name; pass a string name");
}

export function entity<Row = any>(ref: EntityRef, ...rules: readonly EntityRule<Row>[]): EntityRulesSpec {
  const name = entityName(ref);
  const lifecycles: LifecycleRuleSpec[] = [];
  const rows: RowPredicateSpec[] = [];
  const frozenRules: FrozenRuleSpec[] = [];
  const uniques: UniqueRuleSpec[] = [];
  const audits: AuditRuleSpec[] = [];
  let scopedRule: ScopedRuleSpec | undefined;
  const rt = { rows: {} as Record<string, RowFn<Row>>, frozenWhen: {} as Record<string, RowFn<Row>>, uniqueWhere: {} as Record<string, RowFn<Row>>, audits: {} as Record<string, AuditFn<Row>> };
  for (const r of rules) {
    switch (r.kind) {
      case "lifecycle":
        lifecycles.push(r.spec);
        break;
      case "row":
        rows.push(...r.specs);
        Object.assign(rt.rows, r.fns);
        break;
      case "frozen":
        frozenRules.push(r.spec);
        if (r.when) rt.frozenWhen[r.spec.name] = r.when;
        break;
      case "unique":
        uniques.push(r.spec);
        if (r.where) rt.uniqueWhere[r.spec.name] = r.where;
        break;
      case "scoped":
        scopedRule = r.spec;
        break;
      case "audit":
        audits.push(r.spec);
        if (r.fn) rt.audits[r.spec.name] = r.fn;
        break;
    }
  }
  const spec: EntityRulesSpec = {
    entity: name,
    lifecycles,
    rows,
    frozen: frozenRules,
    unique: uniques,
    ...(scopedRule ? { scoped: scopedRule } : {}),
    audits,
  };
  RUNTIME.set(spec, rt);
  return spec;
}

export interface DefineRulesOptions {
  readonly name?: string;
  readonly sourceFile?: string;
  readonly entities: readonly EntityRulesSpec[];
}

function mergeEntity(a: EntityRulesSpec, b: EntityRulesSpec): EntityRulesSpec {
  const merged: EntityRulesSpec = {
    entity: a.entity,
    lifecycles: [...a.lifecycles, ...b.lifecycles],
    rows: [...a.rows, ...b.rows],
    frozen: [...a.frozen, ...b.frozen],
    unique: [...a.unique, ...b.unique],
    ...(b.scoped ?? a.scoped ? { scoped: b.scoped ?? a.scoped } : {}),
    audits: [...a.audits, ...b.audits],
  };
  const ra = RUNTIME.get(a);
  const rb = RUNTIME.get(b);
  if (ra || rb) {
    RUNTIME.set(merged, {
      rows: { ...ra?.rows, ...rb?.rows },
      frozenWhen: { ...ra?.frozenWhen, ...rb?.frozenWhen },
      uniqueWhere: { ...ra?.uniqueWhere, ...rb?.uniqueWhere },
      audits: { ...ra?.audits, ...rb?.audits },
    });
  }
  return merged;
}

/** `defineRules(entity(...), entity(...))` or `defineRules({ name, entities: [...] })`. */
export function defineRules(...args: readonly EntityRulesSpec[] | readonly [DefineRulesOptions]): RulesSpec {
  const opts: DefineRulesOptions =
    args.length === 1 && "entities" in args[0] && Array.isArray((args[0] as DefineRulesOptions).entities) && !("lifecycles" in args[0])
      ? (args[0] as DefineRulesOptions)
      : { entities: args as readonly EntityRulesSpec[] };
  const entities: Record<string, EntityRulesSpec> = {};
  for (const e of opts.entities) entities[e.entity] = entities[e.entity] ? mergeEntity(entities[e.entity], e) : e;
  return { name: opts.name ?? "invar.rules", ...(opts.sourceFile ? { sourceFile: opts.sourceFile } : {}), entities };
}

/** Owner fields per entity from `scoped({ by, via })`. */
export function ownerFieldsFromRules(rules: RulesSpec | undefined): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const [name, e] of Object.entries(rules?.entities ?? {})) {
    if (!e.scoped) continue;
    out.set(name, new Set([e.scoped.by, ...(e.scoped.via ?? [])]));
  }
  return out;
}
