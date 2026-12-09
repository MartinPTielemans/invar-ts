/**
 * Static loaders for `invar.rules.ts` (→ pure `RulesSpec`) and `invar.config.ts` (→ `InvarConfig`),
 * plus the legacy `defineFlow` constant-`hydrate()` lint.
 *
 * Uses `ts.createSourceFile` / the TypeChecker only — application code is NEVER executed.
 */

import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import type { Expr } from "../ir/facts.js";
import type {
  AuditRuleSpec,
  EntityRulesSpec,
  FrozenRuleSpec,
  InvarConfig,
  LifecycleRuleSpec,
  RowPredicateSpec,
  RulesSpec,
  ScopedRuleSpec,
  UniqueRuleSpec,
} from "../ir/rules.js";
import { binaryOpOf, calleeName, compactText, isInlineFunction, lineCol, literalValue, NOT_LITERAL, relFile, unwrapExpr } from "./ast.js";
import { isAnalyzedFile } from "./program.js";
import { negate } from "./values.js";

// ───────────────────────────── Static JSON-ish evaluation ─────────────────────────────

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

interface StaticEnv {
  readonly sf: ts.SourceFile;
  readonly checker?: ts.TypeChecker;
}

function findConst(env: StaticEnv, name: string): ts.Expression | undefined {
  if (env.checker) return undefined;
  for (const st of env.sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return d.initializer;
    }
  }
  return undefined;
}

function resolveIdent(env: StaticEnv, id: ts.Identifier): ts.Expression | undefined {
  if (env.checker) {
    try {
      let sym = env.checker.getSymbolAtLocation(id);
      if (sym && sym.flags & ts.SymbolFlags.Alias) sym = env.checker.getAliasedSymbol(sym);
      const d = sym?.valueDeclaration;
      if (d && ts.isVariableDeclaration(d) && d.initializer) return d.initializer;
    } catch {
      /* ignore */
    }
    return undefined;
  }
  return findConst(env, id.text);
}

/** Statically evaluates a JSON-like expression (literals, arrays, objects, const refs, `as const`). */
export function staticJson(node: ts.Expression | undefined, env: StaticEnv, depth = 0): Json | undefined {
  if (!node || depth > 12) return undefined;
  const e = unwrapExpr(node);
  const lv = literalValue(e);
  if (lv !== NOT_LITERAL) return lv === undefined ? undefined : lv;
  if (ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isArrayLiteralExpression(e)) {
    const out: Json[] = [];
    for (const el of e.elements) {
      if (ts.isSpreadElement(el)) {
        const inner = staticJson(el.expression, env, depth + 1);
        if (Array.isArray(inner)) out.push(...inner);
        continue;
      }
      const v = staticJson(el, env, depth + 1);
      if (v !== undefined) out.push(v);
    }
    return out;
  }
  if (ts.isObjectLiteralExpression(e)) {
    const out: { [k: string]: Json } = {};
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p)) {
        const k = p.name.getText(env.sf).replace(/^["'`]|["'`]$/g, "");
        const v = staticJson(p.initializer, env, depth + 1);
        if (v !== undefined) out[k] = v;
      } else if (ts.isShorthandPropertyAssignment(p)) {
        const v = staticJson(p.name, env, depth + 1);
        if (v !== undefined) out[p.name.text] = v;
      } else if (ts.isSpreadAssignment(p)) {
        const v = staticJson(p.expression, env, depth + 1);
        if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, v);
      }
    }
    return out;
  }
  if (ts.isIdentifier(e)) {
    const init = resolveIdent(env, e);
    return init ? staticJson(init, env, depth + 1) : undefined;
  }
  if (ts.isPropertyAccessExpression(e) && env.checker) {
    try {
      const v = env.checker.getConstantValue(e);
      if (v !== undefined) return v;
    } catch {
      /* ignore */
    }
  }
  if (ts.isCallExpression(e) && e.arguments.length === 1 && /^(defineConfig|defineInvarConfig|config)$/.test(calleeName(e) ?? "")) {
    return staticJson(e.arguments[0], env, depth + 1);
  }
  return undefined;
}

// ───────────────────────────── Row predicate expressions ─────────────────────────────

