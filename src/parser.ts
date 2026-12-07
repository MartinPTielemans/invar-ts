import * as fs from "node:fs";
import * as ts from "typescript";

export type FieldKind = "state" | "int" | "bool";
export interface ParamDef { name: string; kind: "int" | "bool"; min?: number; max?: number; }
export interface FieldSpec { name: string; kind: FieldKind; initialExpr?: ts.Expression; initialLiteral?: string | number | boolean; }
export interface ActorGroupSpec { name: string; count: number; fields: FieldSpec[]; }
export interface CtxBindings { s?: string; args?: string; p?: string; d?: string; actor?: string; others?: string; actors?: string; }
export interface LocalBinding { name: string; init: ts.Expression; }
export interface ParsedFnBody { locals: LocalBinding[]; returnExpr: ts.Expression; }
export interface ParsedDerived { name: string; bindings: CtxBindings; fnBody: ParsedFnBody; source: string; }
export interface ParsedInvariant { name: string; bindings: CtxBindings; fnBody: ParsedFnBody; source: string; }
export interface ArgFieldSpec { name: string; kind: "int" | "bool"; }
export interface ParsedTransition {
  name: string;
  from: string[];
  to?: string;
  actorGroup?: string;
  args: ArgFieldSpec[];
  guard?: { bindings: CtxBindings; fnBody: ParsedFnBody };
  apply: { bindings: CtxBindings; locals: LocalBinding[]; updates: Record<string, ts.Expression> };
  applyActor?: { bindings: CtxBindings; locals: LocalBinding[]; updates: Record<string, ts.Expression> };
}
export interface ActionInstance { t: ParsedTransition; actorIndex?: number; label: string; }
export interface ParsedFlow {
  name: string;
  exportName?: string;
  filePath: string;
  states: string[];
  params: ParamDef[];
  actors: ActorGroupSpec[];
  derived: ParsedDerived[];
  initialParamName?: string;
  fields: FieldSpec[];
  invariants: ParsedInvariant[];
  transitions: ParsedTransition[];
}

const CTX_KEYS = new Set(["s", "args", "p", "d", "actor", "others", "actors"]);

export function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) cur = cur.expression;
  return cur;
}

function propName(n: ts.PropertyName): string {
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text;
  throw new Error(`Unsupported property name: ${n.getText()}`);
}

function asObj(expr: ts.Expression | undefined, label: string): ts.ObjectLiteralExpression {
  if (!expr) throw new Error(`Missing ${label}`);
  const e = unwrap(expr);
  if (!ts.isObjectLiteralExpression(e)) throw new Error(`${label} must be an object literal`);
  return e;
}

function asArr(expr: ts.Expression | undefined, label: string): ts.ArrayLiteralExpression {
  if (!expr) throw new Error(`Missing ${label}`);
  const e = unwrap(expr);
  if (!ts.isArrayLiteralExpression(e)) throw new Error(`${label} must be an array literal`);
  return e;
}

function asArrow(expr: ts.Expression | undefined, label: string): ts.ArrowFunction {
  if (!expr) throw new Error(`Missing ${label}`);
  const e = unwrap(expr);
  if (!ts.isArrowFunction(e)) throw new Error(`${label} must be an arrow function`);
  return e;
}

function objProps(obj: ts.ObjectLiteralExpression): Map<string, ts.Expression> {
  const m = new Map<string, ts.Expression>();
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p)) m.set(propName(p.name), p.initializer);
    else if (ts.isShorthandPropertyAssignment(p)) m.set(p.name.text, p.name);
  }
  return m;
}

function objUpdates(obj: ts.ObjectLiteralExpression): Record<string, ts.Expression> {
  const out: Record<string, ts.Expression> = {};
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) continue;
    if (ts.isPropertyAssignment(p)) out[propName(p.name)] = unwrap(p.initializer);
    else if (ts.isShorthandPropertyAssignment(p)) out[p.name.text] = p.name;
  }
  return out;
}

