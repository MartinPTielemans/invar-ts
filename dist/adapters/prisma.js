/**
 * Prisma adapter: `prisma/schema.prisma` reader + Prisma Client call recognition.
 *
 * ZERO runtime dependency on `@prisma/client` — the schema is parsed as text and client calls are
 * recognized syntactically (`prisma.<model>.<method>(...)`, `$transaction`, `$queryRaw`).
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { dottedName, isInlineFunction, objectProp, resolveConstInitializer, unwrapExpr } from "../extract/ast.js";
import { andAll, negate, orAll } from "../extract/values.js";
import { DIALECT_DEFAULTS, normalizeIsolation, txDefaultsKey, } from "./types.js";
function stripComments(text) {
    return text.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
}
export function parsePrismaSchema(text) {
    const src = stripComments(text);
    const models = [];
    const enums = {};
    let provider;
    let relationMode;
    const blockRe = /\b(model|enum|datasource|view|type)\s+(\w+)\s*\{([^}]*)\}/g;
    let m;
    while ((m = blockRe.exec(src))) {
        const [, kind, name, body] = m;
        const lines = body.split("\n").map((l) => l.trim()).filter(Boolean);
        if (kind === "datasource") {
            for (const l of lines) {
                const pm = /^provider\s*=\s*"([^"]+)"/.exec(l);
                if (pm)
                    provider = pm[1];
                const rm = /^relationMode\s*=\s*"([^"]+)"/.exec(l);
                if (rm)
                    relationMode = rm[1];
            }
            continue;
        }
        if (kind === "enum") {
            enums[name] = body
                .replace(/@@\w+\([^)]*\)/g, " ")
                .replace(/@\w+\([^)]*\)/g, " ")
                .split(/\s+/)
                .filter((t) => /^\w+$/.test(t));
            continue;
        }
        if (kind !== "model" && kind !== "view")
            continue;
        const fields = [];
        const blockAttributes = [];
        for (const l of lines) {
            if (l.startsWith("@@")) {
                blockAttributes.push(l);
                continue;
            }
            const fm = /^(\w+)\s+(\w+)(\[\])?(\?)?\s*(.*)$/.exec(l);
            if (!fm)
                continue;
            fields.push({ name: fm[1], type: fm[2], list: !!fm[3], optional: !!fm[4], attributes: fm[5] ?? "" });
        }
        models.push({ name: name, fields, blockAttributes });
    }
    return { provider, relationMode, models, enums };
}
function listArg(attr, key) {
    const re = key ? new RegExp(`${key}\\s*:\\s*\\[([^\\]]*)\\]`) : /\(\s*(?:fields\s*:\s*)?\[([^\]]*)\]/;
    const m = re.exec(attr);
    if (!m)
        return [];
    return m[1].split(",").map((s) => s.trim().replace(/\(.*$/, "")).filter(Boolean);
}
function findSchemaFiles(ctx) {
    const candidates = ["prisma/schema.prisma", "schema.prisma"];
    const seen = new Set();
    const out = [];
    const addRel = (rel) => {
        if (seen.has(rel))
            return;
        const text = ctx.readFile(rel);
        if (text !== undefined) {
            seen.add(rel);
            out.push({ label: rel, text });
        }
    };
    for (const c of candidates)
        addRel(c);
    for (const f of ctx.listFiles("prisma"))
        if (f.endsWith(".prisma"))
            addRel(f);
    try {
        const pkg = JSON.parse(ctx.readFile("package.json") ?? "{}");
        if (pkg.prisma?.schema) {
            const p = pkg.prisma.schema.replace(/^\.\//, "");
            if (p.endsWith(".prisma"))
                addRel(p);
            else
                for (const f of ctx.listFiles(p))
                    if (f.endsWith(".prisma"))
                        addRel(f);
        }
    }
    catch {
        /* ignore */
    }
    // Monorepo fallback: when scanning a sub-package (e.g. `packages/lib` or `apps/web`),
    // look for sibling/parent workspace `schema.prisma` (e.g. `packages/prisma/schema.prisma`).
    if (out.length === 0 && fs.existsSync(ctx.rootDir)) {
        const addAbs = (abs) => {
            const norm = path.resolve(abs);
            if (seen.has(norm))
                return;
            try {
                if (fs.statSync(norm).isFile()) {
                    seen.add(norm);
                    out.push({ label: path.relative(ctx.rootDir, norm).replace(/\\/g, "/"), text: fs.readFileSync(norm, "utf8") });
                }
            }
            catch {
                /* ignore */
            }
        };
        const parent = path.dirname(ctx.rootDir);
        const grand = path.dirname(parent);
        for (const rel of [
            "../prisma/schema.prisma",
            "../db/prisma/schema.prisma",
            "../database/prisma/schema.prisma",
            "../../prisma/schema.prisma",
            "../../packages/prisma/schema.prisma",
            "../../packages/db/prisma/schema.prisma",
            "../../packages/database/prisma/schema.prisma",
        ]) {
            addAbs(path.resolve(ctx.rootDir, rel));
        }
        if (out.length === 0 && /^(packages|apps|libs|services)$/.test(path.basename(parent))) {
            try {
                for (const e of fs.readdirSync(parent, { withFileTypes: true })) {
                    if (!e.isDirectory() || !/prisma|db|database/i.test(e.name))
                        continue;
                    addAbs(path.join(parent, e.name, "schema.prisma"));
                    addAbs(path.join(parent, e.name, "prisma", "schema.prisma"));
                }
            }
            catch {
                /* ignore */
            }
        }
        if (out.length === 0 && fs.existsSync(path.join(grand, "packages"))) {
            try {
                for (const e of fs.readdirSync(path.join(grand, "packages"), { withFileTypes: true })) {
                    if (!e.isDirectory() || !/prisma|db|database/i.test(e.name))
                        continue;
                    addAbs(path.join(grand, "packages", e.name, "schema.prisma"));
                    addAbs(path.join(grand, "packages", e.name, "prisma", "schema.prisma"));
                }
            }
            catch {
                /* ignore */
            }
        }
    }
    return out;
}
const schemaCache = new WeakMap();
export function loadPrismaSchema(ctx) {
    const cached = schemaCache.get(ctx.program);
    if (cached)
        return cached;
    const files = findSchemaFiles(ctx);
    if (files.length === 0)
        return undefined;
    const text = files.map((f) => f.text).join("\n");
    const schema = parsePrismaSchema(text);
    schemaCache.set(ctx.program, schema);
    return schema;
}
function prismaDialect(provider) {
    switch (provider) {
        case "postgresql":
        case "postgres":
        case "cockroachdb":
            return "postgres";
        case "mysql":
            return "mysql";
        case "sqlite":
            return "sqlite";
        default:
            return "unknown";
    }
}
function collectPrismaSchema(ctx) {
    const schema = loadPrismaSchema(ctx);
    if (!schema)
        return;
    const modelNames = new Set(schema.models.map((m) => m.name));
    const enforced = schema.relationMode !== "prisma";
    for (const model of schema.models) {
        const ent = ctx.registry.ensure(model.name, "prisma", "prisma/schema.prisma");
        for (const f of model.fields) {
            if (modelNames.has(f.type)) {
                ent.relations[f.name] = { target: f.type, many: f.list };
                const rel = /@relation\(([^)]*)\)/.exec(f.attributes);
                if (rel) {
                    const fks = listArg(rel[1], "fields");
                    for (const fk of fks)
                        ent.references.push({ field: fk, targetEntity: f.type, enforced });
                }
                continue;
            }
            ent.fields.push(f.name);
            const map = /@map\("([^"]+)"\)/.exec(f.attributes);
            if (map)
                ent.columnNames[map[1]] = f.name;
            if (/@id\b/.test(f.attributes))
                ent.identity.push(f.name);
            if (/@unique\b/.test(f.attributes))
                ent.uniqueness.push({ fields: [f.name], enforced: "constraint", nullsDistinct: true });
            if (f.optional)
                ent.nullableFields.push(f.name);
            if (schema.enums[f.type])
                ent.enumFields[f.name] = [...schema.enums[f.type]];
        }
        for (const a of model.blockAttributes) {
            if (a.startsWith("@@id"))
                ent.identity = listArg(a);
            else if (a.startsWith("@@unique")) {
                const name = /name\s*:\s*"([^"]+)"/.exec(a)?.[1];
                ent.uniqueness.push({ ...(name ? { name } : {}), fields: listArg(a), enforced: "constraint", nullsDistinct: true });
            }
            else if (a.startsWith("@@map")) {
                const t = /@@map\("([^"]+)"\)/.exec(a);
                if (t)
                    ent.tableName = t[1];
            }
        }
    }
}
// ───────────────────────────── Client calls ─────────────────────────────
const READ_METHODS = new Set(["findUnique", "findUniqueOrThrow", "findFirst", "findFirstOrThrow", "findMany", "count", "aggregate", "groupBy"]);
const WRITE_METHODS = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"]);
const FILTER_OPS = { equals: "===", not: "!==", lt: "<", lte: "<=", gt: ">", gte: ">=" };
function isClientRoot(root, ctx) {
    if (ctx.isStoreHandle(root))
        return true;
    const t = ctx.typeText(root);
    if (/PrismaClient|TransactionClient|DynamicClientExtension/.test(t))
        return true;
    const name = dottedName(root) ?? "";
    return /(^|\.)(prisma|db|tx|client|prismaClient|trx|database)$/i.test(name);
}
/** Prisma `where` object → conjuncts over `entity` fields. */
export function prismaWhere(node, entity, ctx, depth = 0) {
    if (!node || depth > 6)
        return [];
    const obj = resolveConstInitializer(ctx.checker, node);
    if (!ts.isObjectLiteralExpression(obj))
        return [{ kind: "opaque", reason: "non-literal prisma where", exprText: node.getText() }];
    const ent = ctx.registry.lookup(entity);
    const out = [];
    for (const p of obj.properties) {
        if (ts.isSpreadAssignment(p)) {
            out.push({ kind: "opaque", reason: "spread in prisma where", exprText: p.getText() });
            continue;
        }
        if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p))
            continue;
        const key = p.name.getText().replace(/^["']|["']$/g, "");
        const valueNode = ts.isPropertyAssignment(p) ? p.initializer : p.name;
        const value = unwrapExpr(valueNode);
        if (key === "AND" || key === "OR" || key === "NOT") {
            const items = ts.isArrayLiteralExpression(value) ? [...value.elements] : [value];
            const parts = items.map((it) => andAll(prismaWhere(it, entity, ctx, depth + 1)));
            if (key === "AND")
                out.push(...parts);
            else if (key === "OR")
                out.push(orAll(parts));
            else
                out.push(negate(andAll(parts)));
            continue;
        }
        if (ent?.relations[key]) {
            out.push({ kind: "opaque", reason: `relation filter on ${key}`, exprText: p.getText() });
            continue;
        }
        // Compound unique selector: `studioId_number: { studioId, number }`
        if (key.includes("_") && ts.isObjectLiteralExpression(value) && ent && !ent.fields.includes(key)) {
            out.push(...prismaWhere(value, entity, ctx, depth + 1));
            continue;
        }
        const field = { kind: "field", path: key, entity };
        if (ts.isObjectLiteralExpression(value)) {
            for (const op of value.properties) {
                if (!ts.isPropertyAssignment(op))
                    continue;
                const opName = op.name.getText();
                if (opName in FILTER_OPS) {
                    const v = ctx.toExpr(op.initializer);
                    out.push({ kind: "binary", op: FILTER_OPS[opName], left: field, right: v.kind === "absent" ? { kind: "null" } : v });
                }
                else if (opName === "in" || opName === "notIn") {
                    const arr = resolveConstInitializer(ctx.checker, op.initializer);
                    const vals = ts.isArrayLiteralExpression(arr) ? arr.elements.map((e) => ctx.toExpr(e)) : undefined;
                    if (vals && vals.every((v) => v.kind === "literal")) {
                        const inE = { kind: "in", target: field, values: vals.map((v) => v.value) };
                        out.push(opName === "in" ? inE : negate(inE));
                    }
                    else
                        out.push({ kind: "opaque", reason: `prisma ${opName} over non-literal values`, exprText: op.getText() });
                }
                else if (opName !== "mode") {
                    out.push({ kind: "opaque", reason: `prisma filter ${opName}`, exprText: op.getText() });
                }
            }
            continue;
        }
        const v = ctx.toExpr(valueNode);
        if (v.kind === "absent")
            continue; // `undefined` filters are ignored by Prisma
        out.push({ kind: "binary", op: "===", left: field, right: v });
    }
    return out;
}
/** Prisma `data` → field writes (atomic `{ increment }` operators; relation `connect` → FK writes). */
function prismaData(node, entity, ctx) {
    if (!node)
        return { fields: [], opaqueSpreads: [] };
    const fw = ctx.toFieldWrites(node, { nested: "opaque", prismaOperators: true, entity });
    const ent = ctx.registry.lookup(entity);
    if (!ent)
        return fw;
    const fields = [];
    for (const f of fw.fields) {
        const rel = ent.relations[f.path.split(".")[0]];
        if (!rel) {
            fields.push(f);
            continue;
        }
        // Relation writes: map `connect: { id }` to the FK when the relation's FK is known.
        const fks = ent.references.filter((r) => r.targetEntity === rel.target).map((r) => r.field);
        if (fks.length === 1)
            fields.push({ path: fks[0], value: { kind: "opaque", reason: `relation write ${f.path}` }, ...(f.when ? { when: f.when } : {}) });
    }
    // Resolve `connect: { id: x }` precisely.
    const obj = resolveConstInitializer(ctx.checker, node);
    if (ts.isObjectLiteralExpression(obj)) {
        for (const p of obj.properties) {
            if (!ts.isPropertyAssignment(p))
                continue;
            const rel = ent.relations[p.name.getText()];
            if (!rel)
                continue;
            const connect = objectProp(ctx.checker, p.initializer, "connect");
            const fks = ent.references.filter((r) => r.targetEntity === rel.target).map((r) => r.field);
            if (connect && fks.length === 1) {
                const target = ctx.registry.lookup(rel.target);
                const idField = target?.identity[0] ?? "id";
                const idExpr = objectProp(ctx.checker, connect, idField);
                if (idExpr) {
                    const i = fields.findIndex((f) => f.path === fks[0]);
                    const fw2 = { path: fks[0], value: ctx.toExpr(idExpr) };
                    if (i >= 0)
                        fields[i] = fw2;
                    else
                        fields.push(fw2);
                }
            }
        }
    }
    return { fields, opaqueSpreads: fw.opaqueSpreads };
}
function includeJoins(cfg, entity, ctx) {
    if (!cfg)
        return [];
    const ent = ctx.registry.lookup(entity);
    const out = [];
    for (const key of ["include", "select"]) {
        const sel = objectProp(ctx.checker, cfg, key);
        const obj = sel ? resolveConstInitializer(ctx.checker, sel) : undefined;
        if (!obj || !ts.isObjectLiteralExpression(obj))
            continue;
        for (const p of obj.properties) {
            const name = p.name?.getText();
            const rel = name ? ent?.relations[name] : undefined;
            if (rel && name)
                out.push({ entity: rel.target, path: name, many: rel.many });
        }
    }
    return out;
}
function selectedFields(cfg, entity, ctx) {
    if (!cfg)
        return undefined;
    const sel = objectProp(ctx.checker, cfg, "select");
    const obj = sel ? resolveConstInitializer(ctx.checker, sel) : undefined;
    if (!obj || !ts.isObjectLiteralExpression(obj))
        return undefined;
    const ent = ctx.registry.lookup(entity);
    return obj.properties.map((p) => p.name?.getText()).filter((n) => !!n && !ent?.relations[n]);
}
function isolationOf(cfg, ctx) {
    if (!cfg)
        return undefined;
    const iso = objectProp(ctx.checker, cfg, "isolationLevel");
    if (!iso)
        return undefined;
    return normalizeIsolation(ctx.constString(iso) ?? iso.getText());
}
export const prismaAdapter = {
    name: "prisma",
    detect: (ctx) => [...ctx.importSpecifiers].some((s) => s === "@prisma/client" ||
        s.startsWith("@prisma/client/") ||
        s.endsWith("/generated/prisma") ||
        s.includes("/prisma/client") ||
        /^@[^/]+\/prisma(\/|$)/.test(s)) || loadPrismaSchema(ctx) !== undefined,
    dialect: (ctx) => {
        const schema = loadPrismaSchema(ctx);
        return schema ? prismaDialect(schema.provider) : undefined;
    },
    collectSchema: collectPrismaSchema,
    recognize(chain, _call, ctx) {
        const links = chain.links;
        // $transaction
        const txIdx = links.findIndex((l) => l.name === "$transaction" && !!l.args);
        if (txIdx >= 0 && links[txIdx].args[0]) {
            const arg = links[txIdx].args[0];
            const resolved = resolveConstInitializer(ctx.checker, arg);
            if (ts.isArrayLiteralExpression(resolved) || (ts.isIdentifier(unwrapExpr(arg)) && !isInlineFunction(resolved))) {
                const dialect = ctx.dialect;
                const iso = isolationOf(links[txIdx].args[1], ctx);
                const base = DIALECT_DEFAULTS["prisma.batch"];
                const isolation = iso ?? (dialect === "mysql" ? "repeatable_read" : dialect === "sqlite" || dialect === "sqlite-sync" ? "serializable" : base.isolation);
                const writeConflict = isolation === "serializable" || (dialect === "postgres" && isolation === "repeatable_read") ? "abort" : "none";
                return { kind: "scope", mode: "array", body: arg, atomicity: "batch", isolation, writeConflict, span: "batch", defaultsKey: "prisma.batch", label: `prisma $transaction([...])${iso ? ` (${iso})` : ""}` };
            }
            const iso = isolationOf(links[txIdx].args[1], ctx);
            const key = txDefaultsKey(ctx.dialect, iso);
            const d = DIALECT_DEFAULTS[key];
            ctx.markStoreHandle(chain.root);
            return { kind: "scope", mode: "callback", body: arg, atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, splitAtFirstAwait: false, defaultsKey: key, label: `prisma $transaction(async fn)${iso ? ` (${iso})` : ""}` };
        }
        // <client>.<model>.<method>(args)
        for (let i = 0; i + 1 < links.length; i++) {
            const modelLink = links[i];
            const methodLink = links[i + 1];
            if (modelLink.args || !methodLink.args)
                continue;
            if (!READ_METHODS.has(methodLink.name) && !WRITE_METHODS.has(methodLink.name))
                continue;
            const ent = ctx.registry.lookup(modelLink.name);
            if (!ent || ent.adapter !== "prisma")
                continue;
            // Root must look like a Prisma client (or tx param).
            const rootLike = i === 0 ? chain.root : links[i - 1].node;
            if (!isClientRoot(rootLike, ctx) && !isClientRoot(chain.root, ctx))
                continue;
            ctx.markStoreHandle(chain.root);
            const entity = ent.name;
            const cfg = methodLink.args[0];
            const where = cfg ? prismaWhere(objectProp(ctx.checker, cfg, "where"), entity, ctx) : [];
            const m = methodLink.name;
            if (READ_METHODS.has(m)) {
                const joined = includeJoins(cfg, entity, ctx);
                const fieldsRead = selectedFields(cfg, entity, ctx);
                return {
                    kind: "read",
                    entity,
                    predicates: where,
                    many: m === "findMany" || m === "groupBy",
                    ...(m === "count" || m === "aggregate" ? { existenceCheck: true } : {}),
                    ...(fieldsRead ? { fieldsRead } : {}),
                    ...(joined.length ? { joined } : {}),
                };
            }
            if (m === "create" || m === "createMany" || m === "createManyAndReturn") {
                let data = cfg ? objectProp(ctx.checker, cfg, "data") : undefined;
                if (data) {
                    const r = resolveConstInitializer(ctx.checker, data);
                    if (ts.isArrayLiteralExpression(r) && r.elements[0])
                        data = r.elements[0];
                }
                const fw = prismaData(data, entity, ctx);
                const skip = cfg ? objectProp(ctx.checker, cfg, "skipDuplicates") : undefined;
                if (skip && skip.kind === ts.SyntaxKind.TrueKeyword) {
                    return { kind: "write", entity, op: "upsert", fields: [], createFields: fw.fields, onConflict: { target: [], mode: "nothing" }, where: [], onNoMatch: "void", yieldsAck: true, opaqueSpreads: fw.opaqueSpreads };
                }
                return { kind: "write", entity, op: "insert", fields: fw.fields, where: [], onNoMatch: m === "create" ? "throws" : "void", yieldsAck: m !== "create", opaqueSpreads: fw.opaqueSpreads };
            }
            if (m === "update" || m === "updateMany" || m === "updateManyAndReturn") {
                const fw = prismaData(cfg ? objectProp(ctx.checker, cfg, "data") : undefined, entity, ctx);
                return { kind: "write", entity, op: "patch", fields: fw.fields, where, onNoMatch: m === "update" ? "throws" : "returns_empty", yieldsAck: m !== "update", opaqueSpreads: fw.opaqueSpreads };
            }
            if (m === "upsert") {
                const create = prismaData(cfg ? objectProp(ctx.checker, cfg, "create") : undefined, entity, ctx);
                const update = prismaData(cfg ? objectProp(ctx.checker, cfg, "update") : undefined, entity, ctx);
                const target = where.flatMap((w) => (w.kind === "binary" && w.op === "===" && w.left.kind === "field" ? [w.left.path] : []));
                return {
                    kind: "write",
                    entity,
                    op: "upsert",
                    fields: [],
                    createFields: create.fields,
                    onConflict: { target, mode: "update", updateFields: update.fields },
                    where,
                    onNoMatch: "throws",
                    yieldsAck: false,
                    opaqueSpreads: [...create.opaqueSpreads, ...update.opaqueSpreads],
                };
            }
            if (m === "delete" || m === "deleteMany") {
                return { kind: "write", entity, op: "delete", fields: [], where, onNoMatch: m === "delete" ? "throws" : "returns_empty", yieldsAck: m === "deleteMany" };
            }
        }
        return undefined;
    },
};
//# sourceMappingURL=prisma.js.map