function predicateExpr(node: ts.Expression, row: string, env: StaticEnv, depth = 0): Expr {
  if (depth > 16) return { kind: "opaque", reason: "predicate depth limit", exprText: compactText(node) };
  const e = unwrapExpr(node);
  const lv = literalValue(e);
  if (lv !== NOT_LITERAL) {
    if (lv === null) return { kind: "null" };
    if (lv === undefined) return { kind: "absent" };
    return { kind: "literal", value: lv };
  }
  if (ts.isNoSubstitutionTemplateLiteral(e)) return { kind: "literal", value: e.text };
  const path = rowPath(e, row);
  if (path !== undefined) return { kind: "field", path };
  if (ts.isIdentifier(e)) {
    const v = staticJson(e, env);
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return { kind: "literal", value: v };
    if (v === null) return { kind: "null" };
    return { kind: "var", name: e.text };
  }
  if (ts.isPrefixUnaryExpression(e)) {
    if (e.operator === ts.SyntaxKind.ExclamationToken) return negate(predicateExpr(e.operand, row, env, depth + 1));
    if (e.operator === ts.SyntaxKind.MinusToken) return { kind: "unary", op: "-", arg: predicateExpr(e.operand, row, env, depth + 1) };
  }
  if (ts.isBinaryExpression(e)) {
    const op = binaryOpOf(e.operatorToken.kind);
    if (op && op !== "??") {
      const l = predicateExpr(e.left, row, env, depth + 1);
      const r = predicateExpr(e.right, row, env, depth + 1);
      if (op === "==" || op === "!=") {
        const nullish = (x: Expr) => x.kind === "null" || x.kind === "absent";
        if (nullish(l) || nullish(r)) {
          const t = nullish(r) ? l : r;
          const isNull: Expr = {
            kind: "binary",
            op: "||",
            left: { kind: "binary", op: "===", left: t, right: { kind: "null" } },
            right: { kind: "binary", op: "===", left: t, right: { kind: "absent" } },
          };
          return op === "==" ? isNull : negate(isNull);
        }
        return { kind: "binary", op: op === "==" ? "===" : "!==", left: l, right: r };
      }
      return { kind: "binary", op, left: l, right: r };
    }
  }
  if (ts.isConditionalExpression(e)) {
    const c = predicateExpr(e.condition, row, env, depth + 1);
    return {
      kind: "binary",
      op: "||",
      left: { kind: "binary", op: "&&", left: c, right: predicateExpr(e.whenTrue, row, env, depth + 1) },
      right: { kind: "binary", op: "&&", left: negate(c), right: predicateExpr(e.whenFalse, row, env, depth + 1) },
    };
  }
  if (ts.isCallExpression(e)) {
    const callee = unwrapExpr(e.expression);
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "includes" && e.arguments[0]) {
      const arr = staticJson(callee.expression, env);
      if (Array.isArray(arr) && arr.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
        return { kind: "in", target: predicateExpr(e.arguments[0], row, env, depth + 1), values: arr as Array<string | number | boolean> };
      }
    }
  }
  return { kind: "opaque", reason: "unsupported predicate expression", exprText: compactText(e) };
}

function rowPath(e: ts.Expression, row: string): string | undefined {
  const segs: string[] = [];
  let cur = unwrapExpr(e);
  for (;;) {
    if (ts.isPropertyAccessExpression(cur)) {
      segs.unshift(cur.name.text);
      cur = unwrapExpr(cur.expression);
    } else if (ts.isElementAccessExpression(cur) && ts.isStringLiteralLike(unwrapExpr(cur.argumentExpression))) {
      segs.unshift((unwrapExpr(cur.argumentExpression) as ts.StringLiteral).text);
      cur = unwrapExpr(cur.expression);
    } else break;
  }
  if (ts.isIdentifier(cur) && cur.text === row && segs.length) return segs.join(".");
  return undefined;
}