function parseFnBody(fn: ts.ArrowFunction, sf: ts.SourceFile): ParsedFnBody {
  if (!ts.isBlock(fn.body)) return { locals: [], returnExpr: unwrap(fn.body) };
  const locals: LocalBinding[] = [];
  for (const stmt of fn.body.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) throw new Error(`Unsupported local: ${d.getText(sf)}`);
        locals.push({ name: d.name.text, init: unwrap(d.initializer) });
      }
    } else if (ts.isReturnStatement(stmt) && stmt.expression) {
      return { locals, returnExpr: unwrap(stmt.expression) };
    } else {
      throw new Error(`Unsupported statement in proof block: ${stmt.getText(sf)}`);
    }
  }
  throw new Error(`Missing return in proof block: ${fn.getText(sf)}`);
}

function parseLit(expr: ts.Expression): string | number | boolean {
  const e = unwrap(expr);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
    return -Number(e.operand.text);
  }
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  throw new Error(`Expected literal, got: ${e.getText()}`);
}

function tryLit(expr: ts.Expression): string | number | boolean | undefined {
  try { return parseLit(expr); } catch { return undefined; }
}

function parseBindings(fn: ts.ArrowFunction, sf: ts.SourceFile): CtxBindings {
  const b: CtxBindings = {};
  const first = fn.parameters[0];
  if (!first) return b;
  if (!ts.isObjectBindingPattern(first.name)) {
    b.s = first.name.getText(sf);
    return b;
  }
  for (const el of first.name.elements) {
    const key = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf);
    if (CTX_KEYS.has(key)) (b as Record<string, string>)[key] = el.name.getText(sf);
  }
  return b;
}

function fieldKind(name: string, expr: ts.Expression): FieldKind {
  if (name === "status") return "state";
  const lit = tryLit(expr);
  if (typeof lit === "boolean") return "bool";
  if (typeof lit === "number") return "int";
  return ts.isAsExpression(expr) && expr.type.getText() === "boolean" ? "bool" : "int";
}

function unwrapTransitionObj(expr: ts.Expression): ts.ObjectLiteralExpression {
  const e = unwrap(expr);
  if (ts.isObjectLiteralExpression(e)) return e;
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "on" && e.arguments[0]) {
    return asObj(e.arguments[0], "t.on(...)");
  }
  throw new Error(`Transition must be object literal or t.on({ ... }): ${expr.getText()}`);
}

