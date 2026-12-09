/**
 * Structurally-typed per-stack runtime hooks (`src/runtime/hooks/index.ts`).
 *
 * ZERO `typescript` or ORM package imports — safe to import in edge / Cloudflare Worker bundles.
 */
import { createStoreInvariantGuard, wrapStoreWithInvariantChecks, } from "../guard.js";
/** Structurally-typed Drizzle client hook (works with D1, Postgres, SQLite, MySQL). */
export function wrapDrizzleWithInvariantChecks(db, opts) {
    return wrapStoreWithInvariantChecks(db, opts);
}
/**
 * Structurally-typed Prisma `$extends` query extension hook.
 * Usage: `const checkedPrisma = prisma.$extends(createPrismaInvariantExtension({ rules, readEntity }))`.
 */
export function createPrismaInvariantExtension(opts) {
    const guard = createStoreInvariantGuard(opts);
    const mutatingOps = new Set(["create", "createMany", "update", "updateMany", "upsert", "delete", "deleteMany"]);
    return {
        name: "invar-ts-runtime-invariants",
        query: {
            $allModels: {
                async $allOperations({ model, operation, args, query }) {
                    const result = await query(args);
                    if (mutatingOps.has(operation)) {
                        const entity = model in opts.rules ? model : model.charAt(0).toLowerCase() + model.slice(1);
                        if (entity in opts.rules) {
                            const id = result && typeof result === "object" && "id" in result ? result.id : undefined;
                            await guard.checkEntity(entity, {
                                ids: id !== undefined ? [id] : undefined,
                                context: `prisma.${model}.${operation}`,
                            });
                        }
                    }
                    return result;
                },
            },
        },
    };
}
/**
 * Structurally-typed Convex `ctx.db` wrapper for `customMutation` / `convex-test`.
 * Checks ONLY the targeted written document via `db.get(id)` — never calls `.collect()`.
 */
export function wrapConvexDbWithInvariantChecks(db, opts) {
    const guard = createStoreInvariantGuard({
        rules: opts.rules,
        readEntity: async (_entity, hint) => {
            if (!hint?.ids?.length)
                return [];
            const docs = [];
            for (const id of hint.ids) {
                const doc = await db.get(id);
                if (doc)
                    docs.push(doc);
            }
            return docs;
        },
        store: db,
    });
    const knownIds = new Map();
    return new Proxy(db, {
        get(target, prop) {
            const fn = Reflect.get(target, prop);
            if (typeof fn !== "function")
                return fn;
            if (prop === "insert") {
                return async (table, value) => {
                    const id = await target.insert(table, value);
                    knownIds.set(id, table);
                    if (table in opts.rules) {
                        await guard.checkEntity(table, { ids: [id], context: `convex.insert(${table})` });
                    }
                    return id;
                };
            }
            if (prop === "patch" || prop === "replace") {
                return async (id, value) => {
                    await (prop === "patch" ? target.patch(id, value) : target.replace(id, value));
                    const doc = await target.get(id);
                    if (!doc)
                        return;
                    const entity = knownIds.get(id) ?? opts.resolveEntity?.(id, doc);
                    if (entity && entity in opts.rules) {
                        guard.checkRecord(entity, doc, `convex.${String(prop)}(${entity})`);
                        await guard.runAudits(entity, `convex.${String(prop)}(${entity})`);
                    }
                };
            }
            return fn.bind(target);
        },
    });
}
//# sourceMappingURL=index.js.map