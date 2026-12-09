/**
 * Supabase (PostgREST) adapter: `.from(table).select/insert/update/upsert/delete` with filter
 * chains (shared predicate utility), `.rpc()` → OPAQUE, and `authModel: "rls"` for anon/SSR
 * clients vs `"app"` for `service_role` clients.
 *
 * ZERO runtime dependency on `@supabase/supabase-js`.
 */
import ts from "typescript";
import type { AuthModel } from "../ir/facts.js";
import type { DataAdapter, OpContext } from "./types.js";
/** Auth model of a Supabase client expression, from its construction site. */
export declare function supabaseAuthModel(root: ts.Expression, ctx: OpContext): AuthModel;
export declare const supabaseAdapter: DataAdapter;
//# sourceMappingURL=supabase.d.ts.map