/**
 * Adapter contracts for `invar-ts` v0.9.0.
 *
 * Adapters are thin recognizers that plug into `src/extract/`. They may use the `typescript`
 * compiler API for syntax + symbol resolution, but carry ZERO runtime ORM dependencies.
 * They emit primitive facts only (never semantic judgments such as guard roles or auth status).
 */
import { constString, dottedName, unwrapAwait, unwrapExpr, isInlineFunction } from "../extract/ast.js";
/**
 * Per-dialect default table (spec §2). Overridable via `invar.config.ts` `dialect` and printed in
 * the report Assumptions header.
 */
export const DIALECT_DEFAULTS = {
    "postgres.tx": {
        atomicity: "tx",
        isolation: "read_committed",
        writeConflict: "none",
        span: "interactive_tx",
        note: "Postgres interactive tx (default READ COMMITTED): Prisma $transaction(async fn) / Drizzle db.transaction",
    },
    "postgres.tx.repeatable_read": {
        atomicity: "tx",
        isolation: "repeatable_read",
        writeConflict: "abort",
        span: "interactive_tx",
        note: "Postgres explicit REPEATABLE READ: first-updater abort on same-row conflict",
    },
    "postgres.tx.serializable": {
        atomicity: "tx",
        isolation: "serializable",
        writeConflict: "abort",
        span: "interactive_tx",
        note: "Postgres explicit SERIALIZABLE: full SSI",
    },
    "mysql.tx": {
        atomicity: "tx",
        isolation: "repeatable_read",
        writeConflict: "none",
        span: "interactive_tx",
        note: "MySQL/InnoDB interactive tx (default REPEATABLE READ): consistent reads do NOT abort lost updates",
    },
    "mysql.tx.serializable": {
        atomicity: "tx",
        isolation: "serializable",
        writeConflict: "abort",
        span: "interactive_tx",
        note: "MySQL/InnoDB explicit SERIALIZABLE: plain reads become locking reads (deadlock abort)",
    },
    "sqlite.tx": {
        atomicity: "tx",
        isolation: "serializable",
        writeConflict: "abort",
        span: "interactive_tx",
        note: "Local SQLite (better-sqlite3, libsql, bun:sqlite) tx: serializable single writer; sync drivers split async callbacks at the first await",
    },
    "sqlite.tx.post-await": {
        atomicity: "none",
        isolation: "none",
        writeConflict: "none",
        span: "statement",
        note: "Sync-driver SQLite async tx callback: statements after the first await run outside the transaction",
    },
    "d1.statement": {
        atomicity: "none",
        isolation: "none",
        writeConflict: "none",
        span: "statement",
        note: "Cloudflare D1 single statement: no interactive transactions",
    },
    "d1.batch": {
        atomicity: "batch",
        isolation: "serializable",
        writeConflict: "abort",
        span: "batch",
        note: "Cloudflare D1 db.batch: single SQLite tx; reads inside the batch are unavailable to later batch statements",
    },
    "prisma.batch": {
        atomicity: "batch",
        isolation: "read_committed",
        writeConflict: "none",
        span: "batch",
        note: "Prisma $transaction([...]): batch at the datasource default isolation",
    },
    "convex.mutation": {
        atomicity: "tx",
        isolation: "serializable",
        writeConflict: "abort",
        span: "function",
        note: "Convex mutation / internalMutation: full OCC",
    },
    "convex.action": {
        atomicity: "none",
        isolation: "none",
        writeConflict: "none",
        span: "function",
        note: "Convex action / httpAction: orchestrator across separate runQuery / runMutation scopes",
    },
    "supabase.statement": {
        atomicity: "none",
        isolation: "none",
        writeConflict: "none",
        span: "statement",
        note: "Supabase PostgREST: one statement per request; authModel rls (anon) vs app (service_role); .rpc() is OPAQUE",
    },
    "autocommit.statement": {
        atomicity: "none",
        isolation: "none",
        writeConflict: "none",
        span: "statement",
        note: "Outside an explicit transaction every statement autocommits on its own",
    },
};
/** Default interactive-tx scope for a dialect, honoring an explicit isolation level when given. */
export function txDefaultsKey(dialect, explicitIsolation) {
    switch (dialect) {
        case "postgres":
        case "supabase":
        case "unknown":
            if (explicitIsolation === "serializable")
                return "postgres.tx.serializable";
            if (explicitIsolation === "repeatable_read" || explicitIsolation === "snapshot")
                return "postgres.tx.repeatable_read";
            return "postgres.tx";
        case "mysql":
            return explicitIsolation === "serializable" ? "mysql.tx.serializable" : "mysql.tx";
        case "sqlite":
        case "sqlite-sync":
        case "d1":
            return "sqlite.tx";
        case "convex":
            return "convex.mutation";
    }
}
/** Maps user-facing isolation spellings (`"Serializable"`, `"REPEATABLE READ"`, `"repeatable read"`) to IR. */
export function normalizeIsolation(text) {
    if (!text)
        return undefined;
    const t = text.toLowerCase().replace(/[\s_-]+/g, "");
    if (t.includes("serializable"))
        return "serializable";
    if (t.includes("repeatableread"))
        return "repeatable_read";
    if (t.includes("snapshot"))
        return "snapshot";
    if (t.includes("readcommitted"))
        return "read_committed";
    if (t.includes("readuncommitted"))
        return "read_committed";
    return undefined;
}
export function freezeEntity(e) {
    return {
        name: e.name,
        identity: [...e.identity],
        references: e.references.map((r) => ({ ...r })),
        uniqueness: e.uniqueness.map((u) => ({ ...u, fields: [...u.fields] })),
        enumFields: Object.fromEntries(Object.entries(e.enumFields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        nullableFields: [...new Set(e.nullableFields)].sort(),
        ...(e.sourceFile ? { sourceFile: e.sourceFile } : {}),
    };
}
// ───────────────────────────── defineMatcher ─────────────────────────────
function matchesCallee(spec, call, ctx) {
    const text = dottedName(call.expression);
    if (text === spec)
        return true;
    if (text && text.endsWith(`.${spec}`))
        return true;
    // Symbol-resolved: the callee's declared name matches the spec's last segment, and
    // the declaration lives in a module whose path contains the spec's qualifier (if any).
    const last = spec.split(".").pop();
    const qualifier = spec.includes(".") ? spec.slice(0, spec.lastIndexOf(".")) : undefined;
    try {
        let sym = ctx.checker.getSymbolAtLocation(unwrapExpr(call.expression));
        if (sym && sym.flags & ctx.ts.SymbolFlags.Alias)
            sym = ctx.checker.getAliasedSymbol(sym);
        if (!sym || sym.name !== last)
            return false;
        if (!qualifier)
            return true;
        const fq = ctx.checker.getFullyQualifiedName(sym);
        return fq.includes(qualifier);
    }
    catch {
        return false;
    }
}
function argAt(call, i) {
    return i === undefined ? undefined : call.arguments[i];
}
function objectPredicates(node, entity, ctx) {
    if (!node)
        return [];
    const obj = ctx.resolveConst(node);
    if (!ctx.ts.isObjectLiteralExpression(obj))
        return [{ kind: "opaque", reason: "matcher where argument is not an object literal", exprText: node.getText() }];
    const out = [];
    for (const p of obj.properties) {
        if (ctx.ts.isPropertyAssignment(p) || ctx.ts.isShorthandPropertyAssignment(p)) {
            const key = p.name.getText().replace(/^["']|["']$/g, "");
            const value = ctx.ts.isPropertyAssignment(p) ? p.initializer : p.name;
            out.push({ kind: "binary", op: "===", left: { kind: "field", path: key, entity }, right: ctx.toExpr(value) });
        }
    }
    return out;
}
/**
 * Declarative, symbol-resolved custom matcher (from `invar.config.ts` `matchers`).
 *
 * ```ts
 * defineMatcher({
 *   name: "ledger",
 *   writes: [{ callee: "ledger.post", entity: "ledgerEntries", op: "insert", dataArg: 0 }],
 *   scopes: [{ callee: "withTx", atomicity: "tx", isolation: "serializable" }],
 *   locks: [{ callee: "lockRow", entityArg: 0, keyArg: 1, lockMode: "for_update" }],
 * })
 * ```
 */
export function defineMatcher(config) {
    return {
        name: `custom:${config.name}`,
        detect: () => true,
        recognize(_chain, call, ctx) {
            for (const s of config.scopes ?? []) {
                if (!matchesCallee(s.callee, call, ctx))
                    continue;
                const body = [...call.arguments].reverse().find((a) => isInlineFunction(unwrapExpr(a)) || ctx.ts.isIdentifier(a));
                if (!body)
                    continue;
                return {
                    kind: "scope",
                    mode: "callback",
                    body,
                    atomicity: s.atomicity,
                    isolation: s.isolation,
                    writeConflict: s.writeConflict ?? (s.isolation === "serializable" ? "abort" : "none"),
                    span: s.span ?? (s.atomicity === "batch" ? "batch" : s.atomicity === "tx" ? "interactive_tx" : "call"),
                    label: `${config.name}:${s.callee}`,
                };
            }
            const entityOf = (spec) => spec.entity ?? ctx.constString(argAt(call, spec.entityArg)) ?? (spec.entityArg !== undefined && call.arguments[spec.entityArg] ? ctx.resolveEntity(call.arguments[spec.entityArg]) : undefined);
            const identity = (entity, idArg) => {
                const id = argAt(call, idArg);
                if (!id)
                    return [];
                const idField = ctx.registry.lookup(entity)?.identity[0] ?? "id";
                return [{ kind: "binary", op: "===", left: { kind: "field", path: idField, entity }, right: ctx.toExpr(id) }];
            };
            for (const l of config.locks ?? []) {
                if (!matchesCallee(l.callee, call, ctx))
                    continue;
                const entity = entityOf(l);
                if (!entity)
                    continue;
                const preds = identity(entity, l.keyArg);
                return { kind: "read", entity, predicates: preds, identityPredicates: preds, lockMode: l.lockMode ?? "for_update" };
            }
            for (const r of config.reads ?? []) {
                if (!matchesCallee(r.callee, call, ctx))
                    continue;
                const entity = entityOf(r);
                if (!entity)
                    continue;
                const idPreds = identity(entity, r.idArg);
                return { kind: "read", entity, predicates: [...idPreds, ...objectPredicates(argAt(call, r.whereArg), entity, ctx)], identityPredicates: idPreds };
            }
            for (const w of config.writes ?? []) {
                if (!matchesCallee(w.callee, call, ctx))
                    continue;
                const entity = entityOf(w);
                if (!entity)
                    continue;
                const op = w.op && w.op !== "read" ? w.op : "patch";
                const data = argAt(call, w.dataArg);
                const fw = data ? ctx.toFieldWrites(data) : { fields: [], opaqueSpreads: [] };
                const idPreds = identity(entity, w.idArg);
                return {
                    kind: "write",
                    entity,
                    op,
                    fields: fw.fields,
                    where: objectPredicates(argAt(call, w.whereArg), entity, ctx),
                    identityPredicates: idPreds,
                    onNoMatch: "void",
                    yieldsAck: false,
                    opaqueSpreads: fw.opaqueSpreads,
                };
            }
            return undefined;
        },
    };
}
// ───────────────────────────── Small shared helpers ─────────────────────────────
/** Lowercase-first helper (`Invoice` → `invoice`). */
export function lowerFirst(s) {
    return s.length === 0 ? s : s[0].toLowerCase() + s.slice(1);
}
/** Text of the value awaited/returned by a chain top, unwrapping awaits. */
export function chainTopText(node) {
    return unwrapAwait(node).getText();
}
/** Re-exported for adapters to resolve string arguments uniformly. */
export { constString };
//# sourceMappingURL=types.js.map