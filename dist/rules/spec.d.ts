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
import type { FieldPath } from "../ir/facts.js";
import type { AuditRuleSpec, EntityRulesSpec, FrozenRuleSpec, LifecycleRuleSpec, RowPredicateSpec, RulesSpec, ScopedRuleSpec, UniqueRuleSpec } from "../ir/rules.js";
type Prev = [never, 0, 1, 2, 3];
type Primitive = string | number | boolean | bigint | symbol | null | undefined | Date;
/** Dotted field paths of `Row` (depth-limited). Falls back to `string` for untyped rows. */
export type FieldPathOf<Row, D extends number = 3> = string extends keyof Row ? string : [D] extends [never] ? never : {
    [K in keyof Row & string]: NonNullable<Row[K]> extends Primitive | readonly unknown[] ? K : K | `${K}.${FieldPathOf<NonNullable<Row[K]>, Prev[D]>}`;
}[keyof Row & string];
/** Value type at a dotted path. */
export type ValueAt<Row, P extends string> = P extends `${infer H}.${infer T}` ? H extends keyof Row ? ValueAt<NonNullable<Row[H]>, T> : unknown : P extends keyof Row ? Row[P] : unknown;
/** String-literal states for a lifecycle field (or `string` when not a literal union). */
export type StateOf<Row, P extends string> = Extract<NonNullable<ValueAt<Row, P>>, string> extends never ? string : Extract<NonNullable<ValueAt<Row, P>>, string>;
export type RowFn<Row> = (row: Row) => boolean;
declare const ROW: unique symbol;
export type EntityRule<Row = any> = {
    readonly kind: "lifecycle";
    readonly spec: LifecycleRuleSpec;
    readonly [ROW]?: Row;
} | {
    readonly kind: "row";
    readonly specs: readonly RowPredicateSpec[];
    readonly fns: Readonly<Record<string, RowFn<Row>>>;
} | {
    readonly kind: "frozen";
    readonly spec: FrozenRuleSpec;
    readonly when?: RowFn<Row>;
} | {
    readonly kind: "unique";
    readonly spec: UniqueRuleSpec;
    readonly where?: RowFn<Row>;
} | {
    readonly kind: "scoped";
    readonly spec: ScopedRuleSpec;
} | {
    readonly kind: "audit";
    readonly spec: AuditRuleSpec;
    readonly fn?: AuditFn<Row>;
};
export type AuditFn<Row> = (after: Row | null, before: Row | null) => boolean | string | void;
export interface EntityRuntime<Row = any> {
    readonly rows: Readonly<Record<string, RowFn<Row>>>;
    readonly frozenWhen: Readonly<Record<string, RowFn<Row>>>;
    readonly uniqueWhere: Readonly<Record<string, RowFn<Row>>>;
    readonly audits: Readonly<Record<string, AuditFn<Row>>>;
}
/** Runtime predicate functions for an entity rules object (for `audit()` / runtime hooks). */
export declare function getEntityRuntime<Row = any>(spec: EntityRulesSpec): EntityRuntime<Row> | undefined;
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
export declare function lifecycle<Row = any, P extends FieldPathOf<Row> & string = FieldPathOf<Row> & string, S extends StateOf<Row, P> = StateOf<Row, P>>(opts: LifecycleOptions<Row, P, S>): EntityRule<Row>;
/** Row invariants: `row({ nonNegative: (r) => r.total >= 0 })`. */
export declare function row<Row = any>(preds: Readonly<Record<string, RowFn<Row>>>): EntityRule<Row>;
export declare function frozen<Row = any>(fields: readonly (FieldPathOf<Row> & string)[], opts?: {
    readonly when?: RowFn<Row>;
    readonly name?: string;
}): EntityRule<Row>;
export declare function unique<Row = any>(fields: readonly (FieldPathOf<Row> & string)[], opts?: {
    readonly where?: RowFn<Row>;
    readonly name?: string;
}): EntityRule<Row>;
export declare function scoped<Row = any>(opts: {
    readonly by: FieldPathOf<Row> & string;
    readonly via?: readonly FieldPath[];
}): EntityRule<Row>;
/** Runtime-only invariant checked by `wrapStoreWithInvariantChecks` / runtime hooks. */
export declare function audit<Row = any>(name: string, fn?: AuditFn<Row>, opts?: {
    readonly description?: string;
    readonly runtimeWired?: boolean;
}): EntityRule<Row>;
/** A table/model reference: a name, a Drizzle table, a Prisma model delegate, or `{ name }`. */
export type EntityRef = string | object;
export declare function entityName(ref: EntityRef): string;
export declare function entity<Row = any>(ref: EntityRef, ...rules: readonly EntityRule<Row>[]): EntityRulesSpec;
export interface DefineRulesOptions {
    readonly name?: string;
    readonly sourceFile?: string;
    readonly entities: readonly EntityRulesSpec[];
}
/** `defineRules(entity(...), entity(...))` or `defineRules({ name, entities: [...] })`. */
export declare function defineRules(...args: readonly EntityRulesSpec[] | readonly [DefineRulesOptions]): RulesSpec;
/** Owner fields per entity from `scoped({ by, via })`. */
export declare function ownerFieldsFromRules(rules: RulesSpec | undefined): Map<string, Set<string>>;
export {};
//# sourceMappingURL=spec.d.ts.map