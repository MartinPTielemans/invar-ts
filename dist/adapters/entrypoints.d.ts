/**
 * Entrypoint recognizers: TanStack Start (`createServerFn`), Next.js App Router route handlers +
 * Server Actions (`"use server"`), Hono/Express/Fastify routes, tRPC procedures, Convex functions,
 * and Cloudflare Workers module handlers.
 */
import ts from "typescript";
import type { EntrypointContext, EntrypointMatch, EntrypointRecognizer } from "./types.js";
export declare const tanstackStartRecognizer: EntrypointRecognizer;
export declare const nextjsRecognizer: EntrypointRecognizer;
export declare const httpRouterRecognizer: EntrypointRecognizer;
export declare const trpcRecognizer: EntrypointRecognizer;
/** Convex module path for a file: `convex/foo/bar.ts` → `foo/bar`. */
export declare function convexModuleOf(file: string): string | undefined;
export declare const convexRecognizer: EntrypointRecognizer;
export declare const workersRecognizer: EntrypointRecognizer;
export declare const DEFAULT_ENTRYPOINT_RECOGNIZERS: readonly EntrypointRecognizer[];
/** First matching recognizer for a function. */
export declare function recognizeEntrypoint(fn: ts.FunctionLikeDeclaration, ctx: EntrypointContext, recognizers?: readonly EntrypointRecognizer[]): (EntrypointMatch & {
    recognizer: string;
}) | undefined;
//# sourceMappingURL=entrypoints.d.ts.map