/** `(r) => expr` / `(r) => { return expr }` → `{ expr, sourceText }`. */
function lambdaPredicate(node: ts.Expression | undefined, env: StaticEnv): { expr: Expr; sourceText: string } | undefined {
  if (!node) return undefined;
  const fn = unwrapExpr(node);
  if (!isInlineFunction(fn)) {
    if (ts.isIdentifier(fn)) {
      const init = resolveIdent(env, fn);
      return init ? lambdaPredicate(init, env) : undefined;
    }
    return undefined;
  }
  const p0 = fn.parameters[0];
  const row = p0 && ts.isIdentifier(p0.name) ? p0.name.text : "__row";
  let body: ts.Expression | undefined;
  if (ts.isBlock(fn.body)) {
    const ret = fn.body.statements.find(ts.isReturnStatement);
    body = ret?.expression;
  } else body = fn.body as ts.Expression;
  if (!body) return { expr: { kind: "opaque", reason: "predicate without return expression" }, sourceText: fn.getText(env.sf) };
  // Destructured row param: `({ a, b }) => a <= b`
  if (p0 && ts.isObjectBindingPattern(p0.name)) {
    const names = new Map(p0.name.elements.map((el) => [(el.name as ts.Identifier).text, (el.propertyName ?? el.name).getText(env.sf)]));
    const rewrite = (x: Expr): Expr => {
      if (x.kind === "var" && names.has(x.name)) return { kind: "field", path: names.get(x.name)! };
      if (x.kind === "unary") return { ...x, arg: rewrite(x.arg) };
      if (x.kind === "binary") return { ...x, left: rewrite(x.left), right: rewrite(x.right) };
      if (x.kind === "in") return { ...x, target: rewrite(x.target) };
      return x;
    };
    return { expr: rewrite(predicateExpr(body, "__row", env)), sourceText: body.getText(env.sf) };
  }
  return { expr: predicateExpr(body, row, env), sourceText: body.getText(env.sf) };
}

// ───────────────────────────── Rules DSL ─────────────────────────────

const RULE_KINDS = new Set(["lifecycle", "row", "rows", "frozen", "unique", "scoped", "audit"]);

function entityName(call: ts.CallExpression, env: StaticEnv, known?: readonly string[]): string | undefined {
  let name: string | undefined;
  const arg = call.arguments[0] ? unwrapExpr(call.arguments[0]) : undefined;
  if (arg && (ts.isStringLiteralLike(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) name = arg.text;
  else if (arg && ts.isPropertyAccessExpression(arg)) name = arg.name.text;
  else if (arg && ts.isIdentifier(arg)) {
    const s = staticJson(arg, env);
    name = typeof s === "string" ? s : arg.text;
  }
  if (!name && call.typeArguments?.[0]) {
    const m = /"([^"]+)"/.exec(call.typeArguments[0].getText(env.sf));
    if (m) name = m[1];
  }
  if (!name) return undefined;
  if (known) {
    const lower = name.toLowerCase();
    const hit = known.find((k) => k.toLowerCase() === lower) ?? known.find((k) => k.toLowerCase() === `${lower}s` || `${k.toLowerCase()}s` === lower);
    if (hit) return hit;
  }
  return name;
}

function emptyEntity(entity: string): EntityRulesSpec & {
  lifecycles: LifecycleRuleSpec[];
  rows: RowPredicateSpec[];
  frozen: FrozenRuleSpec[];
  unique: UniqueRuleSpec[];
  audits: AuditRuleSpec[];
} {
  return { entity, lifecycles: [], rows: [], frozen: [], unique: [], audits: [] };
}

type MutableEntity = ReturnType<typeof emptyEntity> & { scoped?: ScopedRuleSpec };

function stringList(v: Json | undefined): string[] | undefined {
  if (typeof v === "string") return [v];
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[];
  return undefined;
}

function recordOfLists(v: Json | undefined): Record<string, string[]> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [k, val] of Object.entries(v)) out[k] = stringList(val) ?? [];
  return out;
}