export function parseFlowsFromSource(sourceText: string, filePath: string): ParsedFlow[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const flows: ParsedFlow[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "defineFlow" && node.arguments[0]) {
      const arg = unwrap(node.arguments[0]);
      if (ts.isObjectLiteralExpression(arg)) {
        const exportName =
          ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
            ? node.parent.name.text
            : undefined;
        flows.push(parseFlowObj(arg, filePath, sf, exportName));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return flows;
}

export function parseFlowsFromFile(filePath: string): ParsedFlow[] {
  return parseFlowsFromSource(fs.readFileSync(filePath, "utf8"), filePath);
}

function parseFlowObj(obj: ts.ObjectLiteralExpression, filePath: string, sf: ts.SourceFile, exportName?: string): ParsedFlow {
  const props = objProps(obj);
  const name = props.get("name") ? String(parseLit(props.get("name")!)) : "UnnamedFlow";
  const states = asArr(props.get("states"), `[${name}].states`).elements.map((e) => String(parseLit(e)));

  const params: ParamDef[] = [];
  if (props.has("params")) {
    for (const [pName, specExpr] of objProps(asObj(props.get("params"), "params"))) {
      const sp = objProps(asObj(specExpr, `params.${pName}`));
      params.push({
        name: pName,
        kind: sp.has("type") ? (String(parseLit(sp.get("type")!)) as "int" | "bool") : "int",
        min: sp.has("min") ? Number(parseLit(sp.get("min")!)) : undefined,
        max: sp.has("max") ? Number(parseLit(sp.get("max")!)) : undefined,
      });
    }
  }

  const actors: ActorGroupSpec[] = [];
  if (props.has("actors")) {
    for (const [gName, gExpr] of objProps(asObj(props.get("actors"), "actors"))) {
      const gp = objProps(asObj(gExpr, `actors.${gName}`));
      const aFields: FieldSpec[] = [];
      for (const [fName, fExpr] of objProps(asObj(gp.get("initial"), `actors.${gName}.initial`))) {
        const v = parseLit(fExpr);
        aFields.push({ name: fName, kind: typeof v === "boolean" ? "bool" : "int", initialLiteral: v });
      }
      actors.push({ name: gName, count: Number(parseLit(gp.get("count")!)), fields: aFields });
    }
  }

  const initRaw = unwrap(props.get("initial")!);
  const initialParamName = ts.isArrowFunction(initRaw) ? initRaw.parameters[0]?.name.getText(sf) : undefined;
  const initObj = ts.isArrowFunction(initRaw)
    ? asObj(parseFnBody(initRaw, sf).returnExpr, "initial()")
    : asObj(initRaw, "initial");

  const fields: FieldSpec[] = [];
  for (const [fName, fExpr] of objProps(initObj)) {
    const lit = tryLit(fExpr);
    fields.push({ name: fName, kind: fieldKind(fName, fExpr), initialLiteral: lit, initialExpr: lit === undefined ? unwrap(fExpr) : undefined });
  }

  const derived: ParsedDerived[] = [];
  if (props.has("derived")) {
    for (const [dName, fnExpr] of objProps(asObj(props.get("derived"), "derived"))) {
      const fn = asArrow(fnExpr, `derived.${dName}`);
      derived.push({ name: dName, bindings: parseBindings(fn, sf), fnBody: parseFnBody(fn, sf), source: fn.body.getText(sf).replace(/\s+/g, " ") });
    }
  }

  const invariants: ParsedInvariant[] = [];
  for (const [iName, fnExpr] of objProps(asObj(props.get("invariants"), "invariants"))) {
    const fn = asArrow(fnExpr, `invariants.${iName}`);
    const fnBody = parseFnBody(fn, sf);
    invariants.push({ name: iName, bindings: parseBindings(fn, sf), fnBody, source: fnBody.returnExpr.getText(sf).replace(/\s+/g, " ") });
  }

  const transRaw = unwrap(props.get("transitions")!);
  const transObj = ts.isArrowFunction(transRaw)
    ? asObj(parseFnBody(transRaw, sf).returnExpr, "transitions()")
    : asObj(transRaw, "transitions");

  const transitions: ParsedTransition[] = [];
  for (const [tName, tVal] of objProps(transObj)) {
    const tp = objProps(unwrapTransitionObj(tVal));
    const from = asArr(tp.get("from"), `${tName}.from`).elements.map((e) => String(parseLit(e)));
    const to = tp.has("to") ? String(parseLit(tp.get("to")!)) : undefined;
    const actorGroup = tp.has("actor") ? String(parseLit(tp.get("actor")!)) : undefined;
    const args: ArgFieldSpec[] = tp.has("args")
      ? [...objProps(asObj(tp.get("args"), `${tName}.args`)).entries()].map(([aName, e]) => ({
          name: aName,
          kind: String(parseLit(e)) as "int" | "bool",
        }))
      : [];

    const guard = tp.has("guard")
      ? (() => {
          const fn = asArrow(tp.get("guard"), `${tName}.guard`);
          return { bindings: parseBindings(fn, sf), fnBody: parseFnBody(fn, sf) };
        })()
      : undefined;

    const applyFn = asArrow(tp.get("apply"), `${tName}.apply`);
    const applyParsed = parseFnBody(applyFn, sf);
    const apply = {
      bindings: parseBindings(applyFn, sf),
      locals: applyParsed.locals,
      updates: objUpdates(asObj(applyParsed.returnExpr, `${tName}.apply return`)),
    };

    const applyActor = tp.has("applyActor")
      ? (() => {
          const fn = asArrow(tp.get("applyActor"), `${tName}.applyActor`);
          const parsed = parseFnBody(fn, sf);
          return {
            bindings: parseBindings(fn, sf),
            locals: parsed.locals,
            updates: objUpdates(asObj(parsed.returnExpr, `${tName}.applyActor return`)),
          };
        })()
      : undefined;

    transitions.push({ name: tName, from, to, actorGroup, args, guard, apply, applyActor });
  }

  return { name, ...(exportName ? { exportName } : {}), filePath, states, params, actors, derived, initialParamName, fields, invariants, transitions };
}
