/**
 * Raw SQL template subset adapter:
 * `UPDATE t SET ... WHERE ...`, `INSERT INTO t ... [ON CONFLICT ...]`, `DELETE FROM t WHERE ...`,
 * `SELECT ... FROM t ... FOR UPDATE | FOR NO KEY UPDATE | FOR SHARE`.
 *
 * Recognizes `db.execute(sql\`...\`)`, `db.run/all/get(sql\`...\`)`, `pool.query("...", [..])`,
 * D1 `env.DB.prepare("...").bind(..).run()`, Prisma `$queryRaw\`...\`` / `$executeRaw\`...\``,
 * and awaited postgres.js-style `sql\`...\`` statements.
 */

import ts from "typescript";
import type { Expr, FieldWrite, LockMode } from "../ir/facts.js";
import type { CallChain } from "../extract/ast.js";
import { unwrapExpr } from "../extract/ast.js";
import { mapExpr } from "../extract/values.js";
import { DIALECT_DEFAULTS, txDefaultsKey, type DataAdapter, type DetectContext, type DialectName, type OpContext, type RecognizedOp, type SchemaRegistry } from "./types.js";

export interface ParsedSql {
  readonly kind: "update" | "insert" | "delete" | "select";
  readonly table: string;
  readonly set?: Array<{ column: string; value: Expr; atomic: boolean }>;
  readonly where: Expr[];
  readonly insertColumns?: string[];
  readonly insertValues?: Expr[];
  readonly onConflict?: { target: string[]; mode: "nothing" | "update"; set?: Array<{ column: string; value: Expr; atomic: boolean }> };
  readonly lockMode?: LockMode;
  readonly returning: boolean;
  readonly columns?: string[];
}

const PH = "\u0001";

/** SQL text with `${expr}` placeholders encoded as `\u0001<n>\u0001`, plus the placeholder exprs. */
export interface SqlText {
  readonly text: string;
  readonly params: readonly Expr[];
}