function applyRule(target: MutableEntity, kind: string, args: readonly ts.Expression[], env: StaticEnv): void {
  switch (kind) {
    case "lifecycle": {
      const cfg = staticJson(args[0], env);
      if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) return;
      const c = cfg as Record<string, Json>;
      const field = typeof c.field === "string" ? c.field : "status";
      const moves = recordOfLists(c.moves ?? c.transitions) ?? {};
      const states = stringList(c.states);
      const initial = stringList(c.initial) ?? [];
      const legacy = recordOfLists(c.legacy);
      const terminal = stringList(c.terminal);
      const allowedWriters = stringList(c.allowedWriters);
      target.lifecycles.push({
        kind: "lifecycle",
        field,
        ...(states ? { states } : {}),
        initial,
        moves,
        ...(legacy ? { legacy } : {}),
        ...(terminal ? { terminal } : {}),
        ...(c.assertAtomic === true ? { assertAtomic: true } : {}),
        ...(allowedWriters ? { allowedWriters } : {}),
      });
      return;
    }
    case "row":
    case "rows": {
      // row({ name: (r) => ... }) or row("name", (r) => ...)
      const first = args[0] ? unwrapExpr(args[0]) : undefined;
      if (first && (ts.isStringLiteralLike(first) || ts.isNoSubstitutionTemplateLiteral(first)) && args[1]) {
        const p = lambdaPredicate(args[1], env);
        target.rows.push({ name: first.text, ...(p ? { expr: p.expr, sourceText: p.sourceText } : {}) });
        return;
      }
      const obj = first && ts.isIdentifier(first) ? resolveIdent(env, first) : first;
      if (!obj || !ts.isObjectLiteralExpression(unwrapExpr(obj))) return;
      for (const p of (unwrapExpr(obj) as ts.ObjectLiteralExpression).properties) {
        const name = p.name ? p.name.getText(env.sf).replace(/^["']|["']$/g, "") : undefined;
        if (!name) continue;
        const fnNode = ts.isPropertyAssignment(p) ? p.initializer : ts.isMethodDeclaration(p) ? (p as unknown as ts.Expression) : undefined;
        let pred: { expr: Expr; sourceText: string } | undefined;
        if (fnNode && ts.isMethodDeclaration(p)) {
          const row = p.parameters[0] && ts.isIdentifier(p.parameters[0].name) ? p.parameters[0].name.text : "__row";
          const ret = p.body?.statements.find(ts.isReturnStatement);
          pred = ret?.expression ? { expr: predicateExpr(ret.expression, row, env), sourceText: ret.expression.getText(env.sf) } : undefined;
        } else pred = lambdaPredicate(fnNode, env);
        target.rows.push({ name, ...(pred ? { expr: pred.expr, sourceText: pred.sourceText } : {}) });
      }
      return;
    }
    case "frozen": {
      const fields = stringList(staticJson(args[0], env)) ?? [];
      const opts = args[1] ? unwrapExpr(args[1]) : undefined;
      const whenNode = opts && ts.isObjectLiteralExpression(opts) ? propOf(opts, "when", env) : undefined;
      const when = lambdaPredicate(whenNode, env);
      target.frozen.push({ kind: "frozen", name: `frozen(${fields.join(",")})`, fields, ...(when ? { when: when.expr, whenSourceText: when.sourceText } : {}) });
      return;
    }
    case "unique": {
      const fields = stringList(staticJson(args[0], env)) ?? [];
      const opts = args[1] ? unwrapExpr(args[1]) : undefined;
      const whereNode = opts && ts.isObjectLiteralExpression(opts) ? propOf(opts, "where", env) : undefined;
      const where = lambdaPredicate(whereNode, env);
      const nameNode = opts && ts.isObjectLiteralExpression(opts) ? propOf(opts, "name", env) : undefined;
      const name = typeof staticJson(nameNode, env) === "string" ? (staticJson(nameNode, env) as string) : `unique(${fields.join(",")})`;
      target.unique.push({ kind: "unique", name, fields, ...(where ? { where: where.expr, whereSourceText: where.sourceText } : {}) });
      return;
    }
    case "scoped": {
      const cfg = staticJson(args[0], env);
      if (typeof cfg === "string") target.scoped = { kind: "scoped", by: cfg };
      else if (cfg && typeof cfg === "object" && !Array.isArray(cfg) && typeof (cfg as Record<string, Json>).by === "string") {
        const via = stringList((cfg as Record<string, Json>).via);
        target.scoped = { kind: "scoped", by: (cfg as Record<string, Json>).by as string, ...(via ? { via } : {}) };
      }
      return;
    }
    case "audit": {
      const first = args[0] ? unwrapExpr(args[0]) : undefined;
      let name = `audit#${target.audits.length + 1}`;
      let description: string | undefined;
      if (first && ts.isStringLiteralLike(first)) name = first.text;
      else if (first && ts.isObjectLiteralExpression(first)) {
        const n = staticJson(propOf(first, "name", env), env);
        const d = staticJson(propOf(first, "description", env), env);
        if (typeof n === "string") name = n;
        if (typeof d === "string") description = d;
      } else if (first && isInlineFunction(first) && ts.isFunctionExpression(first) && first.name) name = first.name.text;
      else if (first && ts.isIdentifier(first)) name = first.text;
      target.audits.push({ kind: "audit", name, ...(description ? { description } : {}) });
      return;
    }
  }
}

function propOf(obj: ts.ObjectLiteralExpression, name: string, env: StaticEnv): ts.Expression | undefined {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText(env.sf).replace(/^["']|["']$/g, "") === name) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name;
    if (ts.isMethodDeclaration(p) && p.name.getText(env.sf) === name) return p as unknown as ts.Expression;
  }
  return undefined;
}

/** Collects rules attached to an `entity(...)` call: chained, argument objects/arrays. */
function collectEntityRules(call: ts.CallExpression, target: MutableEntity, env: StaticEnv): void {
  // Chained: entity(x).lifecycle({...}).row({...})
  let node: ts.Node = call;
  while (node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.parent && ts.isCallExpression(node.parent.parent)) {
    const name = node.parent.name.text;
    const c = node.parent.parent;
    if (RULE_KINDS.has(name)) applyRule(target, name, c.arguments, env);
    node = c;
  }
  // Arguments after the entity ref: objects keyed by rule kind, arrays/lists of rule calls.
  for (const a of call.arguments.slice(1)) collectFromContainer(unwrapExpr(a), target, env);
}

function collectFromContainer(e: ts.Expression, target: MutableEntity, env: StaticEnv): void {
  if (ts.isCallExpression(e) && RULE_KINDS.has(calleeName(e) ?? "")) {
    applyRule(target, calleeName(e)!, e.arguments, env);
    return;
  }
  if (ts.isArrayLiteralExpression(e)) {
    for (const el of e.elements) collectFromContainer(unwrapExpr(el as ts.Expression), target, env);
    return;
  }
  if (ts.isObjectLiteralExpression(e)) {
    for (const p of e.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const key = p.name.getText(env.sf).replace(/^["']|["']$/g, "");
      const v = unwrapExpr(p.initializer);
      if (ts.isCallExpression(v) && RULE_KINDS.has(calleeName(v) ?? "")) applyRule(target, calleeName(v)!, v.arguments, env);
      else if (ts.isArrayLiteralExpression(v) && v.elements.some((x) => ts.isCallExpression(unwrapExpr(x as ts.Expression)))) collectFromContainer(v, target, env);
      else if (RULE_KINDS.has(key)) {
        if (key === "lifecycle" && ts.isArrayLiteralExpression(v)) for (const el of v.elements) applyRule(target, key, [el as ts.Expression], env);
        else if (key === "frozen" || key === "unique") {
          if (ts.isArrayLiteralExpression(v) && v.elements.every((x) => ts.isArrayLiteralExpression(unwrapExpr(x as ts.Expression)))) {
            for (const el of v.elements) applyRule(target, key, [el as ts.Expression], env);
          } else applyRule(target, key, [v], env);
        } else applyRule(target, key, [v], env);
      }
    }
  }
}

function readSource(filePath: string, program?: ts.Program): { sf: ts.SourceFile; checker?: ts.TypeChecker } {
  const abs = path.resolve(filePath);
  const fromProgram = program?.getSourceFile(abs) ?? program?.getSourceFiles().find((s) => path.resolve(s.fileName) === abs);
  if (fromProgram) return { sf: fromProgram, checker: program!.getTypeChecker() };
  const text = fs.readFileSync(abs, "utf8");
  return { sf: ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS) };
}

/**
 * Statically extracts an `invar.rules.ts` file into a pure `RulesSpec`.
 * Supports `entity(schema.t)`, `entity("t")`, and `entity<Doc<"t">>("t")` bindings with rules
 * chained (`.lifecycle(...)`), passed as arguments (`entity(t, [lifecycle(...)])`), or as an
 * object keyed by rule kind (`entity(t, { lifecycle: {...}, row: {...} })`), plus top-level rule
 * calls whose first argument is the entity (`lifecycle(schema.t, {...})`).
 */
export function loadRulesSpec(filePath: string, program?: ts.Program, knownEntities?: readonly string[]): RulesSpec {
  const { sf, checker } = readSource(filePath, program);
  return rulesSpecFromSource(sf, checker, knownEntities);
}

export function rulesSpecFromSource(sf: ts.SourceFile, checker?: ts.TypeChecker, knownEntities?: readonly string[]): RulesSpec {
  const env: StaticEnv = { sf, checker };
  const entities = new Map<string, MutableEntity>();
  let name: string | undefined;
  const get = (n: string): MutableEntity => {
    let e = entities.get(n);
    if (!e) entities.set(n, (e = emptyEntity(n)));
    return e;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const cn = calleeName(n) ?? "";
      if (cn === "defineRules") {
        const a0 = n.arguments[0] ? unwrapExpr(n.arguments[0]) : undefined;
        if (a0 && ts.isStringLiteralLike(a0)) name = a0.text;
        else if (a0 && ts.isObjectLiteralExpression(a0)) {
          const nm = staticJson(propOf(a0, "name", env), env);
          if (typeof nm === "string") name = nm;
        }
      }
      if (cn === "entity" && n.arguments.length + (n.typeArguments?.length ?? 0) > 0 && !ts.isPropertyAccessExpression(unwrapExpr(n.expression))) {
        const ent = entityName(n, env, knownEntities);
        if (ent) collectEntityRules(n, get(ent), env);
      } else if (RULE_KINDS.has(cn) && n.arguments.length >= 2 && !isInsideEntityCall(n)) {
        // Top-level form: lifecycle(schema.invoices, {...})
        const a0 = unwrapExpr(n.arguments[0]!);
        const isKnownString =
          ts.isStringLiteralLike(a0) &&
          (knownEntities ? knownEntities.some((k) => k.toLowerCase() === a0.text.toLowerCase()) : cn !== "frozen" && cn !== "unique" && cn !== "scoped");
        if (ts.isPropertyAccessExpression(a0) || isKnownString || (ts.isIdentifier(a0) && cn !== "frozen" && cn !== "unique")) {
          const ent = entityName(n, env, knownEntities);
          if (ent) applyRule(get(ent), cn, n.arguments.slice(1), env);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const out: Record<string, EntityRulesSpec> = {};
  for (const k of [...entities.keys()].sort()) out[k] = entities.get(k)!;
  return { name: name ?? path.basename(sf.fileName).replace(/\.(ts|mts|js|mjs)$/, ""), sourceFile: sf.fileName, entities: out };
}

function isInsideEntityCall(n: ts.Node): boolean {
  let cur: ts.Node | undefined = n.parent;
  while (cur) {
    if (ts.isCallExpression(cur) && calleeName(cur) === "entity") return true;
    if (ts.isPropertyAccessExpression(cur) || ts.isCallExpression(cur) || ts.isArrayLiteralExpression(cur) || ts.isObjectLiteralExpression(cur) || ts.isPropertyAssignment(cur) || ts.isParenthesizedExpression(cur)) {
      cur = cur.parent;
      continue;
    }
    return false;
  }
  return false;
}

// ───────────────────────────── invar.config.ts ─────────────────────────────

const CONFIG_NAMES = ["invar.config.ts", "invar.config.mts", "invar.config.js", "invar.config.mjs"];

/** Statically loads `invar.config.ts` from `rootDir` (or an in-memory `files` map). */
export function loadInvarConfig(rootDir: string, files?: Readonly<Record<string, string>>): InvarConfig | undefined {
  for (const name of CONFIG_NAMES) {
    let text: string | undefined;
    if (files) text = files[name];
    else {
      const p = path.join(rootDir, name);
      text = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : undefined;
    }
    if (text === undefined) continue;
    const sf = ts.createSourceFile(path.join(rootDir, name), text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    return configFromSource(sf);
  }
  return undefined;
}

export function configFromSource(sf: ts.SourceFile): InvarConfig | undefined {
  const env: StaticEnv = { sf };
  let value: Json | undefined;
  for (const st of sf.statements) {
    if (ts.isExportAssignment(st)) value = staticJson(st.expression, env);
    else if (ts.isVariableStatement(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && (d.name.text === "config" || d.name.text === "invarConfig") && d.initializer && value === undefined) value = staticJson(d.initializer, env);
      }
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as unknown as InvarConfig;
}

// ───────────────────────────── Constant hydrate lint ─────────────────────────────

export interface ConstantHydrateWarning {
  readonly file: string;
  readonly line: number;
  readonly col: number;
  /** Flow expression the hydrate is called on (e.g. `MilestoneLifecycle`). */
  readonly flow: string;
  /** Dotted state paths hydrated from constant literals. */
  readonly constantFields: readonly string[];
  /** True when every hydrated leaf is a constant (the hydrate proves nothing about real data). */
  readonly allConstant: boolean;
  readonly message: string;
}

function hydrateLeaves(e0: ts.Expression, prefix: string, out: Array<{ path: string; constant: boolean }>, depth = 0): void {
  const e = unwrapExpr(e0);
  if (depth > 8) return;
  if (ts.isObjectLiteralExpression(e)) {
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p)) hydrateLeaves(p.initializer, prefix ? `${prefix}.${p.name.getText()}` : p.name.getText(), out, depth + 1);
      else if (ts.isShorthandPropertyAssignment(p)) out.push({ path: prefix ? `${prefix}.${p.name.text}` : p.name.text, constant: false });
      else if (ts.isSpreadAssignment(p)) out.push({ path: `${prefix}.*`, constant: false });
    }
    return;
  }
  const lv = literalValue(e);
  const constant = lv !== NOT_LITERAL || ts.isNoSubstitutionTemplateLiteral(e) || (ts.isArrayLiteralExpression(e) && e.elements.every((x) => literalValue(x as ts.Expression) !== NOT_LITERAL));
  out.push({ path: prefix, constant });
}

/** Scans a source file for legacy `<Flow>.hydrate({...})` calls fed constant literals. */
export function constantHydratesInSource(sf: ts.SourceFile, rootDir: string): ConstantHydrateWarning[] {
  const out: ConstantHydrateWarning[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = unwrapExpr(n.expression);
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "hydrate" && n.arguments[0] && ts.isObjectLiteralExpression(unwrapExpr(n.arguments[0]))) {
        const arg = unwrapExpr(n.arguments[0]) as ts.ObjectLiteralExpression;
        const leaves: Array<{ path: string; constant: boolean }> = [];
        const sProp = arg.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "s") as ts.PropertyAssignment | undefined;
        hydrateLeaves(sProp ? sProp.initializer : arg, sProp ? "s" : "", leaves);
        const constants = leaves.filter((l) => l.constant).map((l) => l.path);
        if (constants.length > 0) {
          const { line, col } = lineCol(n);
          const flow = compactText(callee.expression, 60);
          const allConstant = constants.length === leaves.length;
          out.push({
            file: relFile(rootDir, sf.fileName),
            line,
            col,
            flow,
            constantFields: constants,
            allConstant,
            message: allConstant
              ? `${flow}.hydrate() is fed only constant literals (${constants.join(", ")}): the shadow state proves nothing about stored data. Prefer invar.rules.ts lifecycle()/row() rules verified against real writes.`
              : `${flow}.hydrate() hydrates ${constants.join(", ")} from constant literals instead of stored values; the proof only covers the constants.`,
          });
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Lint: legacy `defineFlow` `hydrate()` calls with constant literals across a project. */
export function detectConstantHydrates(rootDir: string, options: { files?: Readonly<Record<string, string>>; includeTests?: boolean } = {}): ConstantHydrateWarning[] {
  const root = path.resolve(rootDir);
  const out: ConstantHydrateWarning[] = [];
  const entries: Array<[string, string]> = [];
  if (options.files) {
    for (const [rel, text] of Object.entries(options.files)) entries.push([path.resolve(root, rel), text]);
  } else {
    const walk = (dir: string): void => {
      let list: fs.Dirent[];
      try {
        list = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of list) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          if (["node_modules", "dist", ".git", "build", ".next", "_generated"].includes(d.name) || d.name.startsWith(".")) continue;
          walk(full);
        } else if (/\.(ts|tsx|mts|cts)$/.test(d.name) && !d.name.endsWith(".d.ts")) {
          const text = fs.readFileSync(full, "utf8");
          if (text.includes(".hydrate(")) entries.push([full, text]);
        }
      }
    };
    walk(root);
  }
  for (const [abs, text] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const rel = relFile(root, abs);
    if (!isAnalyzedFile(rel, { includeTests: options.includeTests })) continue;
    if (!text.includes(".hydrate(")) continue;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TSX);
    out.push(...constantHydratesInSource(sf, root));
  }
  return out;
}
