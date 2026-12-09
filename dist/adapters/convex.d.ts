/**
 * Convex adapter: `defineSchema`/`defineTable`/validators, `MutationCtx`/`QueryCtx`/`ActionCtx`
 * receiver detection, `Id<"table">` entity resolution, `ctx.db.get/query/insert/patch/replace/delete`,
 * `ctx.runQuery`/`runMutation`/`runAction`, `ctx.scheduler.runAfter/runAt`, and `ctx.storage`.
 *
 * ZERO runtime dependency on `convex`.
 */
import ts from "typescript";
import type { DataAdapter, OpContext } from "./types.js";
/** Entity of a Convex document id expression (`Id<"applications">`, `v.id(...)` args, name heuristics). */
export declare function convexIdEntity(id: ts.Expression, ctx: OpContext): string | undefined;
export declare const convexAdapter: DataAdapter;
//# sourceMappingURL=convex.d.ts.map