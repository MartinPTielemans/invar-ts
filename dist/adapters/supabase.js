/**
 * Supabase (PostgREST) adapter: `.from(table).select/insert/update/upsert/delete` with filter
 * chains (shared predicate utility), `.rpc()` → OPAQUE, and `authModel: "rls"` for anon/SSR
 * clients vs `"app"` for `service_role` clients.
 *
 * ZERO runtime dependency on `@supabase/supabase-js`.
 */
import ts from "typescript";
import { calleeName, compactText, dottedName, objectProp, resolveConstInitializer, unwrapExpr } from "../extract/ast.js";
import { negate } from "../extract/values.js";
import { objectEqualities, triplePredicate } from "./sql-builder.js";
const FILTERS = { eq: "=", neq: "!=", gt: ">", gte: ">=", lt: "<", lte: "<=", in: "in", is: "is" };
/** Auth model of a Supabase client expression, from its construction site. */
export function supabaseAuthModel(root, ctx) {
    const seen = new Set();
    const classify = (e0, depth) => {
        if (depth > 5)
            return "unknown";
        const e = unwrapExpr(e0);
        if (seen.has(e))
            return "unknown";
        seen.add(e);
        const text = compactText(e, 400);
        if (ts.isCallExpression(e)) {
            const name = calleeName(e) ?? "";
            const argText = e.arguments.map((a) => compactText(a, 200)).join(",");
            if (/service[_-]?role|SERVICE_ROLE|serviceRole|SECRET_KEY|secretKey|SUPABASE_SECRET/i.test(argText))
                return "app";
            if (/^(createServerClient|createBrowserClient|createRouteHandlerClient|createServerComponentClient|createClientComponentClient|createMiddlewareClient|createServerActionClient)$/.test(name))
                return "rls";
            if (name === "createClient") {
                if (/anon|ANON|PUBLISHABLE|publishable/.test(argText))
                    return "rls";
                return "unknown";
            }
            if (/admin|service/i.test(name))
                return "app";
            // Factory helper: follow its return expression.
            return /client/i.test(name) && /server|browser|anon/i.test(name) ? "rls" : "unknown";
        }
        if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
            const name = dottedName(e) ?? "";
            if (/admin|service/i.test(name))
                return "app";
            const r = resolveConstInitializer(ctx.checker, e);
            if (r !== e)
                return classify(r, depth + 1);
            let decl;
            try {
                const sym = ctx.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e);
                decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
            }
            catch {
                decl = undefined;
            }
            if (decl && ts.isVariableDeclaration(decl) && decl.initializer)
                return classify(decl.initializer, depth + 1);
            if (decl && ts.isBindingElement(decl)) {
                let cur = decl;
                while (ts.isBindingElement(cur))
                    cur = cur.parent.parent;
                if (ts.isVariableDeclaration(cur) && cur.initializer)
                    return classify(cur.initializer, depth + 1);
            }
        }
        if (ts.isAwaitExpression(e))
            return classify(e.expression, depth + 1);
        return "unknown";
    };
    return classify(root, 0);
}
function supabaseFilters(chain, from, entity, ctx) {
    const out = [];
    for (const l of chain.links.slice(from)) {
        const args = l.args ?? [];
        if (l.name in FILTERS) {
            const col = ctx.constString(args[0]);
            if (col)
                out.push(triplePredicate(entity, col, FILTERS[l.name], args[1], ctx));
            else
                out.push({ kind: "opaque", reason: `dynamic .${l.name} column` });
        }
        else if (l.name === "match" && args[0]) {
            out.push(...objectEqualities(entity, args[0], ctx));
        }
        else if (l.name === "not" && args.length >= 3) {
            const col = ctx.constString(args[0]);
            const op = ctx.constString(args[1]);
            if (col && op)
                out.push(negate(triplePredicate(entity, col, FILTERS[op] ?? op, args[2], ctx)));
        }
        else if (l.name === "or" || l.name === "filter" || l.name === "textSearch" || l.name === "like" || l.name === "ilike" || l.name === "contains" || l.name === "overlaps") {
            out.push({ kind: "opaque", reason: `postgrest .${l.name}() filter`, exprText: compactText(l.node, 120) });
        }
    }
    return out;
}
export const supabaseAdapter = {
    name: "supabase",
    detect: (ctx) => [...ctx.importSpecifiers].some((s) => s.startsWith("@supabase/")),
    dialect: () => "supabase",
    recognize(chain, _call, ctx) {
        const links = chain.links;
        const fromIdx = links.findIndex((l) => l.name === "from" && l.args?.length === 1);
        const rpcIdx = links.findIndex((l) => l.name === "rpc" && !!l.args?.length);
        if (fromIdx < 0 && rpcIdx < 0)
            return undefined;
        // Exclude storage buckets (`supabase.storage.from("bucket")`) and Drizzle `select().from(t)`.
        if (links.slice(0, Math.max(fromIdx, rpcIdx)).some((l) => l.name === "storage" || l.name === "select" || l.name === "selectDistinct")) {
            if (links.some((l) => l.name === "storage")) {
                const op = links[links.length - 1]?.name ?? "";
                const effect = /^(download|list|createSignedUrl|getPublicUrl|exists|info)$/.test(op) ? "read" : /^(upload|update|remove|move|copy)$/.test(op) ? "write" : "unknown";
                return { kind: "external", externalKind: "storage", effect, label: `supabase.storage.${op}` };
            }
            return undefined;
        }
        const authModel = supabaseAuthModel(chain.root, ctx);
        if (rpcIdx >= 0 && (fromIdx < 0 || rpcIdx < fromIdx)) {
            const fn = ctx.constString(links[rpcIdx].args[0]) ?? "<dynamic>";
            return [
                { kind: "escape", reason: `supabase .rpc("${fn}") is OPAQUE (database function body not analyzed)`, entities: "all", store: "supabase" },
                { kind: "external", externalKind: "sdk", effect: "unknown", label: `supabase.rpc(${fn})` },
            ];
        }
        const table = ctx.constString(links[fromIdx].args[0]);
        if (!table)
            return undefined;
        const entity = ctx.registry.lookup(table)?.name ?? table;
        ctx.markStoreHandle(chain.root);
        const opLink = links.slice(fromIdx + 1).find((l) => ["select", "insert", "update", "upsert", "delete"].includes(l.name));
        if (!opLink)
            return undefined;
        const filters = supabaseFilters(chain, fromIdx + 1, entity, ctx);
        const names = links.map((l) => l.name);
        const opPos = names.indexOf(opLink.name, fromIdx + 1);
        const selectsAfter = names.slice(opPos + 1).includes("select");
        const countOpt = opLink.args?.[1] ? objectProp(ctx.checker, opLink.args[1], "count") : undefined;
        const yieldsAck = selectsAfter || !!countOpt;
        if (opLink.name === "select") {
            const cols = ctx.constString(opLink.args?.[0]);
            const fieldsRead = cols && cols !== "*" ? cols.split(",").map((c) => c.trim().split(/[:(]/)[0]).filter(Boolean) : undefined;
            const single = names.includes("single") || names.includes("maybeSingle");
            const head = opLink.args?.[1] ? objectProp(ctx.checker, opLink.args[1], "head") : undefined;
            return { kind: "read", entity, predicates: filters, many: !single, authModel, ...(fieldsRead ? { fieldsRead } : {}), ...(head || countOpt ? { existenceCheck: true } : {}) };
        }
        const payload = opLink.args?.[0];
        const first = payload ? resolveConstInitializer(ctx.checker, payload) : undefined;
        const fw = payload ? (first && ts.isArrayLiteralExpression(first) && first.elements[0] ? ctx.toFieldWrites(first.elements[0], { entity }) : ctx.toFieldWrites(payload, { entity })) : { fields: [], opaqueSpreads: [] };
        if (opLink.name === "update") {
            return { kind: "write", entity, op: "patch", fields: fw.fields, where: filters, onNoMatch: selectsAfter ? "returns_empty" : "void", yieldsAck, opaqueSpreads: fw.opaqueSpreads, authModel };
        }
        if (opLink.name === "delete") {
            return { kind: "write", entity, op: "delete", fields: [], where: filters, onNoMatch: selectsAfter ? "returns_empty" : "void", yieldsAck, authModel };
        }
        if (opLink.name === "upsert") {
            const opts = opLink.args?.[1];
            const onConflict = opts ? ctx.constString(objectProp(ctx.checker, opts, "onConflict")) : undefined;
            const ignore = opts ? objectProp(ctx.checker, opts, "ignoreDuplicates") : undefined;
            const target = onConflict ? onConflict.split(",").map((s) => s.trim()).filter(Boolean) : (ctx.registry.lookup(entity)?.identity ?? []);
            return {
                kind: "write",
                entity,
                op: "upsert",
                fields: [],
                createFields: fw.fields,
                onConflict: { target, mode: ignore && ignore.kind === ts.SyntaxKind.TrueKeyword ? "nothing" : "update", updateFields: fw.fields },
                where: [],
                onNoMatch: "void",
                yieldsAck,
                opaqueSpreads: fw.opaqueSpreads,
                authModel,
            };
        }
        return { kind: "write", entity, op: "insert", fields: fw.fields, where: [], onNoMatch: "void", yieldsAck, opaqueSpreads: fw.opaqueSpreads, authModel };
    },
};
//# sourceMappingURL=supabase.js.map