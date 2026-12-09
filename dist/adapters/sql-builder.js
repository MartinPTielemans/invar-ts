/**
 * Shared SQL query-builder kit: predicate parser (`eq`, `ne`, `and`, `or`, `inArray`, `isNull`,
 * `isNotNull`, `gt`/`gte`/`lt`/`lte`, `sql\`...\``) + Drizzle, Kysely, and Knex adapters.
 *
 * ZERO runtime ORM imports: recognition is purely syntactic + TypeChecker symbol resolution.
 */
import ts from "typescript";
import { calleeName, constString, constStringArray, dottedName, isInlineFunction, literalValue, NOT_LITERAL, objectProp, resolveConstInitializer, unwrapExpr, } from "../extract/ast.js";
import { andAll, conjuncts, exprEquals, negate, orAll } from "../extract/values.js";
import { parseSql, recognizeSqlArg, remapColumns, sqlFromTemplate } from "./raw-sql.js";
import { DIALECT_DEFAULTS, normalizeIsolation, txDefaultsKey, } from "./types.js";
function columnOf(node, ctx, scope) {
    const e = unwrapExpr(node);
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrapExpr(e.expression)) && scope) {
        const ent = scope.get(unwrapExpr(e.expression).text);
        if (ent)
            return { entity: ent, path: e.name.text };
    }
    const col = ctx.resolveColumn(e);
    if (col && ctx.registry.lookup(col.entity))
        return col;
    return undefined;
}
function operand(node, ctx, scope) {
    const col = columnOf(node, ctx, scope);
    if (col)
        return { kind: "field", path: col.path, entity: col.entity };
    return ctx.toExpr(node);
}
const CMP = { eq: "===", ne: "!==", lt: "<", lte: "<=", gt: ">", gte: ">=" };
/**
 * Parses a Drizzle-style predicate expression to conjuncts. Handles `and`/`or`/`not`, comparison
 * helpers, `inArray`/`notInArray`, `isNull`/`isNotNull`, const-bound predicates, ternary
 * predicates (common conjuncts hoisted), and `sql\`...\`` fragments (raw-SQL subset).
 */
export function parsePredicate(node, ctx, scope, depth = 0) {
    if (!node || depth > 8)
        return [];
    let e = unwrapExpr(node);
    if (ts.isIdentifier(e) && e.text === "undefined")
        return [];
    if (ts.isIdentifier(e)) {
        const r = resolveConstInitializer(ctx.checker, e);
        if (r !== e)
            return parsePredicate(r, ctx, scope, depth + 1);
    }
    e = unwrapExpr(e);
    if (ts.isConditionalExpression(e)) {
        const c = ctx.toExpr(e.condition);
        const a = parsePredicate(e.whenTrue, ctx, scope, depth + 1);
        const b = parsePredicate(e.whenFalse, ctx, scope, depth + 1);
        const common = a.filter((x) => b.some((y) => exprEquals(x, y)));
        const restA = a.filter((x) => !common.some((y) => exprEquals(x, y)));
        const restB = b.filter((x) => !common.some((y) => exprEquals(x, y)));
        if (restA.length === 0 && restB.length === 0)
            return common;
        const left = restA.length ? { kind: "binary", op: "&&", left: c, right: andAll(restA) } : c;
        const right = restB.length ? { kind: "binary", op: "&&", left: negate(c), right: andAll(restB) } : negate(c);
        return [...common, { kind: "binary", op: "||", left, right }];
    }
    if (ts.isTaggedTemplateExpression(e)) {
        const tag = unwrapExpr(e.tag);
        if (ts.isIdentifier(tag) && tag.text === "sql")
            return [sqlFragmentPredicate(e, ctx)];
    }
    if (ts.isCallExpression(e)) {
        const name = calleeName(e) ?? "";
        const args = e.arguments;
        if (name in CMP && args.length === 2) {
            return [{ kind: "binary", op: CMP[name], left: operand(args[0], ctx, scope), right: operand(args[1], ctx, scope) }];
        }
        if (name === "and")
            return args.flatMap((a) => parsePredicate(a, ctx, scope, depth + 1));
        if (name === "or") {
            const parts = args.map((a) => andAll(parsePredicate(a, ctx, scope, depth + 1)));
            return parts.length ? [orAll(parts)] : [];
        }
        if (name === "not" && args[0])
            return [negate(andAll(parsePredicate(args[0], ctx, scope, depth + 1)))];
        if ((name === "isNull" || name === "isNotNull") && args[0]) {
            return [{ kind: "binary", op: name === "isNull" ? "===" : "!==", left: operand(args[0], ctx, scope), right: { kind: "null" } }];
        }
        if ((name === "inArray" || name === "notInArray") && args.length === 2) {
            const values = literalArray(args[1], ctx);
            const target = operand(args[0], ctx, scope);
            if (values) {
                const inE = { kind: "in", target, values };
                return [name === "inArray" ? inE : negate(inE)];
            }
            return [{ kind: "opaque", reason: `${name} over non-literal values`, exprText: e.getText() }];
        }
        if (name === "between" && args.length === 3) {
            const t = operand(args[0], ctx, scope);
            return [
                { kind: "binary", op: ">=", left: t, right: operand(args[1], ctx, scope) },
                { kind: "binary", op: "<=", left: t, right: operand(args[2], ctx, scope) },
            ];
        }
    }
    const v = ctx.toExpr(e);
    return [v];
}
function literalArray(node, ctx) {
    const e = resolveConstInitializer(ctx.checker, node);
    if (!ts.isArrayLiteralExpression(e))
        return undefined;
    const out = [];
    for (const el of e.elements) {
        const v = literalValue(resolveConstInitializer(ctx.checker, el));
        if (v === NOT_LITERAL || v === null || v === undefined)
            return undefined;
        out.push(v);
    }
    return out;
}
/** `sql\`${t.status} = 'paid'\`` → parsed via the raw-SQL condition subset. */
function sqlFragmentPredicate(tpl, ctx) {
    const text = sqlFromTemplate(tpl.template, ctx);
    const parsed = parseSql({ text: `SELECT * FROM __t WHERE ${text.text}`, params: text.params }, (t) => t);
    if (parsed && parsed.where.length)
        return andAll(parsed.where);
    return { kind: "opaque", reason: "sql predicate fragment", exprText: tpl.getText() };
}
/** Field/op/value triple (Kysely `where("a", "=", x)`, Knex `where("a", x)`, Supabase `.eq("a", x)`). */
export function triplePredicate(entity, colText, op, value, ctx) {
    const path = colText.includes(".") ? colText.slice(colText.lastIndexOf(".") + 1) : colText;
    const field = { kind: "field", path, entity };
    const o = op.toLowerCase().trim();
    if (!value)
        return { kind: "opaque", reason: `missing value for ${colText} ${op}` };
    if (o === "in" || o === "not in") {
        const vals = literalArray(value, ctx);
        if (!vals)
            return { kind: "opaque", reason: `${o} over non-literal values`, exprText: value.getText() };
        const inE = { kind: "in", target: field, values: vals };
        return o === "in" ? inE : negate(inE);
    }
    if (o === "is" || o === "is not") {
        const v = ctx.toExpr(value);
        return { kind: "binary", op: o === "is" ? "===" : "!==", left: field, right: v.kind === "absent" ? { kind: "null" } : v };
    }
    const map = { "=": "===", "==": "===", eq: "===", "!=": "!==", "<>": "!==", neq: "!==", "<": "<", lt: "<", "<=": "<=", lte: "<=", ">": ">", gt: ">", ">=": ">=", gte: ">=" };
    const bop = map[o];
    if (!bop)
        return { kind: "opaque", reason: `unsupported operator ${op}`, exprText: value.getText() };
    return { kind: "binary", op: bop, left: field, right: ctx.toExpr(value) };
}
/** `{ a: 1, b: x }` → `a === 1 && b === x` conjuncts. */
export function objectEqualities(entity, node, ctx) {
    const obj = resolveConstInitializer(ctx.checker, node);
    if (!ts.isObjectLiteralExpression(obj))
        return [{ kind: "opaque", reason: "non-literal filter object", exprText: node.getText() }];
    const out = [];
    for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p)) {
            const key = p.name.getText().replace(/^["']|["']$/g, "");
            out.push({ kind: "binary", op: "===", left: { kind: "field", path: key.includes(".") ? key.slice(key.lastIndexOf(".") + 1) : key, entity }, right: ctx.toExpr(p.initializer) });
        }
        else if (ts.isShorthandPropertyAssignment(p)) {
            out.push({ kind: "binary", op: "===", left: { kind: "field", path: p.name.text, entity }, right: ctx.toExpr(p.name) });
        }
        else {
            out.push({ kind: "opaque", reason: "spread in filter object", exprText: p.getText() });
        }
    }
    return out;
}
function link(chain, name) {
    return chain.links.find((l) => l.name === name);
}
function linksNamed(chain, name) {
    return chain.links.filter((l) => l.name === name);
}
function fieldKeys(node, ctx) {
    if (!node)
        return undefined;
    const obj = resolveConstInitializer(ctx.checker, node);
    if (!ts.isObjectLiteralExpression(obj))
        return undefined;
    const out = [];
    for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p)) {
            const col = ctx.resolveColumn(unwrapExpr(p.initializer));
            out.push(col ? col.path : p.name.getText());
        }
        else if (ts.isShorthandPropertyAssignment(p))
            out.push(p.name.text);
    }
    return out;
}
function columnList(node, ctx) {
    if (!node)
        return [];
    const e = resolveConstInitializer(ctx.checker, node);
    const items = ts.isArrayLiteralExpression(e) ? [...e.elements] : [e];
    const out = [];
    for (const it of items) {
        const col = ctx.resolveColumn(unwrapExpr(it));
        if (col)
            out.push(col.path);
        else {
            const s = constString(ctx.checker, it);
            if (s)
                out.push(s.includes(".") ? s.slice(s.lastIndexOf(".") + 1) : s);
        }
    }
    return out;
}
function isHandleLike(root, ctx) {
    if (ctx.isStoreHandle(root))
        return true;
    const name = dottedName(root) ?? "";
    return /(^|\.)(db|tx|trx|database|drizzle|client|conn|connection|kysely|knex|sql|pool)$/i.test(name);
}
/**
 * Strips property-only handle prefixes like `this.db.` or `ctx.knex.` so class-based repos
 * (`this.db.transaction(...)`, `this.db.query.t.findFirst(...)`, `this.knex.transaction(...)`)
 * match identically to bare `db.transaction(...)`.
 */