function stripIdent(s: string): string {
  const t = s.trim().replace(/[`"[\]]/g, "");
  const parts = t.split(".");
  return parts[parts.length - 1]!;
}

function splitTopLevel(s: string, sep: RegExp): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let cur = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (quote) {
      cur += ch;
      if (ch === quote) quote = undefined;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      i++;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (depth === 0) {
      const rest = s.slice(i);
      const m = sep.exec(rest);
      if (m && m.index === 0) {
        out.push(cur);
        cur = "";
        i += m[0].length;
        continue;
      }
    }
    cur += ch;
    i++;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter((x) => x.length > 0);
}

function valueOf(raw: string, params: readonly Expr[], entity: string, positional: { n: number }): { value: Expr; atomic: boolean; column?: string } {
  const s = raw.trim();
  const ph = new RegExp(`^${PH}(\\d+)${PH}$`).exec(s);
  if (ph) return { value: params[Number(ph[1])] ?? { kind: "opaque", reason: "unbound placeholder" }, atomic: false };
  const dollar = /^\$(\d+)$/.exec(s);
  if (dollar) return { value: params[Number(dollar[1]) - 1] ?? { kind: "opaque", reason: `unbound $${dollar[1]}` }, atomic: false };
  if (s === "?") {
    const v = params[positional.n++];
    return { value: v ?? { kind: "opaque", reason: "unbound ?" }, atomic: false };
  }
  if (/^'.*'$/s.test(s)) return { value: { kind: "literal", value: s.slice(1, -1).replace(/''/g, "'") }, atomic: false };
  if (/^-?\d+(\.\d+)?$/.test(s)) return { value: { kind: "literal", value: Number(s) }, atomic: false };
  if (/^null$/i.test(s)) return { value: { kind: "null" }, atomic: false };
  if (/^(true|false)$/i.test(s)) return { value: { kind: "literal", value: s.toLowerCase() === "true" }, atomic: false };
  const arith = /^([`"\w.]+)\s*([+\-*/])\s*(.+)$/s.exec(s);
  if (arith && !/^\d/.test(arith[1]!)) {
    const right = valueOf(arith[3]!, params, entity, positional).value;
    return {
      value: { kind: "binary", op: arith[2] as "+" | "-" | "*" | "/", left: { kind: "field", path: stripIdent(arith[1]!), entity }, right },
      atomic: true,
    };
  }
  if (/^[`"\w.]+$/.test(s) && !/^\d/.test(s)) return { value: { kind: "field", path: stripIdent(s), entity }, atomic: true, column: stripIdent(s) };
  return { value: { kind: "opaque", reason: "sql expression", exprText: s.replace(new RegExp(PH, "g"), "$") }, atomic: true };
}

function parseCondition(raw: string, params: readonly Expr[], entity: string, positional: { n: number }): Expr {
  const s = raw.trim().replace(/^\((.*)\)$/s, "$1");
  const ors = splitTopLevel(s, /^\s+or\s+/i);
  if (ors.length > 1) {
    return ors.map((o) => parseCondition(o, params, entity, positional)).reduce((a, b) => ({ kind: "binary", op: "||", left: a, right: b }));
  }
  const ands = splitTopLevel(s, /^\s+and\s+/i);
  if (ands.length > 1) {
    return ands.map((o) => parseCondition(o, params, entity, positional)).reduce((a, b) => ({ kind: "binary", op: "&&", left: a, right: b }));
  }
  const isNull = /^([`"\w.]+)\s+is\s+(not\s+)?null$/i.exec(s);
  if (isNull) {
    return { kind: "binary", op: isNull[2] ? "!==" : "===", left: { kind: "field", path: stripIdent(isNull[1]!), entity }, right: { kind: "null" } };
  }
  const inList = /^([`"\w.]+)\s+(not\s+)?in\s*\((.*)\)$/is.exec(s);
  if (inList) {
    const vals = splitTopLevel(inList[3]!, /^,/).map((v) => valueOf(v, params, entity, positional).value);
    if (vals.every((v) => v.kind === "literal")) {
      const e: Expr = { kind: "in", target: { kind: "field", path: stripIdent(inList[1]!), entity }, values: vals.map((v) => (v as { value: string | number | boolean }).value) };
      return inList[2] ? { kind: "unary", op: "!", arg: e } : e;
    }
    return { kind: "opaque", reason: "sql IN list with non-literal values", exprText: s };
  }
  const cmp = /^(.+?)\s*(=|<>|!=|<=|>=|<|>)\s*(.+)$/s.exec(s);
  if (cmp) {
    const opMap: Record<string, "===" | "!==" | "<" | "<=" | ">" | ">="> = { "=": "===", "<>": "!==", "!=": "!==", "<": "<", "<=": "<=", ">": ">", ">=": ">=" };
    const l = valueOf(cmp[1]!, params, entity, positional).value;
    const r = valueOf(cmp[3]!, params, entity, positional).value;
    return { kind: "binary", op: opMap[cmp[2]!]!, left: l, right: r };
  }
  return { kind: "opaque", reason: "unparsed sql condition", exprText: s };
}

function conjunctsOf(e: Expr): Expr[] {
  if (e.kind === "binary" && e.op === "&&") return [...conjunctsOf(e.left), ...conjunctsOf(e.right)];
  return [e];
}

function parseAssignments(s: string, params: readonly Expr[], entity: string, positional: { n: number }) {
  return splitTopLevel(s, /^,/).map((a) => {
    const m = /^([`"\w.]+)\s*=\s*(.+)$/s.exec(a);
    if (!m) return { column: "*", value: { kind: "opaque", reason: "unparsed assignment", exprText: a } as Expr, atomic: true };
    const column = stripIdent(m[1]!);
    const raw = m[2]!.trim();
    // `excluded.col` / `values(col)` in upserts
    if (/^(excluded|new)\./i.test(raw) || /^values\(/i.test(raw)) return { column, value: { kind: "opaque", reason: "conflict excluded value", exprText: raw } as Expr, atomic: false };
    const v = valueOf(raw, params, entity, positional);
    return { column, value: v.value, atomic: v.atomic && v.value.kind !== "field" ? true : v.atomic && v.column !== column };
  });
}

/** Parses the supported SQL subset. `entityOf` maps a physical table name to an entity name. */
export function parseSql(sqlText: SqlText, entityOf: (table: string) => string): ParsedSql | undefined {
  const text = sqlText.text.replace(/--[^\n]*/g, " ").replace(/\s+/g, " ").trim().replace(/;$/, "");
  const params = sqlText.params;
  const positional = { n: 0 };
  let m: RegExpExecArray | null;
  const returning = /\breturning\b/i.test(text);
  const noReturning = text.replace(/\s+returning\s+.*$/i, "");
  if ((m = /^update\s+(?:only\s+)?([`"\w.]+)(?:\s+(?:as\s+)?\w+)?\s+set\s+(.+?)(?:\s+where\s+(.+))?$/is.exec(noReturning))) {
    const entity = entityOf(stripIdent(m[1]!));
    const set = parseAssignments(m[2]!, params, entity, positional);
    const where = m[3] ? conjunctsOf(parseCondition(m[3], params, entity, positional)) : [];
    return { kind: "update", table: entity, set, where, returning };
  }
  if ((m = /^delete\s+from\s+([`"\w.]+)(?:\s+(?:as\s+)?\w+)?(?:\s+where\s+(.+))?$/is.exec(noReturning))) {
    const entity = entityOf(stripIdent(m[1]!));
    const where = m[2] ? conjunctsOf(parseCondition(m[2], params, entity, positional)) : [];
    return { kind: "delete", table: entity, where, returning };
  }
  if ((m = /^insert\s+(or\s+(ignore|replace)\s+)?into\s+([`"\w.]+)\s*(?:\(([^)]*)\))?\s*values\s*\((.*?)\)\s*(.*)$/is.exec(noReturning))) {
    const entity = entityOf(stripIdent(m[3]!));
    const cols = (m[4] ?? "").split(",").map((c) => stripIdent(c)).filter(Boolean);
    const vals = splitTopLevel(m[5]!, /^,/).map((v) => valueOf(v, params, entity, positional).value);
    const tail = m[6] ?? "";
    let onConflict: ParsedSql["onConflict"];
    let cm: RegExpExecArray | null;
    if (m[2]?.toLowerCase() === "ignore") onConflict = { target: [], mode: "nothing" };
    if ((cm = /on\s+conflict\s*(?:\(([^)]*)\))?(?:\s+on\s+constraint\s+\w+)?\s+do\s+nothing/i.exec(tail))) {
      onConflict = { target: (cm[1] ?? "").split(",").map(stripIdent).filter(Boolean), mode: "nothing" };
    } else if ((cm = /on\s+conflict\s*(?:\(([^)]*)\))?\s+do\s+update\s+set\s+(.+?)(?:\s+where\s+.+)?$/is.exec(tail))) {
      onConflict = { target: (cm[1] ?? "").split(",").map(stripIdent).filter(Boolean), mode: "update", set: parseAssignments(cm[2]!, params, entity, positional) };
    } else if ((cm = /on\s+duplicate\s+key\s+update\s+(.+)$/is.exec(tail))) {
      onConflict = { target: [], mode: "update", set: parseAssignments(cm[1]!, params, entity, positional) };
    }
    return { kind: "insert", table: entity, insertColumns: cols, insertValues: vals, where: [], ...(onConflict ? { onConflict } : {}), returning };
  }
  // Effect SQL / postgres.js helper: `INSERT [OR IGNORE|REPLACE] INTO tbl ${sql.insert(obj)} [ON CONFLICT ...]`
  if ((m = /^insert\s+(or\s+(ignore|replace)\s+)?into\s+([`"\w.]+)\s+\u0001(\d+)\u0001(.*)$/is.exec(noReturning))) {
    const entity = entityOf(stripIdent(m[3]!));
    const tail = m[5] ?? "";
    let onConflict: ParsedSql["onConflict"];
    let cm: RegExpExecArray | null;
    if (m[2]?.toLowerCase() === "ignore") onConflict = { target: [], mode: "nothing" };
    if ((cm = /on\s+conflict\s*(?:\(([^)]*)\))?\s+do\s+nothing/i.exec(tail))) {
      onConflict = { target: (cm[1] ?? "").split(",").map(stripIdent).filter(Boolean), mode: "nothing" };
    } else if ((cm = /on\s+conflict\s*(?:\(([^)]*)\))?\s+do\s+update\s+set\s+(.+?)(?:\s+where\s+.+)?$/is.exec(tail))) {
      onConflict = { target: (cm[1] ?? "").split(",").map(stripIdent).filter(Boolean), mode: "update", set: parseAssignments(cm[2]!, params, entity, positional) };
    }
    return { kind: "insert", table: entity, insertColumns: [], insertValues: [], where: [], ...(onConflict ? { onConflict } : {}), returning };
  }
  if ((m = /^select\s+(.+?)\s+from\s+([`"\w.]+)(?:\s+(?:as\s+)?(?!where\b|for\b|join\b|inner\b|left\b|order\b|limit\b)\w+)?(.*)$/is.exec(text))) {
    const entity = entityOf(stripIdent(m[2]!));
    const rest = m[3] ?? "";
    let lockMode: LockMode | undefined;
    if (/\bfor\s+no\s+key\s+update\b/i.test(rest)) lockMode = "for_no_key_update";
    else if (/\bfor\s+update\b/i.test(rest)) lockMode = "for_update";
    else if (/\bfor\s+(key\s+)?share\b|\block\s+in\s+share\s+mode\b/i.test(rest)) lockMode = "for_share";
    const wm = /\bwhere\s+(.+?)(?:\s+(?:order\s+by|group\s+by|limit|for\s+(?:no\s+key\s+)?update|for\s+(?:key\s+)?share|lock\s+in)\b.*)?$/is.exec(rest);
    const where = wm ? conjunctsOf(parseCondition(wm[1]!, params, entity, positional)) : [];
    const columns = m[1]!.trim() === "*" ? undefined : splitTopLevel(m[1]!, /^,/).map((c) => stripIdent(c.split(/\s+as\s+/i)[0]!));
    return { kind: "select", table: entity, where, ...(lockMode ? { lockMode } : {}), returning: false, ...(columns ? { columns } : {}) };
  }
  return undefined;
}

/** Converts a parsed statement to recognized ops. */
export function sqlToOps(parsed: ParsedSql, opts: { yieldsAck: boolean }): RecognizedOp[] {
  const entity = parsed.table;
  const fw = (set: NonNullable<ParsedSql["set"]>): FieldWrite[] =>
    set.map((s) => ({ path: s.column, value: s.value, ...(s.atomic ? { atomicSqlExpr: true } : {}) }));
  switch (parsed.kind) {
    case "select":
      return [{ kind: "read", entity, predicates: parsed.where, ...(parsed.lockMode ? { lockMode: parsed.lockMode } : {}), many: true, ...(parsed.columns ? { fieldsRead: parsed.columns } : {}) }];
    case "update":
      return [{ kind: "write", entity, op: "patch", fields: fw(parsed.set ?? []), where: parsed.where, onNoMatch: parsed.returning ? "returns_empty" : "void", yieldsAck: opts.yieldsAck || parsed.returning }];
    case "delete":
      return [{ kind: "write", entity, op: "delete", fields: [], where: parsed.where, onNoMatch: parsed.returning ? "returns_empty" : "void", yieldsAck: opts.yieldsAck || parsed.returning }];
    case "insert": {
      const fields: FieldWrite[] = (parsed.insertColumns ?? []).map((c, i) => ({ path: c, value: parsed.insertValues?.[i] ?? { kind: "opaque", reason: "missing value" } }));
      if (parsed.onConflict) {
        return [
          {
            kind: "write",
            entity,
            op: "upsert",
            fields: [],
            createFields: fields,
            onConflict: { target: parsed.onConflict.target, mode: parsed.onConflict.mode, ...(parsed.onConflict.set ? { updateFields: fw(parsed.onConflict.set) } : {}) },
            where: [],
            onNoMatch: parsed.returning ? "returns_empty" : "void",
            yieldsAck: opts.yieldsAck || parsed.returning,
          },
        ];
      }
      return [{ kind: "write", entity, op: "insert", fields, where: [], onNoMatch: "void", yieldsAck: opts.yieldsAck || parsed.returning }];
    }
  }
}

/** SQL text + placeholder exprs from a template literal (`${x}` → placeholder). */
export function sqlFromTemplate(tpl: ts.TemplateLiteral, ctx: Pick<OpContext, "toExpr" | "resolveColumn" | "resolveEntity" | "registry">): SqlText {
  if (ts.isNoSubstitutionTemplateLiteral(tpl)) return { text: tpl.text, params: [] };
  let text = tpl.head.text;
  const params: Expr[] = [];
  for (const span of tpl.templateSpans) {
    const e = unwrapExpr(span.expression);
    const col = ts.isPropertyAccessExpression(e) ? ctx.resolveColumn(e) : undefined;
    const table = !col && (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) ? ctx.resolveEntity(e) : undefined;
    const tableEnt = table ? ctx.registry.lookup(table) : undefined;
    if (tableEnt) {
      text += `"${tableEnt.tableName ?? tableEnt.name}"`;
    } else if (col) {
      text += `"${col.path}"`;
    } else {
      text += `${PH}${params.length}${PH}`;
      params.push(ctx.toExpr(e));
    }
    text += span.literal.text;
  }
  return { text, params };
}

/** `sql\`...\``-style tag names that build SQL fragments/statements. */
const SQL_TAGS = new Set(["sql", "SQL", "$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe", "raw"]);

function entityMapper(registry: SchemaRegistry): (table: string) => string {
  return (table) => registry.lookup(table)?.name ?? table;
}

/** Maps physical column names (`studio_id`) to entity field names (`studioId`). */
export function remapColumns(parsed: ParsedSql, registry: SchemaRegistry): ParsedSql {
  const ent = registry.lookup(parsed.table);
  if (!ent) return parsed;
  const col = (c: string): string => ent.columnNames[c] ?? c;
  const ex = (e: Expr): Expr => mapExpr(e, (x) => (x.kind === "field" && !x.readId ? { ...x, path: col(x.path) } : x));
  const set = (s: ParsedSql["set"]) => s?.map((a) => ({ ...a, column: col(a.column), value: ex(a.value) }));
  return {
    ...parsed,
    where: parsed.where.map(ex),
    ...(parsed.set ? { set: set(parsed.set) } : {}),
    ...(parsed.insertColumns ? { insertColumns: parsed.insertColumns.map(col) } : {}),
    ...(parsed.insertValues ? { insertValues: parsed.insertValues.map(ex) } : {}),
    ...(parsed.columns ? { columns: parsed.columns.map(col) } : {}),
    ...(parsed.onConflict
      ? { onConflict: { ...parsed.onConflict, target: parsed.onConflict.target.map(col), ...(parsed.onConflict.set ? { set: set(parsed.onConflict.set) } : {}) } }
      : {}),
  };
}

function isSqlStatementText(text: string): boolean {
  return /^\s*(update|insert|delete|select|with)\b/i.test(text);
}

export function recognizeSqlArg(arg: ts.Expression | undefined, extraParams: readonly ts.Expression[], ctx: OpContext, yieldsAck: boolean): RecognizedOp[] | undefined {
  if (!arg) return undefined;
  const e = unwrapExpr(arg);
  let sqlText: SqlText | undefined;
  if (ts.isTaggedTemplateExpression(e)) {
    const tag = unwrapExpr(e.tag);
    const tagName = ts.isIdentifier(tag) ? tag.text : ts.isPropertyAccessExpression(tag) ? tag.name.text : "";
    if (!SQL_TAGS.has(tagName)) return undefined;
    sqlText = sqlFromTemplate(e.template, ctx);
  } else {
    const s = ctx.constString(e) ?? (ts.isNoSubstitutionTemplateLiteral(e) ? e.text : undefined);
    if (s !== undefined) sqlText = { text: s, params: extraParams.map((p) => ctx.toExpr(p)) };
    else if (ts.isTemplateExpression(e)) sqlText = sqlFromTemplate(e, ctx);
  }
  if (!sqlText || !isSqlStatementText(sqlText.text.replace(new RegExp(PH, "g"), ""))) return undefined;
  const rawParsed = parseSql(sqlText, entityMapper(ctx.registry));
  const parsed = rawParsed ? remapColumns(rawParsed, ctx.registry) : undefined;
  if (!parsed) {
    if (/^\s*(update|insert|delete)\b/i.test(sqlText.text)) {
      return [{ kind: "escape", reason: `unparsed raw SQL write: ${sqlText.text.slice(0, 80)}`, entities: "all" }];
    }
    return undefined;
  }
  return sqlToOps(parsed, { yieldsAck });
}

const EXEC_METHODS = new Set(["execute", "run", "all", "get", "query", "unsafe", "values", "exec", "$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe", "raw"]);

function detectRawSqlDialect(ctx: DetectContext): DialectName | undefined {
  const specs = [...ctx.importSpecifiers];
  if (specs.some((s) => s === "node:sqlite" || s === "better-sqlite3" || s === "expo-sqlite" || /sqlite/i.test(s))) return "sqlite";
  if (specs.some((s) => s === "pg" || s === "postgres" || /sql-pg/i.test(s))) return "postgres";
  if (specs.some((s) => s === "mysql2" || /sql-mysql/i.test(s))) return "mysql";
  return undefined;
}

export const rawSqlAdapter: DataAdapter = {
  name: "raw-sql",
  detect: () => true,
  dialect: detectRawSqlDialect,
  recognize(chain: CallChain, call: ts.CallExpression, ctx: OpContext) {
    // Effect SQL: `sql.withTransaction(Effect.gen(...))`
    const txLink = chain.links.find((l) => l.name === "withTransaction" && l.args && l.args.length > 0);
    if (txLink?.args?.[0]) {
      const key = txDefaultsKey(ctx.dialect, undefined);
      const d = DIALECT_DEFAULTS[key];
      ctx.markStoreHandle(chain.root);
      return { kind: "scope", mode: "callback", body: txLink.args[0], atomicity: d.atomicity, isolation: d.isolation, writeConflict: d.writeConflict, span: d.span, defaultsKey: key, label: "sql.withTransaction" };
    }
    // D1: env.DB.prepare("...").bind(a, b).run()
    const prep = chain.links.findIndex((l) => l.name === "prepare");
    if (prep >= 0) {
      const bind = chain.links.find((l) => l.name === "bind");
      const exec = chain.links.find((l, i) => i > prep && ["run", "all", "first", "raw"].includes(l.name));
      if (!exec) return undefined;
      return recognizeSqlArg(chain.links[prep]!.args?.[0], bind?.args ?? [], ctx, exec.name === "run");
    }
    const last = chain.links[chain.links.length - 1];
    const execLink = [...chain.links].reverse().find((l) => EXEC_METHODS.has(l.name) && l.args && l.args.length > 0);
    if (!execLink || !execLink.args) return undefined;
    if (last && !EXEC_METHODS.has(last.name) && !["then", "catch", "finally"].includes(last.name)) return undefined;
    const [first, ...rest] = execLink.args;
    const params = rest.length === 1 && ts.isArrayLiteralExpression(unwrapExpr(rest[0]!)) ? [...(unwrapExpr(rest[0]!) as ts.ArrayLiteralExpression).elements] : rest;
    return recognizeSqlArg(first, params, ctx, execLink.name === "run" || execLink.name === "execute" || execLink.name === "$executeRaw");
  },
  recognizeNode(node: ts.Node, ctx: OpContext) {
    if (!ts.isTaggedTemplateExpression(node)) return undefined;
    // Standalone awaited/yielded statements (`await sql\`...\``, `yield* sql\`...\``),
    // Effect `SqlSchema` arrow/return statements (`execute: (x) => sql\`...\``),
    // and Prisma `$transaction([prisma.$executeRaw\`...\`])` members.
    let cur: ts.Node = node;
    let p: ts.Node | undefined = node.parent;
    while (p && ts.isParenthesizedExpression(p)) {
      cur = p;
      p = p.parent;
    }
    const isStandaloneSql =
      !!p &&
      (ts.isAwaitExpression(p) ||
        ts.isYieldExpression(p) ||
        ts.isArrayLiteralExpression(p) ||
        ts.isReturnStatement(p) ||
        (ts.isArrowFunction(p) && p.body === cur));
    if (!isStandaloneSql) return undefined;
    const tag = unwrapExpr(node.tag);
    const tagName = ts.isIdentifier(tag) ? tag.text : ts.isPropertyAccessExpression(tag) ? tag.name.text : "";
    if (!SQL_TAGS.has(tagName)) return undefined;
    const isExec = tagName.startsWith("$execute");
    return recognizeSqlArg(node, [], ctx, isExec);
  },
};
