/**
 * Convex adapter: `defineSchema`/`defineTable`/validators, `MutationCtx`/`QueryCtx`/`ActionCtx`
 * receiver detection, `Id<"table">` entity resolution, `ctx.db.get/query/insert/patch/replace/delete`,
 * `ctx.runQuery`/`runMutation`/`runAction`, `ctx.scheduler.runAfter/runAt`, and `ctx.storage`.
 *
 * ZERO runtime dependency on `convex`.
 */
import ts from "typescript";
import { calleeName, dottedName, isInlineFunction, resolveConstInitializer, unwrapExpr } from "../extract/ast.js";
import { andAll, conjuncts, negate, orAll } from "../extract/values.js";
// ───────────────────────────── Schema ─────────────────────────────
const MAX_VALIDATOR_DEPTH = 12;
function resolveValidator(node, ctx) {
    return resolveConstInitializer(ctx.checker, node, 8);
}
function validatorCall(node, ctx) {
    const e = resolveValidator(node, ctx);
    if (!ts.isCallExpression(e))
        return undefined;
    const callee = unwrapExpr(e.expression);
    // v.string(), v.union(...), etc. — also `v.optional(...)` chains like `v.string().optional` don't exist in Convex.
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : undefined;
    return name ? { name, args: e.arguments } : undefined;
}
function literalsOfUnion(args, ctx) {
    const values = [];
    let nullable = false;
    for (const a of args) {
        const c = validatorCall(a, ctx);
        if (!c)
            return undefined;
        if (c.name === "literal" && c.args[0]) {
            const lit = resolveValidator(c.args[0], ctx);
            if (ts.isStringLiteralLike(lit))
                values.push(lit.text);
            else if (ts.isNumericLiteral(lit))
                values.push(lit.text);
            else if (lit.kind === ts.SyntaxKind.TrueKeyword)
                values.push("true");
            else if (lit.kind === ts.SyntaxKind.FalseKeyword)
                values.push("false");
            else
                return undefined;
        }
        else if (c.name === "null") {
            nullable = true;
        }
        else if (c.name === "union") {
            const inner = literalsOfUnion(c.args, ctx);
            if (!inner)
                return undefined;
            values.push(...inner.values);
            nullable ||= inner.nullable;
        }
        else
            return undefined;
    }
    return { values, nullable };
}
function walkValidator(ent, path, node, ctx, optional, depth) {
    if (depth > MAX_VALIDATOR_DEPTH)
        return;
    const c = validatorCall(node, ctx);
    ent.fields.push(path);
    if (optional)
        ent.nullableFields.push(path);
    if (!c)
        return;
    switch (c.name) {
        case "optional":
            if (c.args[0]) {
                ent.fields.pop();
                if (optional)
                    ent.nullableFields.pop();
                walkValidator(ent, path, c.args[0], ctx, true, depth + 1);
            }
            return;
        case "id": {
            const table = c.args[0] ? resolveValidator(c.args[0], ctx) : undefined;
            if (table && ts.isStringLiteralLike(table))
                ent.references.push({ field: path, targetEntity: table.text, enforced: false });
            return;
        }
        case "literal":
        case "union": {
            const lits = literalsOfUnion(c.name === "literal" ? [node] : c.args, ctx);
            if (lits && lits.values.length)
                ent.enumFields[path] = lits.values;
            if (lits?.nullable)
                ent.nullableFields.push(path);
            if (!lits && c.name === "union") {
                // Union of objects etc.: record nested object keys of each member (dotted paths stay opaque).
                const keys = new Set();
                for (const a of c.args) {
                    const ac = validatorCall(a, ctx);
                    if (ac?.name === "null")
                        ent.nullableFields.push(path);
                    if (ac?.name === "object" && ac.args[0]) {
                        const obj = resolveValidator(ac.args[0], ctx);
                        if (ts.isObjectLiteralExpression(obj))
                            for (const p of obj.properties)
                                if (p.name)
                                    keys.add(p.name.getText());
                    }
                }
                if (keys.size)
                    ent.objectFields[path] = [...keys].sort();
            }
            return;
        }
        case "null":
            ent.nullableFields.push(path);
            return;
        case "object": {
            const obj = c.args[0] ? resolveValidator(c.args[0], ctx) : undefined;
            if (!obj || !ts.isObjectLiteralExpression(obj))
                return;
            const keys = [];
            for (const p of obj.properties) {
                if (ts.isPropertyAssignment(p)) {
                    const k = p.name.getText().replace(/^["']|["']$/g, "");
                    keys.push(k);
                    walkValidator(ent, `${path}.${k}`, p.initializer, ctx, false, depth + 1);
                }
                else if (ts.isShorthandPropertyAssignment(p)) {
                    keys.push(p.name.text);
                    walkValidator(ent, `${path}.${p.name.text}`, p.name, ctx, false, depth + 1);
                }
                else if (ts.isSpreadAssignment(p)) {
                    const inner = resolveValidator(p.expression, ctx);
                    if (ts.isObjectLiteralExpression(inner)) {
                        for (const ip of inner.properties) {
                            if (!ts.isPropertyAssignment(ip))
                                continue;
                            const k = ip.name.getText();
                            keys.push(k);
                            walkValidator(ent, `${path}.${k}`, ip.initializer, ctx, false, depth + 1);
                        }
                    }
                }
            }
            ent.objectFields[path] = keys;
            return;
        }
        default:
            return;
    }
}
function collectTableFields(ent, fieldsNode, ctx) {
    let obj = resolveValidator(fieldsNode, ctx);
    const c = validatorCall(obj, ctx);
    if (c?.name === "object" && c.args[0])
        obj = resolveValidator(c.args[0], ctx);
    if (c?.name === "union") {
        // Union-typed table (`defineTable(v.union(v.object(...), v.object(...)))`): fields of all members.
        for (const a of c.args)
            collectTableFields(ent, a, ctx);
        return;
    }
    if (!ts.isObjectLiteralExpression(obj))
        return;
    for (const p of obj.properties) {
        if (ts.isPropertyAssignment(p)) {
            const k = p.name.getText().replace(/^["']|["']$/g, "");
            walkValidator(ent, k, p.initializer, ctx, false, 0);
        }
        else if (ts.isShorthandPropertyAssignment(p)) {
            walkValidator(ent, p.name.text, p.name, ctx, false, 0);
        }
        else if (ts.isSpreadAssignment(p)) {
            collectTableFields(ent, p.expression, ctx);
        }
    }
}
function collectConvexSchema(ctx) {
    for (const sf of ctx.sourceFiles) {
        const visit = (n) => {
            if (ts.isCallExpression(n) && calleeName(n) === "defineSchema" && n.arguments[0]) {
                const obj = resolveConstInitializer(ctx.checker, n.arguments[0]);
                if (ts.isObjectLiteralExpression(obj)) {
                    for (const p of obj.properties) {
                        if (!ts.isPropertyAssignment(p))
                            continue;
                        const table = p.name.getText().replace(/^["']|["']$/g, "");
                        // defineTable(fields).index(...)...
                        let cur = unwrapExpr(p.initializer);
                        while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(unwrapExpr(cur.expression)) && calleeName(cur) !== "defineTable") {
                            cur = unwrapExpr(unwrapExpr(cur.expression).expression);
                        }
                        cur = resolveConstInitializer(ctx.checker, cur);
                        while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(unwrapExpr(cur.expression)) && calleeName(cur) !== "defineTable") {
                            cur = unwrapExpr(unwrapExpr(cur.expression).expression);
                        }
                        if (!ts.isCallExpression(cur) || calleeName(cur) !== "defineTable" || !cur.arguments[0])
                            continue;
                        const ent = ctx.registry.ensure(table, "convex", ctx.rel(sf.fileName));
                        ent.identity = ["_id"];
                        ent.fields.push("_id", "_creationTime");
                        collectTableFields(ent, cur.arguments[0], ctx);
                        ent.fields = [...new Set(ent.fields)];
                    }
                }
                return;
            }
            ts.forEachChild(n, visit);
        };
        visit(sf);
    }
}
// ───────────────────────────── Ops ─────────────────────────────
const PLURALS = (s) => [s, `${s}s`, `${s}es`, s.replace(/y$/, "ies")];
/** Entity of a Convex document id expression (`Id<"applications">`, `v.id(...)` args, name heuristics). */
export function convexIdEntity(id, ctx) {
    const t = ctx.typeText(id);
    const m = /\b(?:Generic)?Id<"([^"]+)">/.exec(t);
    if (m)
        return m[1];
    // `doc._id` where doc is a known read row: `field` exprs carry the entity.
    const expr = ctx.toExpr(id);
    if (expr.kind === "field" && expr.entity && (expr.path === "_id" || expr.path.endsWith("._id")))
        return expr.entity;
    if (expr.kind === "field" && expr.entity) {
        const ent = ctx.registry.lookup(expr.entity);
        const ref = ent?.references.find((r) => r.field === expr.path);
        if (ref)
            return ref.targetEntity;
    }
    // Convex `args: { id: v.id("table") }` validator of the enclosing function.
    const fromArgs = argsValidatorTable(id, ctx);
    if (fromArgs)
        return fromArgs;
    // Name heuristic: `applicationId` → `applications`.
    const name = dottedName(id)?.split(".").pop() ?? "";
    const base = name.replace(/Id$|_id$/, "");
    if (base && base !== name) {
        for (const cand of PLURALS(base)) {
            const ent = ctx.registry.lookup(cand);
            if (ent && ent.adapter === "convex")
                return ent.name;
        }
    }
    return undefined;
}
/** Resolves `id` (a handler param) through the wrapper's `args: { id: v.id("t") }` validator. */
function argsValidatorTable(id, ctx) {
    const e = unwrapExpr(id);
    let key;
    let decl;
    if (ts.isIdentifier(e)) {
        try {
            const sym = ctx.checker.getSymbolAtLocation(e);
            decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        }
        catch {
            decl = undefined;
        }
        if (decl && ts.isBindingElement(decl))
            key = (decl.propertyName ?? decl.name).getText();
    }
    else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrapExpr(e.expression))) {
        key = e.name.text;
        try {
            const sym = ctx.checker.getSymbolAtLocation(unwrapExpr(e.expression));
            decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        }
        catch {
            decl = undefined;
        }
    }
    if (!decl || !key)
        return undefined;
    let cur = decl;
    while (cur && !ts.isParameter(cur))
        cur = cur.parent;
    const fn = cur?.parent;
    const prop = fn?.parent;
    const obj = prop?.parent;
    if (!fn || !prop || !obj || !ts.isPropertyAssignment(prop) || !ts.isObjectLiteralExpression(obj))
        return undefined;
    const args = obj.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "args");
    const argsObj = args ? resolveConstInitializer(ctx.checker, args.initializer) : undefined;
    if (!argsObj || !ts.isObjectLiteralExpression(argsObj))
        return undefined;
    const field = argsObj.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === key);
    let v = field ? unwrapExpr(field.initializer) : undefined;
    // v.optional(v.id("t"))
    while (v && ts.isCallExpression(v) && calleeName(v) === "optional" && v.arguments[0])
        v = unwrapExpr(v.arguments[0]);
    if (v && ts.isCallExpression(v) && calleeName(v) === "id") {
        const t = ctx.constString(v.arguments[0]);
        if (t)
            return ctx.registry.lookup(t)?.name ?? t;
    }
    return undefined;
}
function idEquals(entity, id, ctx) {
    return [{ kind: "binary", op: "===", left: { kind: "field", path: "_id", entity }, right: ctx.toExpr(id) }];
}
/** `q.eq("field", x).gt("n", 1)` index-range builder → conjuncts. */
function indexRange(fn, entity, ctx) {
    if (!fn)
        return [];
    const f = unwrapExpr(fn);
    if (!isInlineFunction(f) || ts.isBlock(f.body))
        return [];
    const out = [];
    let cur = unwrapExpr(f.body);
    const ops = { eq: "===", lt: "<", lte: "<=", gt: ">", gte: ">=" };
    while (ts.isCallExpression(cur)) {
        const callee = unwrapExpr(cur.expression);
        if (!ts.isPropertyAccessExpression(callee))
            break;
        const op = ops[callee.name.text];
        const field = ctx.constString(cur.arguments[0]);
        if (op && field && cur.arguments[1])
            out.unshift({ kind: "binary", op, left: { kind: "field", path: field, entity }, right: ctx.toExpr(cur.arguments[1]) });
        cur = unwrapExpr(callee.expression);
    }
    return out;
}
/** `q.eq(q.field("status"), "x")`, `q.and(...)`, `q.or(...)`, `q.not(...)` → Expr. */
function filterExpr(fn, entity, ctx) {
    if (!fn)
        return [];
    const f = unwrapExpr(fn);
    if (!isInlineFunction(f) || ts.isBlock(f.body))
        return [{ kind: "opaque", reason: "convex filter", exprText: fn.getText() }];
    const q = f.parameters[0] && ts.isIdentifier(f.parameters[0].name) ? f.parameters[0].name.text : "q";
    const bin = { eq: "===", neq: "!==", lt: "<", lte: "<=", gt: ">", gte: ">=", add: "+", sub: "-", mul: "*", div: "/" };
    const parse = (e0) => {
        const e = unwrapExpr(e0);
        if (ts.isCallExpression(e)) {
            const callee = unwrapExpr(e.expression);
            if (ts.isPropertyAccessExpression(callee) && dottedName(callee.expression) === q) {
                const name = callee.name.text;
                if (name === "field") {
                    const path = ctx.constString(e.arguments[0]);
                    return path ? { kind: "field", path, entity } : { kind: "opaque", reason: "dynamic q.field" };
                }
                if (name in bin && e.arguments.length === 2)
                    return { kind: "binary", op: bin[name], left: parse(e.arguments[0]), right: parse(e.arguments[1]) };
                if (name === "and")
                    return andAll(e.arguments.map(parse));
                if (name === "or")
                    return orAll(e.arguments.map(parse));
                if (name === "not" && e.arguments[0])
                    return negate(parse(e.arguments[0]));
            }
        }
        return ctx.toExpr(e);
    };
    return conjuncts(parse(f.body));
}
function tableOrIdArgs(args, ctx, extra) {
    // New API: `ctx.db.get("table", id)` / `patch("table", id, value)`; legacy: `get(id)` / `patch(id, value)`.
    if (args.length >= 1 + extra + 1) {
        const t = ctx.constString(args[0]);
        if (t && ctx.registry.lookup(t))
            return { entity: ctx.registry.lookup(t).name, id: args[1], rest: args.slice(2) };
    }
    const id = args[0];
    return { entity: id ? convexIdEntity(id, ctx) : undefined, id, rest: args.slice(1) };
}
function isDbRoot(chain, ctx) {
    // Returns index of the db method link, or -1.
    const links = chain.links;
    if (links[0]?.name === "db" && !links[0].args && links[1]?.args)
        return 1;
    const rootName = dottedName(chain.root) ?? "";
    if (/(^|\.)db$/.test(rootName) && links[0]?.args && (ctx.convexCtx !== "none" || /Database(Writer|Reader)/.test(ctx.typeText(chain.root))))
        return 0;
    return -1;
}
function isCtxRoot(chain, ctx) {
    if (ctx.convexCtx !== "none")
        return true;
    return /(Mutation|Query|Action)Ctx/.test(ctx.typeText(chain.root));
}
function replaceAbsentFill(fields, entity, ctx) {
    const ent = ctx.registry.lookup(entity);
    if (!ent)
        return fields;
    const top = new Set(ent.fields.filter((f) => !f.includes(".") && f !== "_id" && f !== "_creationTime"));
    const written = new Set(fields.map((f) => f.path.split(".")[0]));
    const out = [...fields];
    for (const f of [...top].sort())
        if (!written.has(f) && !written.has("*"))
            out.push({ path: f, value: { kind: "absent" } });
    return out;
}
export const convexAdapter = {
    name: "convex",
    detect: (ctx) => [...ctx.importSpecifiers].some((s) => s === "convex/server" || s === "convex/values" || s.endsWith("_generated/server") || s.endsWith("_generated/api")),
    dialect: () => "convex",
    collectSchema: collectConvexSchema,
    recognize(chain, _call, ctx) {
        const links = chain.links;
        const dbIdx = isDbRoot(chain, ctx);
        if (dbIdx >= 0) {
            const m = links[dbIdx];
            const args = m.args ?? [];
            ctx.markStoreHandle(chain.root);
            switch (m.name) {
                case "get": {
                    const { entity, id } = tableOrIdArgs(args, ctx, 0);
                    if (!entity || !id)
                        return { kind: "escape", reason: `ctx.db.get with unresolved table: ${chain.top.getText().slice(0, 80)}`, entities: "all" };
                    const preds = idEquals(entity, id, ctx);
                    return { kind: "read", entity, predicates: preds, identityPredicates: preds, many: false };
                }
                case "query": {
                    const table = ctx.constString(args[0]);
                    if (!table)
                        return { kind: "escape", reason: "ctx.db.query with dynamic table", entities: "all" };
                    const entity = ctx.registry.lookup(table)?.name ?? table;
                    const preds = [];
                    for (const l of links.slice(dbIdx + 1)) {
                        if (l.name === "withIndex" || l.name === "withSearchIndex")
                            preds.push(...indexRange(l.args?.[1], entity, ctx));
                        if (l.name === "filter")
                            preds.push(...filterExpr(l.args?.[0], entity, ctx));
                    }
                    const last = links[links.length - 1]?.name ?? "";
                    const single = last === "first" || last === "unique";
                    return { kind: "read", entity, predicates: preds, many: !single };
                }
                case "insert": {
                    const table = ctx.constString(args[0]);
                    if (!table || !args[1])
                        return { kind: "escape", reason: "ctx.db.insert with dynamic table", entities: "all" };
                    const entity = ctx.registry.lookup(table)?.name ?? table;
                    const fw = ctx.toFieldWrites(args[1], { nested: "object", entity });
                    return { kind: "write", entity, op: "insert", fields: fw.fields, where: [], onNoMatch: "void", yieldsAck: false, opaqueSpreads: fw.opaqueSpreads };
                }
                case "patch":
                case "replace": {
                    const { entity, id, rest } = tableOrIdArgs(args, ctx, 1);
                    if (!entity || !id)
                        return { kind: "escape", reason: `ctx.db.${m.name} with unresolved table`, entities: "all" };
                    const value = rest[0];
                    const fw = value ? ctx.toFieldWrites(value, { nested: "object", shallowReplace: true, entity }) : { fields: [], opaqueSpreads: [] };
                    const fields = m.name === "replace" ? replaceAbsentFill(fw.fields, entity, ctx) : fw.fields;
                    return {
                        kind: "write",
                        entity,
                        op: m.name,
                        fields,
                        where: [],
                        identityPredicates: idEquals(entity, id, ctx),
                        onNoMatch: "throws",
                        yieldsAck: false,
                        opaqueSpreads: fw.opaqueSpreads,
                    };
                }
                case "delete": {
                    const { entity, id } = tableOrIdArgs(args, ctx, 0);
                    if (!entity || !id)
                        return { kind: "escape", reason: "ctx.db.delete with unresolved table", entities: "all" };
                    return { kind: "write", entity, op: "delete", fields: [], where: [], identityPredicates: idEquals(entity, id, ctx), onNoMatch: "throws", yieldsAck: false };
                }
                default:
                    return undefined;
            }
        }
        if (!isCtxRoot(chain, ctx))
            return undefined;
        const first = links[0];
        if (!first)
            return undefined;
        const inMutation = ctx.convexCtx === "mutation" || ctx.convexCtx === "query";
        if ((first.name === "runQuery" || first.name === "runMutation" || first.name === "runAction") && first.args?.[0]) {
            const ref = first.args[0];
            const callee = ctx.convexFunctionId(ref) ?? ref.getText();
            ctx.markStoreHandle(chain.root);
            return {
                kind: "invoke",
                callee,
                sharesScopeWithCaller: inMutation && first.name !== "runAction",
                enqueue: "none",
                args: first.args.slice(1),
            };
        }
        if (first.name === "scheduler" && links[1] && (links[1].name === "runAfter" || links[1].name === "runAt") && links[1].args?.[1]) {
            const ref = links[1].args[1];
            return {
                kind: "invoke",
                callee: ctx.convexFunctionId(ref) ?? ref.getText(),
                sharesScopeWithCaller: false,
                enqueue: inMutation ? "transactional" : "immediate",
                args: links[1].args.slice(2),
            };
        }
        if (first.name === "storage" && links[1]?.args) {
            const op = links[1].name;
            const effect = op === "get" || op === "getUrl" || op === "getMetadata" ? "read" : op === "store" || op === "delete" || op === "generateUploadUrl" ? "write" : "unknown";
            return { kind: "external", externalKind: "storage", effect, label: `ctx.storage.${op}` };
        }
        if (first.name === "vectorSearch" && first.args?.[0]) {
            const table = ctx.constString(first.args[0]);
            if (table)
                return { kind: "read", entity: ctx.registry.lookup(table)?.name ?? table, predicates: [], many: true };
        }
        return undefined;
    },
};
//# sourceMappingURL=convex.js.map