function stripHandlePrefix(chain) {
    let root = chain.root;
    let i = 0;
    while (i < chain.links.length) {
        const l = chain.links[i];
        if (l.args !== undefined)
            break;
        if (/^(db|tx|trx|database|drizzle|client|conn|connection|kysely|knex|sql|pool)$/i.test(l.name)) {
            root = l.node;
            i++;
            continue;
        }
        break;
    }
    return i === 0 ? { root: chain.root, links: chain.links } : { root, links: chain.links.slice(i) };
}
// ───────────────────────────── Drizzle ─────────────────────────────
const DRIZZLE_TABLE_FNS = new Set(["sqliteTable", "pgTable", "mysqlTable", "table", "sqliteTableCreator", "pgTableCreator", "mysqlTableCreator", "onchainTable"]);
function detectDrizzleDialect(ctx) {
    const specs = [...ctx.importSpecifiers];
    const has = (re) => specs.some((s) => re.test(s));
    if (has(/^drizzle-orm\/d1$/))
        return "d1";
    if (has(/^drizzle-orm\/(better-sqlite3|bun-sqlite|expo-sqlite|op-sqlite|durable-sqlite)$/))
        return "sqlite-sync";
    if (has(/^drizzle-orm\/(libsql|sqlite-proxy)$/))
        return "sqlite";
    if (has(/^drizzle-orm\/(node-postgres|postgres-js|neon-http|neon-serverless|vercel-postgres|pglite|pg-proxy|aws-data-api\/pg|xata-http|supabase|bun-sql)$/))
        return "postgres";
    if (has(/^drizzle-orm\/(mysql2|planetscale-serverless|tidb-serverless|mysql-proxy)$/))
        return "mysql";
    if (has(/^drizzle-orm\/sqlite-core$/)) {
        const wrangler = ctx.readFile("wrangler.toml") ?? ctx.readFile("wrangler.jsonc") ?? ctx.readFile("wrangler.json") ?? "";
        return /d1_databases/.test(wrangler) ? "d1" : "sqlite";
    }
    if (has(/^drizzle-orm\/pg-core$/))
        return "postgres";
    if (has(/^drizzle-orm\/mysql-core$/))
        return "mysql";
    return undefined;
}
function collectDrizzleSchema(ctx) {
    const enums = new Map();
    // pgEnum / mysqlEnum declarations
    for (const sf of ctx.sourceFiles) {
        const visit = (n) => {
            if (ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(unwrapExpr(n.initializer))) {
                const call = unwrapExpr(n.initializer);
                if (calleeName(call) === "pgEnum" || calleeName(call) === "mysqlEnum") {
                    const vals = constStringArray(ctx.checker, call.arguments[1]);
                    if (vals)
                        enums.set(n, vals);
                }
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
    }
    for (const sf of ctx.sourceFiles) {
        const visit = (n) => {
            if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
                const init = unwrapExpr(n.initializer);
                if (ts.isCallExpression(init) && DRIZZLE_TABLE_FNS.has(calleeName(init) ?? "") && init.arguments.length >= 2) {
                    collectTable(n, init, sf, ctx, enums);
                }
                if (ts.isCallExpression(init) && calleeName(init) === "relations")
                    collectRelations(init, ctx);
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
    }
}
function collectTable(decl, call, sf, ctx, enums) {
    const name = decl.name.text;
    const ent = ctx.registry.ensure(name, "drizzle", ctx.rel(sf.fileName));
    ctx.registry.byDeclaration.set(decl, name);
    const tableName = constString(ctx.checker, call.arguments[0]);
    if (tableName && tableName !== name)
        ent.tableName = tableName;
    const cols = resolveConstInitializer(ctx.checker, call.arguments[1]);
    const colsObj = ts.isObjectLiteralExpression(cols)
        ? cols
        : isInlineFunction(cols) && !ts.isBlock(cols.body) && ts.isObjectLiteralExpression(unwrapExpr(cols.body))
            ? unwrapExpr(cols.body)
            : undefined;
    if (colsObj) {
        for (const p of colsObj.properties) {
            if (!ts.isPropertyAssignment(p))
                continue;
            const key = p.name.getText().replace(/^["']|["']$/g, "");
            collectColumn(ent, key, p.initializer, ctx, enums);
        }
    }
    // Extra config: `(t) => [uniqueIndex("x").on(t.a)]` or `(t) => ({ x: uniqueIndex().on(t.a) })`
    const extra = call.arguments[2];
    if (extra && isInlineFunction(unwrapExpr(extra))) {
        const fn = unwrapExpr(extra);
        const visit = (n) => {
            if (ts.isCallExpression(n)) {
                const chain = flattenCalls(n);
                const head = chain[0];
                if (head && (head.name === "uniqueIndex" || head.name === "unique")) {
                    const on = chain.find((c) => c.name === "on");
                    if (on) {
                        const fields = on.args.map((a) => propertyName(a)).filter((x) => !!x);
                        const where = chain.find((c) => c.name === "where");
                        const notDistinct = chain.some((c) => c.name === "nullsNotDistinct");
                        ent.uniqueness.push({
                            ...(head.args[0] ? { name: constString(ctx.checker, head.args[0]) } : {}),
                            fields,
                            enforced: "constraint",
                            nullsDistinct: !notDistinct,
                            ...(where && where.args[0] ? { partialWhere: ctx.schemaExpr(where.args[0], name) } : {}),
                        });
                        return;
                    }
                }
                if (head && head.name === "primaryKey") {
                    const cfg = head.args[0];
                    const columnsExpr = cfg ? objectProp(ctx.checker, cfg, "columns") : undefined;
                    const items = columnsExpr && ts.isArrayLiteralExpression(unwrapExpr(columnsExpr)) ? unwrapExpr(columnsExpr).elements : head.args;
                    const fields = [...items].map((a) => propertyName(a)).filter((x) => !!x);
                    if (fields.length)
                        ent.identity = fields;
                    return;
                }
            }
            ts.forEachChild(n, visit);
        };
        visit(fn.body);
    }
    if (ent.identity.length === 0 && ent.fields.includes("id"))
        ent.identity = ["id"];
}
function propertyName(e) {
    const u = unwrapExpr(e);
    return ts.isPropertyAccessExpression(u) ? u.name.text : undefined;
}
/** Flattens `a(x).b(y).c(z)` into `[{a,[x]},{b,[y]},{c,[z]}]`. */
function flattenCalls(call) {
    const out = [];
    let cur = call;
    for (;;) {
        cur = unwrapExpr(cur);
        if (!ts.isCallExpression(cur))
            break;
        const callee = unwrapExpr(cur.expression);
        if (ts.isPropertyAccessExpression(callee)) {
            out.unshift({ name: callee.name.text, args: cur.arguments });
            cur = callee.expression;
        }
        else {
            out.unshift({ name: ts.isIdentifier(callee) ? callee.text : callee.getText(), args: cur.arguments });
            break;
        }
    }
    return out;
}
function collectColumn(ent, key, init, ctx, enums) {
    const e = unwrapExpr(init);
    if (!ts.isCallExpression(e)) {
        ent.fields.push(key);
        return;
    }
    const chain = flattenCalls(e);
    const head = chain[0];
    ent.fields.push(key);
    const physical = head.args[0] ? constString(ctx.checker, head.args[0]) : undefined;
    if (physical)
        ent.columnNames[physical] = key;
    let notNull = false;
    let primary = false;
    for (const c of chain) {
        if (c.name === "primaryKey")
            primary = true;
        if (c.name === "notNull")
            notNull = true;
        if (c.name === "unique")
            ent.uniqueness.push({ fields: [key], enforced: "constraint", nullsDistinct: true });
        if (c.name === "references" && c.args[0]) {
            const fn = unwrapExpr(c.args[0]);
            const body = isInlineFunction(fn) && !ts.isBlock(fn.body) ? unwrapExpr(fn.body) : undefined;
            const target = body && ts.isPropertyAccessExpression(body) ? dottedName(body.expression) : undefined;
            if (target)
                ent.references.push({ field: key, targetEntity: target.split(".").pop(), enforced: true });
        }
    }
    // enum: text("status", { enum: ["a", "b"] })
    const opts = head.args[1];
    const enumExpr = opts ? objectProp(ctx.checker, opts, "enum") : undefined;
    const enumVals = enumExpr ? constStringArray(ctx.checker, enumExpr) : undefined;
    if (enumVals)
        ent.enumFields[key] = enumVals;
    // pgEnum column: statusEnum("status")
    const calleeExpr = unwrapExpr(e);
    let root = calleeExpr;
    while (ts.isCallExpression(root)) {
        const c = unwrapExpr(root.expression);
        root = ts.isPropertyAccessExpression(c) ? c.expression : c;
    }
    if (ts.isIdentifier(root)) {
        try {
            let sym = ctx.checker.getSymbolAtLocation(root);
            if (sym && sym.flags & ts.SymbolFlags.Alias)
                sym = ctx.checker.getAliasedSymbol(sym);
            const d = sym?.valueDeclaration;
            if (d && enums.has(d))
                ent.enumFields[key] = enums.get(d);
        }
        catch {
            /* ignore */
        }
    }
    // `.$type<"a" | "b">()` literal unions
    const typeCall = findTypeCall(e);
    if (typeCall && typeCall.typeArguments?.[0]) {
        const lits = literalUnionOfTypeNode(typeCall.typeArguments[0], ctx);
        if (lits)
            ent.enumFields[key] = lits;
    }
    if (primary) {
        if (!ent.identity.includes(key))
            ent.identity.push(key);
    }
    else if (!notNull) {
        ent.nullableFields.push(key);
    }
}
function findTypeCall(e) {
    let cur = e;
    while (ts.isCallExpression(cur)) {
        const callee = unwrapExpr(cur.expression);
        if (ts.isPropertyAccessExpression(callee) && (callee.name.text === "$type" || callee.name.text === "$Type"))
            return cur;
        cur = ts.isPropertyAccessExpression(callee) ? unwrapExpr(callee.expression) : callee;
    }
    return undefined;
}
function literalUnionOfTypeNode(node, ctx) {
    try {
        const t = ctx.checker.getTypeFromTypeNode(node);
        const members = t.isUnion() ? t.types : [t];
        const out = [];
        for (const m of members) {
            if (m.isStringLiteral())
                out.push(m.value);
            else
                return undefined;
        }
        return out.length ? out : undefined;
    }
    catch {
        return undefined;
    }
}
function collectRelations(call, ctx) {
    const table = call.arguments[0] ? dottedName(call.arguments[0])?.split(".").pop() : undefined;
    const fn = call.arguments[1] ? unwrapExpr(call.arguments[1]) : undefined;
    if (!table || !fn || !isInlineFunction(fn))
        return;
    const ent = ctx.registry.lookup(table);
    if (!ent)
        return;
    const body = ts.isBlock(fn.body) ? undefined : unwrapExpr(fn.body);
    if (!body || !ts.isObjectLiteralExpression(body))
        return;
    for (const p of body.properties) {
        if (!ts.isPropertyAssignment(p))
            continue;
        const v = unwrapExpr(p.initializer);
        if (!ts.isCallExpression(v))
            continue;
        const kind = calleeName(v);
        const target = v.arguments[0] ? dottedName(v.arguments[0])?.split(".").pop() : undefined;
        if (target && (kind === "one" || kind === "many"))
            ent.relations[p.name.getText()] = { target, many: kind === "many" };
    }
}
function drizzleEntity(arg, ctx) {
    if (!arg)
        return undefined;
    const ent = ctx.resolveEntity(arg);
    if (!ent)
        return undefined;
    const b = ctx.registry.lookup(ent);
    return b && b.adapter === "drizzle" ? b.name : undefined;
}
function drizzleLock(chain, ctx) {
    const f = link(chain, "for");
    if (!f || !f.args?.[0])
        return undefined;
    const s = (ctx.constString(f.args[0]) ?? "").toLowerCase();
    if (s === "update")
        return "for_update";
    if (s === "no key update")
        return "for_no_key_update";
    if (s === "share" || s === "key share")
        return "for_share";
    return undefined;
}
/** Drizzle relational `where`: expression, callback `(t, ops) => ...`, or object filter. */
function relationalWhere(where, entity, ctx) {
    if (!where)
        return [];
    const w = unwrapExpr(where);
    if (isInlineFunction(w)) {
        const scope = new Map();
        const p0 = w.parameters[0];
        if (p0 && ts.isIdentifier(p0.name))
            scope.set(p0.name.text, entity);
        const body = ts.isBlock(w.body) ? undefined : w.body;
        return body ? parsePredicate(body, ctx, scope) : [{ kind: "opaque", reason: "block-bodied where callback" }];
    }
    if (ts.isObjectLiteralExpression(w))
        return objectEqualities(entity, w, ctx);
    return parsePredicate(w, ctx);
}
export const drizzleAdapter = {
    name: "drizzle",
    detect: (ctx) => [...ctx.importSpecifiers].some((s) => s === "drizzle-orm" || s.startsWith("drizzle-orm/")),
    dialect: detectDrizzleDialect,
    collectSchema: collectDrizzleSchema,
    recognize(chain, call, ctx) {
        const stripped = stripHandlePrefix(chain);
        const links = stripped.links;
        const names = links.map((l) => l.name);
        if (names.length === 0)
            return undefined;
        const first = links[0];
        const handleRoot = stripped.root;
        // Transactions & batches
        if (first.name === "transaction" && first.args?.[0] && links.length <= 3 && isHandleLike(handleRoot, ctx)) {
            ctx.markStoreHandle(handleRoot);
            const cfg = first.args[1];
            const isoText = cfg ? ctx.constString(objectProp(ctx.checker, cfg, "isolationLevel")) : undefined;
            const iso = normalizeIsolation(isoText);
            const key = txDefaultsKey(ctx.dialect, iso);
            const d = DIALECT_DEFAULTS[key];
            return {
                kind: "scope",
                mode: "callback",
                body: first.args[0],
                atomicity: d.atomicity,
                isolation: d.isolation,
                writeConflict: d.writeConflict,
                span: d.span,
                splitAtFirstAwait: ctx.dialect === "sqlite-sync",
                defaultsKey: key,
                label: `drizzle ${ctx.dialect} db.transaction${iso ? ` (${iso})` : ""}`,
            };
        }
        if (first.name === "batch" && first.args?.[0] && links.length <= 3) {
            const d = DIALECT_DEFAULTS["d1.batch"];
            return { kind: "scope", mode: "array", body: first.args[0], atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, defaultsKey: "d1.batch", label: "drizzle db.batch" };
        }
        // Raw SQL through the drizzle handle
        if ((first.name === "execute" || first.name === "run" || first.name === "all" || first.name === "get") && first.args?.[0]) {
            const ops = recognizeSqlArg(first.args[0], [], ctx, first.name !== "all" && first.name !== "get");
            if (ops) {
                ctx.markStoreHandle(handleRoot);
                return ops;
            }
            return undefined;
        }
        // Relational queries: db.query.invoices.findFirst({...})
        if (first.name === "query" && !first.args && links[1] && links[2] && (links[2].name === "findFirst" || links[2].name === "findMany")) {
            const ent = ctx.registry.lookup(links[1].name);
            if (!ent || ent.adapter !== "drizzle")
                return undefined;
            ctx.markStoreHandle(handleRoot);
            const cfg = links[2].args?.[0];
            const where = cfg ? objectProp(ctx.checker, cfg, "where") : undefined;
            const columns = cfg ? objectProp(ctx.checker, cfg, "columns") : undefined;
            const withE = cfg ? objectProp(ctx.checker, cfg, "with") : undefined;
            const joined = [];
            const withObj = withE ? resolveConstInitializer(ctx.checker, withE) : undefined;
            if (withObj && ts.isObjectLiteralExpression(withObj)) {
                for (const p of withObj.properties) {
                    const rel = p.name ? p.name.getText() : undefined;
                    if (!rel)
                        continue;
                    const r = ent.relations[rel];
                    const target = r?.target ?? ctx.registry.lookup(rel)?.name ?? ctx.registry.lookup(`${rel}s`)?.name ?? ctx.registry.lookup(rel.replace(/s$/, ""))?.name;
                    if (target)
                        joined.push({ entity: target, path: rel, many: r?.many ?? false });
                }
            }
            const fieldsRead = columns ? fieldKeys(columns, ctx) : undefined;
            return {
                kind: "read",
                entity: ent.name,
                predicates: relationalWhere(where, ent.name, ctx),
                many: links[2].name === "findMany",
                ...(fieldsRead ? { fieldsRead } : {}),
                ...(joined.length ? { joined } : {}),
            };
        }
        // select().from(t)
        const sel = chain.links.findIndex((l) => l.name === "select" || l.name === "selectDistinct" || l.name === "selectDistinctOn");
        const from = link(chain, "from");
        if (sel === 0 && from) {
            const entity = drizzleEntity(from.args?.[0], ctx);
            if (!entity)
                return undefined;
            ctx.markStoreHandle(chain.root);
            const projection = chain.links[0].args?.[0];
            const fieldsRead = projection ? fieldKeys(projection, ctx) : undefined;
            const where = link(chain, "where");
            const joins = chain.links.filter((l) => /^(inner|left|right|full|cross)Join$/.test(l.name));
            const joined = joins
                .map((j) => {
                const je = drizzleEntity(j.args?.[0], ctx);
                return je ? { entity: je, path: je, predicates: j.args?.[1] ? parsePredicate(j.args[1], ctx) : [], many: true } : undefined;
            })
                .filter((x) => !!x);
            const lockMode = drizzleLock(chain, ctx);
            const single = names[names.length - 1] === "get";
            return {
                kind: "read",
                entity,
                predicates: where ? parsePredicate(where.args?.[0], ctx) : [],
                many: !single,
                ...(fieldsRead ? { fieldsRead } : {}),
                ...(lockMode ? { lockMode } : {}),
                ...(joined.length ? { joined } : {}),
            };
        }
        if (first.name === "$count" && first.args?.[0]) {
            const entity = drizzleEntity(first.args[0], ctx);
            if (!entity)
                return undefined;
            return { kind: "read", entity, predicates: parsePredicate(first.args[1], ctx), existenceCheck: true };
        }
        // insert / update / delete
        if (first.name === "insert" || first.name === "update" || first.name === "delete") {
            const entity = drizzleEntity(first.args?.[0], ctx);
            if (!entity)
                return undefined;
            // Unknown trailing links → not a drizzle statement.
            ctx.markStoreHandle(chain.root);
            const returning = names.includes("returning") || names.includes("returningId");
            const where = link(chain, "where");
            const wherePreds = where ? parsePredicate(where.args?.[0], ctx) : [];
            const fwOpts = { nested: "opaque", entity };
            if (first.name === "update") {
                const set = link(chain, "set");
                const fw = set?.args?.[0] ? ctx.toFieldWrites(set.args[0], fwOpts) : { fields: [], opaqueSpreads: [] };
                return {
                    kind: "write",
                    entity,
                    op: "patch",
                    fields: fw.fields,
                    where: wherePreds,
                    onNoMatch: returning ? "returns_empty" : "void",
                    yieldsAck: true,
                    opaqueSpreads: fw.opaqueSpreads,
                };
            }
            if (first.name === "delete") {
                return { kind: "write", entity, op: "delete", fields: [], where: wherePreds, onNoMatch: returning ? "returns_empty" : "void", yieldsAck: true };
            }
            const values = link(chain, "values");
            const v = values?.args?.[0];
            let fw = { fields: [], opaqueSpreads: [] };
            if (v) {
                const ve = resolveConstInitializer(ctx.checker, v);
                if (ts.isArrayLiteralExpression(ve) && ve.elements[0])
                    fw = ctx.toFieldWrites(ve.elements[0], fwOpts);
                else
                    fw = ctx.toFieldWrites(v, fwOpts);
            }
            const doNothing = link(chain, "onConflictDoNothing");
            const doUpdate = link(chain, "onConflictDoUpdate") ?? link(chain, "onDuplicateKeyUpdate");
            if (doNothing || doUpdate) {
                const cfg = (doNothing ?? doUpdate).args?.[0];
                const target = cfg ? columnList(objectProp(ctx.checker, cfg, "target"), ctx) : [];
                const setE = doUpdate && cfg ? objectProp(ctx.checker, cfg, "set") : undefined;
                const upd = setE ? ctx.toFieldWrites(setE, fwOpts) : undefined;
                const setWhere = doUpdate && cfg ? (objectProp(ctx.checker, cfg, "setWhere") ?? objectProp(ctx.checker, cfg, "where")) : undefined;
                const updateGuards = setWhere
                    ? parsePredicate(setWhere, ctx).map((p) => ({ predicate: p, sources: [{ kind: "statement" }], form: "where" }))
                    : undefined;
                return {
                    kind: "write",
                    entity,
                    op: "upsert",
                    fields: [],
                    createFields: fw.fields,
                    onConflict: {
                        target,
                        mode: doNothing ? "nothing" : "update",
                        ...(upd ? { updateFields: upd.fields } : {}),
                        ...(updateGuards ? { updateGuards } : {}),
                    },
                    where: [],
                    onNoMatch: returning ? "returns_empty" : "void",
                    yieldsAck: returning,
                    opaqueSpreads: [...fw.opaqueSpreads, ...(upd?.opaqueSpreads ?? [])],
                };
            }
            return { kind: "write", entity, op: "insert", fields: fw.fields, where: [], onNoMatch: "void", yieldsAck: returning, opaqueSpreads: fw.opaqueSpreads };
        }
        return undefined;
    },
};
// ───────────────────────────── Kysely ─────────────────────────────
const KYSELY_ROOTS = new Set(["selectFrom", "updateTable", "insertInto", "replaceInto", "deleteFrom", "mergeInto"]);
function kyselyTable(arg, ctx) {
    const s = ctx.constString(arg);
    if (!s)
        return undefined;
    const base = s.split(/\s+as\s+/i)[0].trim();
    return ctx.registry.lookup(base)?.name ?? base;
}
function kyselyWhere(chain, entity, ctx) {
    const out = [];
    for (const l of chain.links) {
        if (l.name !== "where" && l.name !== "whereRef")
            continue;
        const args = l.args ?? [];
        if (args.length >= 3) {
            const col = ctx.constString(args[0]);
            const op = ctx.constString(args[1]);
            if (col && op)
                out.push(triplePredicate(entity, col, op, args[2], ctx));
            else
                out.push({ kind: "opaque", reason: "dynamic kysely where" });
        }
        else if (args[0] && isInlineFunction(unwrapExpr(args[0]))) {
            out.push(...kyselyEb(unwrapExpr(args[0]), entity, ctx));
        }
        else if (args[0]) {
            out.push({ kind: "opaque", reason: "kysely where expression", exprText: args[0].getText() });
        }
    }
    return out;
}
function kyselyEb(fn, entity, ctx) {
    const eb = fn.parameters[0] && ts.isIdentifier(fn.parameters[0].name) ? fn.parameters[0].name.text : undefined;
    const body = ts.isBlock(fn.body) ? undefined : fn.body;
    if (!body || !eb)
        return [{ kind: "opaque", reason: "kysely expression builder" }];
    const parse = (e0) => {
        const e = unwrapExpr(e0);
        if (ts.isCallExpression(e)) {
            const callee = unwrapExpr(e.expression);
            if (ts.isIdentifier(callee) && callee.text === eb && e.arguments.length >= 3) {
                const col = ctx.constString(e.arguments[0]);
                const op = ctx.constString(e.arguments[1]);
                if (col && op)
                    return triplePredicate(entity, col, op, e.arguments[2], ctx);
            }
            if (ts.isPropertyAccessExpression(callee) && dottedName(callee.expression) === eb) {
                const name = callee.name.text;
                const arr = e.arguments[0] ? unwrapExpr(e.arguments[0]) : undefined;
                if ((name === "and" || name === "or") && arr && ts.isArrayLiteralExpression(arr)) {
                    const parts = arr.elements.map((x) => parse(x));
                    return name === "and" ? andAll(parts) : orAll(parts);
                }
                if (name === "not" && e.arguments[0])
                    return negate(parse(e.arguments[0]));
            }
        }
        return { kind: "opaque", reason: "kysely expression", exprText: e.getText() };
    };
    return conjuncts(parse(body));
}
function kyselyLiteralUnion(node) {
    if (!node)
        return undefined;
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeName.text === "Generated" && node.typeArguments?.[0]) {
        return kyselyLiteralUnion(node.typeArguments[0]);
    }
    if (ts.isUnionTypeNode(node)) {
        const vals = [];
        for (const m of node.types) {
            if (ts.isLiteralTypeNode(m) && ts.isStringLiteral(m.literal))
                vals.push(m.literal.text);
            else if (m.kind === ts.SyntaxKind.NullKeyword || m.kind === ts.SyntaxKind.UndefinedKeyword)
                continue;
            else
                return undefined;
        }
        return vals.length >= 2 ? vals : undefined;
    }
    return undefined;
}
function kyselyIsNullable(node) {
    if (!node)
        return false;
    if (ts.isUnionTypeNode(node))
        return node.types.some((m) => m.kind === ts.SyntaxKind.NullKeyword || (ts.isLiteralTypeNode(m) && m.literal.kind === ts.SyntaxKind.NullKeyword));
    return false;
}
/** Collect Kysely table schemas from `Kysely<DbInterface>` / `kysely-codegen` interfaces. */
function collectKyselySchema(ctx) {
    const dbTypeNames = new Set(["DB", "Database", "DbInterface", "KyselyDatabase"]);
    const allFiles = ctx.program.getSourceFiles().filter((sf) => !sf.fileName.includes("/node_modules/") && (sf.fileName.startsWith(ctx.rootDir) || ctx.sourceFiles.includes(sf)));
    // Find type names passed into `Kysely<T>` or `Transaction<T>`.
    for (const sf of allFiles) {
        const scan = (n) => {
            if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && (n.typeName.text === "Kysely" || n.typeName.text === "Transaction") && n.typeArguments?.[0]) {
                const arg = n.typeArguments[0];
                if (ts.isTypeReferenceNode(arg) && ts.isIdentifier(arg.typeName))
                    dbTypeNames.add(arg.typeName.text);
            }
            ts.forEachChild(n, scan);
        };
        scan(sf);
    }
    // Index table interfaces by name (`export interface Users { ... }`).
    const ifaceMap = new Map();
    for (const sf of allFiles) {
        for (const st of sf.statements) {
            if (ts.isInterfaceDeclaration(st)) {
                ifaceMap.set(st.name.text, { file: ctx.rel(sf.fileName), members: st.members });
            }
            else if (ts.isTypeAliasDeclaration(st) && ts.isTypeLiteralNode(st.type)) {
                ifaceMap.set(st.name.text, { file: ctx.rel(sf.fileName), members: st.type.members });
            }
        }
    }
    for (const dbName of dbTypeNames) {
        const dbIface = ifaceMap.get(dbName);
        if (!dbIface)
            continue;
        for (const m of dbIface.members) {
            if (!ts.isPropertySignature(m) || !m.type)
                continue;
            const tableName = m.name.getText().replace(/^["']|["']$/g, "");
            let tableMembers;
            let sourceFile = dbIface.file;
            if (ts.isTypeLiteralNode(m.type)) {
                tableMembers = m.type.members;
            }
            else if (ts.isTypeReferenceNode(m.type) && ts.isIdentifier(m.type.typeName)) {
                const ref = ifaceMap.get(m.type.typeName.text);
                if (ref) {
                    tableMembers = ref.members;
                    sourceFile = ref.file;
                }
            }
            if (!tableMembers)
                continue;
            const ent = ctx.registry.ensure(tableName, "kysely", sourceFile);
            for (const col of tableMembers) {
                if (!ts.isPropertySignature(col))
                    continue;
                const colName = col.name.getText().replace(/^["']|["']$/g, "");
                if (!ent.fields.includes(colName))
                    ent.fields.push(colName);
                if (colName === "id" && !ent.identity.includes("id"))
                    ent.identity.push("id");
                if (col.questionToken || kyselyIsNullable(col.type)) {
                    if (!ent.nullableFields.includes(colName))
                        ent.nullableFields.push(colName);
                }
                const enums = kyselyLiteralUnion(col.type);
                if (enums)
                    ent.enumFields[colName] = enums;
            }
        }
    }
}
export const kyselyAdapter = {
    name: "kysely",
    detect: (ctx) => ctx.importSpecifiers.has("kysely"),
    collectSchema: collectKyselySchema,
    recognize(chain, _call, ctx) {
        // Helper transaction wrappers: `executeTx(this.db, async (trx) => ...)`
        if (chain.rootCall && chain.links.length === 0) {
            const fnName = dottedName(chain.root) ?? "";
            if (/^(executeTx|runInTransaction|withTransaction)$/i.test(fnName.split(".").pop() ?? "") && chain.rootCall.args.length >= 2) {
                const cb = chain.rootCall.args[1];
                if (isInlineFunction(unwrapExpr(cb))) {
                    const key = txDefaultsKey(ctx.dialect, undefined);
                    const d = DIALECT_DEFAULTS[key];
                    ctx.markStoreHandle(chain.rootCall.args[0]);
                    return { kind: "scope", mode: "callback", body: cb, atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, splitAtFirstAwait: ctx.dialect === "sqlite-sync", defaultsKey: key, label: `kysely ${fnName}` };
                }
            }
        }
        const stripped = stripHandlePrefix(chain);
        const first = stripped.links[0];
        if (!first)
            return undefined;
        // db.transaction().setIsolationLevel("serializable").execute(async (trx) => ...)
        if (first.name === "transaction" && (!first.args || first.args.length === 0)) {
            const exec = link(chain, "execute");
            if (!exec?.args?.[0])
                return undefined;
            const iso = normalizeIsolation(ctx.constString(link(chain, "setIsolationLevel")?.args?.[0]));
            const key = txDefaultsKey(ctx.dialect, iso);
            const d = DIALECT_DEFAULTS[key];
            ctx.markStoreHandle(stripped.root);
            return { kind: "scope", mode: "callback", body: exec.args[0], atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, splitAtFirstAwait: ctx.dialect === "sqlite-sync", defaultsKey: key, label: `kysely transaction${iso ? ` (${iso})` : ""}` };
        }
        if (!KYSELY_ROOTS.has(first.name))
            return undefined;
        const entity = kyselyTable(first.args?.[0], ctx);
        if (!entity)
            return undefined;
        ctx.markStoreHandle(stripped.root);
        const names = chain.links.map((l) => l.name);
        const where = kyselyWhere(chain, entity, ctx);
        const returning = names.some((n) => n.startsWith("returning"));
        const throws = names.some((n) => n.endsWith("OrThrow"));
        if (first.name === "selectFrom") {
            const lockMode = names.includes("forUpdate") ? "for_update" : names.includes("forNoKeyUpdate") ? "for_no_key_update" : names.includes("forShare") || names.includes("forKeyShare") ? "for_share" : undefined;
            const select = link(chain, "select");
            const fieldsRead = select?.args?.[0] ? (ctx.ts.isArrayLiteralExpression(unwrapExpr(select.args[0])) ? columnList(select.args[0], ctx) : columnList(select.args[0], ctx)) : undefined;
            return {
                kind: "read",
                entity,
                predicates: where,
                many: !names.some((n) => n.startsWith("executeTakeFirst")),
                ...(lockMode ? { lockMode } : {}),
                ...(fieldsRead && fieldsRead.length ? { fieldsRead } : {}),
            };
        }
        if (first.name === "updateTable") {
            const set = link(chain, "set");
            let fw = { fields: [], opaqueSpreads: [] };
            if (set?.args?.length === 2) {
                const col = ctx.constString(set.args[0]);
                if (col)
                    fw = { fields: [{ path: col, value: ctx.toExpr(set.args[1]) }], opaqueSpreads: [] };
            }
            else if (set?.args?.[0]) {
                const a = unwrapExpr(set.args[0]);
                fw = isInlineFunction(a) && !ts.isBlock(a.body) ? ctx.toFieldWrites(a.body, { entity }) : ctx.toFieldWrites(set.args[0], { entity });
            }
            return { kind: "write", entity, op: "patch", fields: fw.fields, where, onNoMatch: throws ? "throws" : "returns_empty", yieldsAck: true, opaqueSpreads: fw.opaqueSpreads };
        }
        if (first.name === "deleteFrom") {
            return { kind: "write", entity, op: "delete", fields: [], where, onNoMatch: throws ? "throws" : "returns_empty", yieldsAck: true };
        }
        // insertInto / replaceInto
        const values = link(chain, "values");
        const v = values?.args?.[0];
        const ve = v ? resolveConstInitializer(ctx.checker, v) : undefined;
        const fw = v ? (ve && ts.isArrayLiteralExpression(ve) && ve.elements[0] ? ctx.toFieldWrites(ve.elements[0], { entity }) : ctx.toFieldWrites(v, { entity })) : { fields: [], opaqueSpreads: [] };
        const oc = link(chain, "onConflict") ?? link(chain, "onDuplicateKeyUpdate");
        if (oc || first.name === "replaceInto") {
            let target = [];
            let mode = "update";
            let updateFields;
            const cb = oc?.args?.[0] ? unwrapExpr(oc.args[0]) : undefined;
            if (oc?.name === "onDuplicateKeyUpdate" && cb)
                updateFields = ctx.toFieldWrites(cb, { entity }).fields;
            else if (cb && isInlineFunction(cb)) {
                const visit = (n) => {
                    if (ts.isCallExpression(n)) {
                        const nm = calleeName(n);
                        if (nm === "column" || nm === "columns")
                            target = columnList(n.arguments[0], ctx);
                        if (nm === "doNothing")
                            mode = "nothing";
                        if (nm === "doUpdateSet" && n.arguments[0]) {
                            const a = unwrapExpr(n.arguments[0]);
                            updateFields = (isInlineFunction(a) && !ts.isBlock(a.body) ? ctx.toFieldWrites(a.body, { entity }) : ctx.toFieldWrites(n.arguments[0], { entity })).fields;
                        }
                    }
                    ts.forEachChild(n, visit);
                };
                visit(cb);
            }
            return { kind: "write", entity, op: "upsert", fields: [], createFields: fw.fields, onConflict: { target, mode, ...(updateFields ? { updateFields } : {}) }, where: [], onNoMatch: returning ? "returns_empty" : "void", yieldsAck: returning, opaqueSpreads: fw.opaqueSpreads };
        }
        return { kind: "write", entity, op: "insert", fields: fw.fields, where: [], onNoMatch: "void", yieldsAck: returning, opaqueSpreads: fw.opaqueSpreads };
    },
};
// ───────────────────────────── Knex ─────────────────────────────
const KNEX_METHODS = new Set(["where", "andWhere", "whereIn", "whereNotIn", "whereNull", "whereNotNull", "whereNot", "update", "insert", "del", "delete", "first", "select", "increment", "decrement", "forUpdate", "forShare", "forNoKeyUpdate", "onConflict", "merge", "ignore", "returning", "pluck", "count", "upsert"]);
function knexWhere(chain, entity, ctx) {
    const out = [];
    for (const l of chain.links) {
        const args = l.args ?? [];
        switch (l.name) {
            case "where":
            case "andWhere":
                if (args.length === 1 && args[0]) {
                    const a = unwrapExpr(args[0]);
                    if (ts.isObjectLiteralExpression(resolveConstInitializer(ctx.checker, a)))
                        out.push(...objectEqualities(entity, a, ctx));
                    else
                        out.push({ kind: "opaque", reason: "knex where callback", exprText: a.getText() });
                }
                else if (args.length === 2) {
                    const col = ctx.constString(args[0]);
                    if (col)
                        out.push(triplePredicate(entity, col, "=", args[1], ctx));
                }
                else if (args.length >= 3) {
                    const col = ctx.constString(args[0]);
                    const op = ctx.constString(args[1]);
                    if (col && op)
                        out.push(triplePredicate(entity, col, op, args[2], ctx));
                }
                break;
            case "whereNot":
                if (args.length === 2) {
                    const col = ctx.constString(args[0]);
                    if (col)
                        out.push(triplePredicate(entity, col, "!=", args[1], ctx));
                }
                break;
            case "whereIn":
            case "whereNotIn": {
                const col = ctx.constString(args[0]);
                if (col)
                    out.push(triplePredicate(entity, col, l.name === "whereIn" ? "in" : "not in", args[1], ctx));
                break;
            }
            case "whereNull":
            case "whereNotNull": {
                const col = ctx.constString(args[0]);
                if (col)
                    out.push({ kind: "binary", op: l.name === "whereNull" ? "===" : "!==", left: { kind: "field", path: col.split(".").pop(), entity }, right: { kind: "null" } });
                break;
            }
            default:
                break;
        }
    }
    return out;
}
export const knexAdapter = {
    name: "knex",
    detect: (ctx) => ctx.importSpecifiers.has("knex"),
    recognize(chain, _call, ctx) {
        // Helper transaction wrappers: `transaction(this.knex, async (trx) => ...)` (Directus)
        if (chain.rootCall && chain.links.length === 0) {
            const fnName = (dottedName(chain.root) ?? "").split(".").pop() ?? "";
            if (/^(transaction|withTransaction|runInTransaction)$/i.test(fnName) && chain.rootCall.args.length >= 2 && isHandleLike(chain.rootCall.args[0], ctx) && isInlineFunction(unwrapExpr(chain.rootCall.args[1]))) {
                const key = txDefaultsKey(ctx.dialect, undefined);
                const d = DIALECT_DEFAULTS[key];
                ctx.markStoreHandle(chain.rootCall.args[0]);
                return { kind: "scope", mode: "callback", body: chain.rootCall.args[1], atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, defaultsKey: key, label: `knex ${fnName}` };
            }
        }
        const stripped = stripHandlePrefix(chain);
        const sNames = stripped.links.map((l) => l.name);
        const names = chain.links.map((l) => l.name);
        // knex.transaction(async (trx) => ...) and this.knex.transaction(async (trx) => ...)
        if (!chain.rootCall && sNames[0] === "transaction" && stripped.links[0].args?.[0] && isInlineFunction(unwrapExpr(stripped.links[0].args[0]))) {
            const rootName = dottedName(stripped.root) ?? "";
            if (!/knex|db|trx/i.test(rootName) && !/Knex/.test(ctx.typeText(stripped.root)))
                return undefined;
            const cfg = stripped.links[0].args[1];
            const iso = normalizeIsolation(ctx.constString(cfg ? objectProp(ctx.checker, cfg, "isolationLevel") : undefined));
            const key = txDefaultsKey(ctx.dialect, iso);
            const d = DIALECT_DEFAULTS[key];
            ctx.markStoreHandle(stripped.root);
            return { kind: "scope", mode: "callback", body: stripped.links[0].args[0], atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, defaultsKey: key, label: `knex transaction${iso ? ` (${iso})` : ""}` };
        }
        let table;
        if (chain.rootCall && chain.rootCall.args[0]) {
            const rootName = dottedName(chain.root) ?? "";
            if (!/(^|\.)(knex|trx|db|tx|k|database|writer|reader)$/i.test(rootName) && !/Knex/.test(ctx.typeText(chain.root)))
                return undefined;
            table = ctx.constString(chain.rootCall.args[0]);
        }
        else {
            const fromLink = chain.links.find((l) => l.name === "from" || l.name === "table" || l.name === "into");
            const rootName = dottedName(chain.root) ?? "";
            if (fromLink && /(^|\.)(knex|trx|db|tx|database)$/i.test(rootName)) {
                table = ctx.constString(fromLink.args?.[0]);
            }
            else {
                // Class-based Knex repos: `this.db(TABLE).where(...).update(...)` or `this.knex(TABLE).del()`.
                const dbLink = chain.links.find((l) => /^(knex|trx|db|tx|database)$/i.test(l.name) && l.args?.length === 1);
                if (dbLink)
                    table = ctx.constString(dbLink.args[0]);
            }
        }
        if (!table || !names.some((n) => KNEX_METHODS.has(n)))
            return undefined;
        const entity = ctx.registry.lookup(table)?.name ?? table;
        ctx.markStoreHandle(chain.root);
        const where = knexWhere(chain, entity, ctx);
        const returning = names.includes("returning");
        const lockMode = names.includes("forUpdate") ? "for_update" : names.includes("forNoKeyUpdate") ? "for_no_key_update" : names.includes("forShare") ? "for_share" : undefined;
        const upd = link(chain, "update");
        if (upd) {
            let fw = { fields: [], opaqueSpreads: [] };
            if (upd.args?.length === 2) {
                const col = ctx.constString(upd.args[0]);
                if (col)
                    fw = { fields: [{ path: col, value: ctx.toExpr(upd.args[1]) }], opaqueSpreads: [] };
            }
            else if (upd.args?.[0])
                fw = ctx.toFieldWrites(upd.args[0], { entity });
            return { kind: "write", entity, op: "patch", fields: fw.fields, where, onNoMatch: "returns_empty", yieldsAck: true, opaqueSpreads: fw.opaqueSpreads };
        }
        const inc = link(chain, "increment") ?? link(chain, "decrement");
        if (inc) {
            const col = ctx.constString(inc.args?.[0]);
            const amount = inc.args?.[1] ? ctx.toExpr(inc.args[1]) : { kind: "literal", value: 1 };
            if (!col)
                return undefined;
            return {
                kind: "write",
                entity,
                op: "patch",
                fields: [{ path: col, value: { kind: "binary", op: inc.name === "increment" ? "+" : "-", left: { kind: "field", path: col, entity }, right: amount }, atomicSqlExpr: true }],
                where,
                onNoMatch: "returns_empty",
                yieldsAck: true,
            };
        }
        if (names.includes("del") || names.includes("delete")) {
            return { kind: "write", entity, op: "delete", fields: [], where, onNoMatch: "returns_empty", yieldsAck: true };
        }
        const ins = link(chain, "insert") ?? link(chain, "upsert");
        if (ins) {
            const v = ins.args?.[0];
            const ve = v ? resolveConstInitializer(ctx.checker, v) : undefined;
            const fw = v ? (ve && ts.isArrayLiteralExpression(ve) && ve.elements[0] ? ctx.toFieldWrites(ve.elements[0], { entity }) : ctx.toFieldWrites(v, { entity })) : { fields: [], opaqueSpreads: [] };
            const oc = link(chain, "onConflict");
            if (oc || ins.name === "upsert") {
                const target = oc ? columnList(oc.args?.[0], ctx) : [];
                const merge = link(chain, "merge");
                const mode = names.includes("ignore") ? "nothing" : "update";
                const updateFields = merge?.args?.[0] && !ts.isArrayLiteralExpression(unwrapExpr(merge.args[0])) ? ctx.toFieldWrites(merge.args[0], { entity }).fields : undefined;
                return { kind: "write", entity, op: "upsert", fields: [], createFields: fw.fields, onConflict: { target, mode, ...(updateFields ? { updateFields } : {}) }, where: [], onNoMatch: "void", yieldsAck: returning, opaqueSpreads: fw.opaqueSpreads };
            }
            return { kind: "write", entity, op: "insert", fields: fw.fields, where: [], onNoMatch: "void", yieldsAck: returning, opaqueSpreads: fw.opaqueSpreads };
        }
        if (names.includes("first") || names.includes("select") || names.includes("pluck") || names.includes("count") || lockMode || names.some((n) => n.startsWith("where"))) {
            const sel = link(chain, "select");
            const fieldsRead = sel?.args?.length ? sel.args.map((a) => ctx.constString(a)).filter((x) => !!x) : undefined;
            return {
                kind: "read",
                entity,
                predicates: where,
                many: !names.includes("first"),
                ...(lockMode ? { lockMode } : {}),
                ...(fieldsRead && fieldsRead.length ? { fieldsRead } : {}),
                ...(names.includes("count") ? { existenceCheck: true } : {}),
            };
        }
        return undefined;
    },
};
/** Schema-level expression parser (partial index `where`) without a function environment. */
export function schemaPredicate(node, entity, checker, registry) {
    const e = unwrapExpr(node);
    const columnRef = (x) => {
        const u = unwrapExpr(x);
        if (ts.isPropertyAccessExpression(u))
            return { kind: "field", path: u.name.text, entity };
        return undefined;
    };
    const valueRef = (x) => {
        const lv = literalValue(resolveConstInitializer(checker, x));
        if (lv === NOT_LITERAL)
            return columnRef(x) ?? { kind: "opaque", reason: "non-literal partial index value", exprText: x.getText() };
        if (lv === null)
            return { kind: "null" };
        if (lv === undefined)
            return { kind: "absent" };
        return { kind: "literal", value: lv };
    };
    if (ts.isTaggedTemplateExpression(e)) {
        const t = e.template;
        let text = ts.isNoSubstitutionTemplateLiteral(t) ? t.text : t.head.text;
        if (ts.isTemplateExpression(t)) {
            for (const span of t.templateSpans) {
                const col = columnRef(span.expression);
                text += col && col.kind === "field" ? `"${col.path}"` : `'?'`;
                text += span.literal.text;
            }
        }
        const parsed = parseSql({ text: `SELECT * FROM __t WHERE ${text}`, params: [] }, () => entity);
        if (parsed && parsed.where.length) {
            const remapped = remapColumns(parsed, registry);
            return andAll(remapped.where);
        }
        return { kind: "opaque", reason: "partial index sql", exprText: e.getText() };
    }
    if (ts.isCallExpression(e)) {
        const name = calleeName(e) ?? "";
        if (name in CMP && e.arguments.length === 2) {
            return { kind: "binary", op: CMP[name], left: columnRef(e.arguments[0]) ?? valueRef(e.arguments[0]), right: valueRef(e.arguments[1]) };
        }
        if (name === "and")
            return andAll(e.arguments.map((a) => schemaPredicate(a, entity, checker, registry)));
        if (name === "or")
            return orAll(e.arguments.map((a) => schemaPredicate(a, entity, checker, registry)));
        if ((name === "isNull" || name === "isNotNull") && e.arguments[0]) {
            return { kind: "binary", op: name === "isNull" ? "===" : "!==", left: columnRef(e.arguments[0]) ?? valueRef(e.arguments[0]), right: { kind: "null" } };
        }
    }
    return { kind: "opaque", reason: "partial index predicate", exprText: e.getText() };
}
//# sourceMappingURL=sql-builder.js.map