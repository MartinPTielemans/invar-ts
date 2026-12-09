/**
 * Shared SQL query-builder kit: predicate parser (`eq`, `ne`, `and`, `or`, `inArray`, `isNull`,
 * `isNotNull`, `gt`/`gte`/`lt`/`lte`, `sql\`...\``) + Drizzle, Kysely, and Knex adapters.
 *
 * ZERO runtime ORM imports: recognition is purely syntactic + TypeChecker symbol resolution.
 */
import ts from "typescript";
import type { Expr } from "../ir/facts.js";
import { type DataAdapter, type OpContext } from "./types.js";
/** Column resolver override for callback params (`(t, { eq }) => eq(t.id, x)`). */
export type ColumnScope = Map<string, string>;
/**
 * Parses a Drizzle-style predicate expression to conjuncts. Handles `and`/`or`/`not`, comparison
 * helpers, `inArray`/`notInArray`, `isNull`/`isNotNull`, const-bound predicates, ternary
 * predicates (common conjuncts hoisted), and `sql\`...\`` fragments (raw-SQL subset).
 */
export declare function parsePredicate(node: ts.Expression | undefined, ctx: OpContext, scope?: ColumnScope, depth?: number): Expr[];
/** Field/op/value triple (Kysely `where("a", "=", x)`, Knex `where("a", x)`, Supabase `.eq("a", x)`). */
export declare function triplePredicate(entity: string, colText: string, op: string, value: ts.Expression | undefined, ctx: OpContext): Expr;
/** `{ a: 1, b: x }` → `a === 1 && b === x` conjuncts. */
export declare function objectEqualities(entity: string, node: ts.Expression, ctx: OpContext): Expr[];
export declare const drizzleAdapter: DataAdapter;
export declare const kyselyAdapter: DataAdapter;
export declare const knexAdapter: DataAdapter;
/** Schema-level expression parser (partial index `where`) without a function environment. */
export declare function schemaPredicate(node: ts.Expression, entity: string, checker: ts.TypeChecker, registry: OpContext["registry"]): Expr;
//# sourceMappingURL=sql-builder.d.ts.map