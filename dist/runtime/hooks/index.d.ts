/**
 * Structurally-typed per-stack runtime hooks (`src/runtime/hooks/index.ts`).
 *
 * ZERO `typescript` or ORM package imports — safe to import in edge / Cloudflare Worker bundles.
 */
import { type RuntimeRulesMap } from "../guard.js";
/** Structurally-typed Drizzle client hook (works with D1, Postgres, SQLite, MySQL). */
export declare function wrapDrizzleWithInvariantChecks<Db extends object>(db: Db, opts: {
    rules: RuntimeRulesMap;
    readEntity: (entity: string, hint?: {
        ids?: readonly unknown[];
        context?: string;
    }) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
}): Db;
/**
 * Structurally-typed Prisma `$extends` query extension hook.
 * Usage: `const checkedPrisma = prisma.$extends(createPrismaInvariantExtension({ rules, readEntity }))`.
 */
export declare function createPrismaInvariantExtension(opts: {
    rules: RuntimeRulesMap;
    readEntity: (entity: string, hint?: {
        ids?: readonly unknown[];
        context?: string;
    }) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
}): {
    name: string;
    query: {
        $allModels: {
            $allOperations(ctx: {
                model: string;
                operation: string;
                args: unknown;
                query: (args: unknown) => Promise<unknown>;
            }): Promise<unknown>;
        };
    };
};
/** Minimal structural shape of Convex's `DatabaseWriter` (zero `convex` import). */
export interface ConvexDbWriterLike {
    get(id: unknown): Promise<Record<string, unknown> | null>;
    insert(table: string, value: Record<string, unknown>): Promise<unknown>;
    patch(id: unknown, value: Record<string, unknown>): Promise<void>;
    replace(id: unknown, value: Record<string, unknown>): Promise<void>;
    delete(id: unknown): Promise<void>;
}
/**
 * Structurally-typed Convex `ctx.db` wrapper for `customMutation` / `convex-test`.
 * Checks ONLY the targeted written document via `db.get(id)` — never calls `.collect()`.
 */
export declare function wrapConvexDbWithInvariantChecks<Db extends ConvexDbWriterLike>(db: Db, opts: {
    rules: RuntimeRulesMap;
    /** Optional table resolver for `patch(id, ...)` / `replace(id, ...)` when multiple entities share a rulebook. */
    resolveEntity?: (id: unknown, doc: Record<string, unknown>) => string | undefined;
}): Db;
//# sourceMappingURL=index.d.ts.map