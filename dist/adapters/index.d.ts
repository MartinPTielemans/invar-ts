/**
 * Adapter registry & auto-detection.
 *
 * Honest no-adapter posture: there is no generic "TypeScript fallback" store adapter. When no
 * store adapter matches, extraction reports `0 writes discovered (no store adapter matched)`.
 */
import type { InvarConfig } from "../ir/rules.js";
import { type DataAdapter, type DetectContext, type DialectName, type EntrypointRecognizer } from "./types.js";
export * from "./types.js";
export { convexAdapter, convexIdEntity } from "./convex.js";
export { prismaAdapter, parsePrismaSchema, loadPrismaSchema, prismaWhere } from "./prisma.js";
export { rawSqlAdapter, parseSql, sqlToOps, recognizeSqlArg } from "./raw-sql.js";
export { drizzleAdapter, kyselyAdapter, knexAdapter, parsePredicate, triplePredicate, objectEqualities, schemaPredicate } from "./sql-builder.js";
export { supabaseAdapter, supabaseAuthModel } from "./supabase.js";
export { DEFAULT_ENTRYPOINT_RECOGNIZERS, convexRecognizer, convexModuleOf, httpRouterRecognizer, nextjsRecognizer, recognizeEntrypoint, tanstackStartRecognizer, trpcRecognizer, workersRecognizer, } from "./entrypoints.js";
/**
 * Built-in External recognizer (always on, runs after store adapters): `fetch`, Stripe, email
 * providers, object storage (R2/S3/KV), queues. Calls into analyzed local helpers are left to
 * helper summaries (their bodies are analyzed instead).
 */
export declare const externalsAdapter: DataAdapter;
/** Store adapters in recognition priority order (built-in externals always last). */
export declare const DEFAULT_ADAPTERS: readonly DataAdapter[];
export interface AdapterSelection {
    /** Active store adapters + custom matchers + built-in externals (recognition order). */
    readonly adapters: readonly DataAdapter[];
    /** Names of detected store adapters (excluding raw-sql/externals). */
    readonly detected: readonly string[];
    readonly dialect: DialectName;
    readonly entrypointRecognizers: readonly EntrypointRecognizer[];
}
/** Auto-detects store adapters and the dialect; config overrides win. */
export declare function selectAdapters(ctx: DetectContext, config?: InvarConfig, adapters?: readonly DataAdapter[]): AdapterSelection;
//# sourceMappingURL=index.d.ts.map