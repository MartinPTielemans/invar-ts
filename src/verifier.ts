import * as fs from "node:fs";
import * as ts from "typescript";
import { init as initZ3 } from "z3-solver";

type FieldKind = "state" | "int" | "bool";

interface ParamDef {
  name: string;
  kind: "int" | "bool";
  min?: number;
  max?: number;
}

interface FieldSpec {
  name: string;
  kind: FieldKind;
  initialExpr?: ts.Expression;
  initialLiteral?: string | number | boolean;
}

interface ActorGroupSpec {
  name: string;
  count: number;
  fields: FieldSpec[];
}

interface CtxBindings {
  s?: string;
  args?: string;
  p?: string;
  d?: string;
  actor?: string;
  others?: string;
  actors?: string;
}

interface LocalBinding {
  name: string;
  init: ts.Expression;
}

interface ParsedFnBody {
  locals: LocalBinding[];
  returnExpr: ts.Expression;
}

interface ParsedDerived {
  name: string;
  bindings: CtxBindings;
  fnBody: ParsedFnBody;
  source: string;
}

interface ParsedInvariant {
  name: string;
  bindings: CtxBindings;
  fnBody: ParsedFnBody;
  source: string;
}

interface ArgFieldSpec {
  name: string;
  kind: "int" | "bool";
}

interface ParsedTransition {
  name: string;
  from: string[];
  to?: string;
  actorGroup?: string;
  args: ArgFieldSpec[];
  guard?: {
    bindings: CtxBindings;
    fnBody: ParsedFnBody;
  };
  apply: {
    bindings: CtxBindings;
    locals: LocalBinding[];
    updates: Record<string, ts.Expression>;
  };
  applyActor?: {
    bindings: CtxBindings;
    locals: LocalBinding[];
    updates: Record<string, ts.Expression>;
  };
}

export interface ParsedFlow {
  name: string;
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

export interface DecodedSnapshot {
  s: Record<string, string | number | boolean>;
  actors?: Record<string, Record<string, string | number | boolean>[]>;
}

export interface TraceStep {
  action: string;
  actorLabel?: string;
  args?: Record<string, number | boolean>;
  snapshot: DecodedSnapshot;
}

export interface InvariantResult {
  name: string;
  source: string;
  status: "proven" | "violated" | "not_inductive";
  durationMs: number;
  trace?: {
    params: Record<string, number | boolean>;
    initial: DecodedSnapshot;
    steps: TraceStep[];
  };
  inductiveWitness?: {
    action: string;
    actorLabel?: string;
    args?: Record<string, number | boolean>;
    params: Record<string, number | boolean>;
    before: DecodedSnapshot;
    after: DecodedSnapshot;
  };
}

export interface ReachabilityResult {
  transition: string;
  reachable: boolean;
  minSteps?: number;
}

export interface FlowVerificationReport {
  flowName: string;
  filePath: string;
  stateCount: number;
  paramCount: number;
  derivedCount: number;
  actorSummary: string[];
  transitionCount: number;
  results: InvariantResult[];
  reachability: ReachabilityResult[];
  totalDurationMs: number;
}

export interface InvariantDiffEntry {
  name: string;
  status: "equivalent" | "strengthened" | "weakened" | "incomparable" | "added" | "removed";
  baseSource?: string;
  headSource?: string;
  weakeningWitness?: {
    params: Record<string, number | boolean>;
    snapshot: DecodedSnapshot;
  };
}

export interface FlowDiffReport {
  flowName: string;
  baseLabel: string;
  headLabel: string;
  entries: InvariantDiffEntry[];
  durationMs: number;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function getPropName(name: ts.PropertyName): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  throw new Error(`Unsupported property name: ${name.getText()}`);
}

function getObjectProps(obj: ts.ObjectLiteralExpression): Map<string, ts.Expression> {
  const map = new Map<string, ts.Expression>();
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop)) {
      map.set(getPropName(prop.name), prop.initializer);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      map.set(prop.name.text, prop.name);
    }
  }
  return map;
}

function parseFnBody(fn: ts.ArrowFunction, sf: ts.SourceFile): ParsedFnBody {
  if (ts.isBlock(fn.body)) {
    const locals: LocalBinding[] = [];
    for (const stmt of fn.body.statements) {
      if (ts.isVariableStatement(stmt)) {
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(decl.name) || !decl.initializer) {
            throw new Error(`Unsupported local declaration: ${decl.getText(sf)}`);
          }
          locals.push({ name: decl.name.text, init: unwrap(decl.initializer) });
        }
      } else if (ts.isReturnStatement(stmt) && stmt.expression) {
        return { locals, returnExpr: unwrap(stmt.expression) };
      } else {
        throw new Error(`Unsupported statement in proof function block: ${stmt.getText(sf)}`);
      }
    }
    throw new Error(`Expected return statement in block: ${fn.getText(sf)}`);
  }
  return { locals: [], returnExpr: unwrap(fn.body) };
}

function parseLiteral(expr: ts.Expression): string | number | boolean {
  const e = unwrap(expr);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (
    ts.isPrefixUnaryExpression(e) &&
    e.operator === ts.SyntaxKind.MinusToken &&
    ts.isNumericLiteral(e.operand)
  ) {
    return -Number(e.operand.text);
  }
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  throw new Error(`Expected literal value, got: ${e.getText()}`);
}

function tryParseLiteral(expr: ts.Expression): string | number | boolean | undefined {
  try {
    return parseLiteral(expr);
  } catch {
    return undefined;
  }
}

function parseCtxBindings(fn: ts.ArrowFunction, sf: ts.SourceFile): CtxBindings {
  const bindings: CtxBindings = {};
  const firstParam = fn.parameters[0];
  if (!firstParam) return bindings;

  if (ts.isObjectBindingPattern(firstParam.name)) {
    for (const el of firstParam.name.elements) {
      const propKey = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf);
      const localName = el.name.getText(sf);
      if (
        propKey === "s" ||
        propKey === "args" ||
        propKey === "p" ||
        propKey === "d" ||
        propKey === "actor" ||
        propKey === "others" ||
        propKey === "actors"
      ) {
        bindings[propKey] = localName;
      }
    }
  } else {
    bindings.s = firstParam.name.getText(sf);
  }
  return bindings;
}

function parseObjectUpdates(obj: ts.ObjectLiteralExpression): Record<string, ts.Expression> {
  const updates: Record<string, ts.Expression> = {};
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) continue;
    if (ts.isPropertyAssignment(p)) {
      updates[getPropName(p.name)] = unwrap(p.initializer);
    } else if (ts.isShorthandPropertyAssignment(p)) {
      updates[p.name.text] = p.name;
    }
  }
  return updates;
}

function inferFieldKind(fieldName: string, expr: ts.Expression): FieldKind {
  if (fieldName === "status") return "state";
  const lit = tryParseLiteral(expr);
  if (typeof lit === "boolean") return "bool";
  if (typeof lit === "number") return "int";
  if (ts.isAsExpression(expr)) {
    const t = expr.type.getText();
    if (t === "boolean") return "bool";
    if (t === "number") return "int";
  }
  return "int";
}

export function parseFlowsFromSource(sourceText: string, filePath: string): ParsedFlow[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const flows: ParsedFlow[] = [];

  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "defineFlow" &&
      node.arguments.length >= 1
    ) {
      const arg = unwrap(node.arguments[0]);
      if (ts.isObjectLiteralExpression(arg)) {
        flows.push(parseFlowObject(arg, filePath, sf));
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return flows;
}

export function parseFlowsFromFile(filePath: string): ParsedFlow[] {
  const sourceText = fs.readFileSync(filePath, "utf8");
  return parseFlowsFromSource(sourceText, filePath);
}

function unwrapTransitionDefExpr(expr: ts.Expression): ts.ObjectLiteralExpression {
  const e = unwrap(expr);
  if (ts.isObjectLiteralExpression(e)) return e;
  // Support `t.on({ ... })`
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === "on" &&
    e.arguments.length >= 1
  ) {
    const inner = unwrap(e.arguments[0]);
    if (ts.isObjectLiteralExpression(inner)) return inner;
  }
  throw new Error(`Transition definition must be an object literal or t.on({ ... }): ${expr.getText()}`);
}

function parseFlowObject(
  obj: ts.ObjectLiteralExpression,
  filePath: string,
  sf: ts.SourceFile,
): ParsedFlow {
  const props = getObjectProps(obj);

  const nameExpr = props.get("name");
  const name = nameExpr ? String(parseLiteral(nameExpr)) : "UnnamedFlow";

  const statesExpr = props.get("states");
  if (!statesExpr) throw new Error(`[${name}] Missing "states" array`);
  const statesArr = unwrap(statesExpr);
  if (!ts.isArrayLiteralExpression(statesArr)) {
    throw new Error(`[${name}] "states" must be an array literal`);
  }
  const states = statesArr.elements.map((el) => String(parseLiteral(el)));

  const params: ParamDef[] = [];
  const paramsExpr = props.get("params");
  if (paramsExpr) {
    const pObj = unwrap(paramsExpr);
    if (!ts.isObjectLiteralExpression(pObj)) {
      throw new Error(`[${name}] "params" must be an object literal`);
    }
    for (const [pName, specExpr] of getObjectProps(pObj)) {
      const specObj = unwrap(specExpr);
      if (!ts.isObjectLiteralExpression(specObj)) {
        throw new Error(`[${name}] Param "${pName}" must be an object literal`);
      }
      const sp = getObjectProps(specObj);
      const kind = sp.get("type") ? (String(parseLiteral(sp.get("type")!)) as "int" | "bool") : "int";
      const min = sp.get("min") ? Number(parseLiteral(sp.get("min")!)) : undefined;
      const max = sp.get("max") ? Number(parseLiteral(sp.get("max")!)) : undefined;
      params.push({ name: pName, kind, min, max });
    }
  }

  const actors: ActorGroupSpec[] = [];
  const actorsExpr = props.get("actors");
  if (actorsExpr) {
    const aObj = unwrap(actorsExpr);
    if (!ts.isObjectLiteralExpression(aObj)) {
      throw new Error(`[${name}] "actors" must be an object literal`);
    }
    for (const [groupName, groupExpr] of getObjectProps(aObj)) {
      const gObj = unwrap(groupExpr);
      if (!ts.isObjectLiteralExpression(gObj)) {
        throw new Error(`[${name}] Actor group "${groupName}" must be an object literal`);
      }
      const gp = getObjectProps(gObj);
      const count = Number(parseLiteral(gp.get("count")!));
      const initObj = unwrap(gp.get("initial")!);
      if (!ts.isObjectLiteralExpression(initObj)) {
        throw new Error(`[${name}] Actor group "${groupName}" initial must be an object literal`);
      }
      const aFields: FieldSpec[] = [];
      for (const [fName, fExpr] of getObjectProps(initObj)) {
        const val = parseLiteral(fExpr);
        const kind: FieldKind = typeof val === "boolean" ? "bool" : "int";
        aFields.push({ name: fName, kind, initialLiteral: val });
      }
      actors.push({ name: groupName, count, fields: aFields });
    }
  }

  const initialExpr = props.get("initial");
  if (!initialExpr) throw new Error(`[${name}] Missing "initial"`);
  const unwrappedInit = unwrap(initialExpr);
  let initialObj: ts.ObjectLiteralExpression;
  let initialParamName: string | undefined;
  if (ts.isArrowFunction(unwrappedInit)) {
    initialParamName = unwrappedInit.parameters[0]?.name.getText(sf);
    const body = parseFnBody(unwrappedInit, sf).returnExpr;
    if (!ts.isObjectLiteralExpression(body)) {
      throw new Error(`[${name}] "initial" arrow function must return an object literal`);
    }
    initialObj = body;
  } else if (ts.isObjectLiteralExpression(unwrappedInit)) {
    initialObj = unwrappedInit;
  } else {
    throw new Error(`[${name}] "initial" must be an object literal or arrow function`);
  }

  const fields: FieldSpec[] = [];
  for (const [fName, fExpr] of getObjectProps(initialObj)) {
    const kind = inferFieldKind(fName, fExpr);
    const lit = tryParseLiteral(fExpr);
    fields.push({
      name: fName,
      kind,
      initialLiteral: lit,
      initialExpr: lit === undefined ? unwrap(fExpr) : undefined,
    });
  }

  const derived: ParsedDerived[] = [];
  const derivedExpr = props.get("derived");
  if (derivedExpr) {
    const dObj = unwrap(derivedExpr);
    if (!ts.isObjectLiteralExpression(dObj)) {
      throw new Error(`[${name}] "derived" must be an object literal`);
    }
    for (const [dName, fnExpr] of getObjectProps(dObj)) {
      const fn = unwrap(fnExpr);
      if (!ts.isArrowFunction(fn)) {
        throw new Error(`[${name}] Derived field "${dName}" must be an arrow function`);
      }
      const fnBody = parseFnBody(fn, sf);
      derived.push({
        name: dName,
        bindings: parseCtxBindings(fn, sf),
        fnBody,
        source: fn.body.getText(sf).replace(/\s+/g, " "),
      });
    }
  }

  const invExpr = props.get("invariants");
  if (!invExpr) throw new Error(`[${name}] Missing "invariants"`);
  const invObj = unwrap(invExpr);
  if (!ts.isObjectLiteralExpression(invObj)) {
    throw new Error(`[${name}] "invariants" must be an object literal`);
  }
  const invariants: ParsedInvariant[] = [];
  for (const [invName, fnExpr] of getObjectProps(invObj)) {
    const fn = unwrap(fnExpr);
    if (!ts.isArrowFunction(fn)) {
      throw new Error(`[${name}] Invariant "${invName}" must be an arrow function`);
    }
    const fnBody = parseFnBody(fn, sf);
    invariants.push({
      name: invName,
      bindings: parseCtxBindings(fn, sf),
      fnBody,
      source: fnBody.returnExpr.getText(sf).replace(/\s+/g, " "),
    });
  }

  const transExpr = props.get("transitions");
  if (!transExpr) throw new Error(`[${name}] Missing "transitions"`);
  const unwrappedTrans = unwrap(transExpr);
  let transObj: ts.ObjectLiteralExpression;
  if (ts.isArrowFunction(unwrappedTrans)) {
    const body = parseFnBody(unwrappedTrans, sf).returnExpr;
    if (!ts.isObjectLiteralExpression(body)) {
      throw new Error(`[${name}] "transitions" builder must return an object literal`);
    }
    transObj = body;
  } else if (ts.isObjectLiteralExpression(unwrappedTrans)) {
    transObj = unwrappedTrans;
  } else {
    throw new Error(`[${name}] "transitions" must be an object literal or (t) => ({ ... })`);
  }

  const transitions: ParsedTransition[] = [];
  for (const [tName, tVal] of getObjectProps(transObj)) {
    const tObj = unwrapTransitionDefExpr(tVal);
    const tProps = getObjectProps(tObj);
    const fromArr = unwrap(tProps.get("from")!);
    if (!ts.isArrayLiteralExpression(fromArr)) {
      throw new Error(`[${name}] Transition "${tName}" "from" must be an array literal`);
    }
    const from = fromArr.elements.map((e) => String(parseLiteral(e)));
    const to = tProps.get("to") ? String(parseLiteral(tProps.get("to")!)) : undefined;
    const actorGroup = tProps.get("actor") ? String(parseLiteral(tProps.get("actor")!)) : undefined;

    const args: ArgFieldSpec[] = [];
    const argsExpr = tProps.get("args");
    if (argsExpr) {
      const aObj = unwrap(argsExpr);
      if (!ts.isObjectLiteralExpression(aObj)) {
        throw new Error(`[${name}] Transition "${tName}" "args" must be an object literal`);
      }
      for (const [aName, aTypeExpr] of getObjectProps(aObj)) {
        const kind = String(parseLiteral(aTypeExpr)) as "int" | "bool";
        args.push({ name: aName, kind });
      }
    }

    let guard: ParsedTransition["guard"];
    if (tProps.get("guard")) {
      const fn = unwrap(tProps.get("guard")!);
      if (!ts.isArrowFunction(fn)) {
        throw new Error(`[${name}] Transition "${tName}" guard must be an arrow function`);
      }
      guard = {
        bindings: parseCtxBindings(fn, sf),
        fnBody: parseFnBody(fn, sf),
      };
    }

    const applyFn = unwrap(tProps.get("apply")!);
    if (!ts.isArrowFunction(applyFn)) {
      throw new Error(`[${name}] Transition "${tName}" apply must be an arrow function`);
    }
    const applyParsed = parseFnBody(applyFn, sf);
    if (!ts.isObjectLiteralExpression(applyParsed.returnExpr)) {
      throw new Error(`[${name}] Transition "${tName}" apply must return an object literal`);
    }

    let applyActor: ParsedTransition["applyActor"];
    if (tProps.get("applyActor")) {
      const aFn = unwrap(tProps.get("applyActor")!);
      if (!ts.isArrowFunction(aFn)) {
        throw new Error(`[${name}] Transition "${tName}" applyActor must be an arrow function`);
      }
      const aParsed = parseFnBody(aFn, sf);
      if (!ts.isObjectLiteralExpression(aParsed.returnExpr)) {
        throw new Error(`[${name}] Transition "${tName}" applyActor must return an object literal`);
      }
      applyActor = {
        bindings: parseCtxBindings(aFn, sf),
        locals: aParsed.locals,
        updates: parseObjectUpdates(aParsed.returnExpr),
      };
    }

    transitions.push({
      name: tName,
      from,
      to,
      actorGroup,
      args,
      guard,
      apply: {
        bindings: parseCtxBindings(applyFn, sf),
        locals: applyParsed.locals,
        updates: parseObjectUpdates(applyParsed.returnExpr),
      },
      applyActor,
    });
  }

  return {
    name,
    filePath,
    states,
    params,
    actors,
    derived,
    initialParamName,
    fields,
    invariants,
    transitions,
  };
}

interface SymbolicSnapshot {
  s: Record<string, any>;
  actors: Record<string, Record<string, any>[]>;
}

interface ActionInstance {
  t: ParsedTransition;
  actorIndex?: number;
  label: string;
}

interface CompileEnv {
  bindings: CtxBindings;
  snap: SymbolicSnapshot;
  pVars: Record<string, any>;
  derivedVars?: Record<string, any>;
  argVars?: Record<string, any>;
  actorGroup?: string;
  actorIndex?: number;
  actorLocals?: Record<string, Record<string, any>>;
  scalarLocals?: Record<string, any>;
}

function buildFlowEncoder(Z3: any, flow: ParsedFlow) {
  const stateIndex = new Map<string, number>();
  flow.states.forEach((st, i) => stateIndex.set(st, i));

  function makeParamVars(prefix: string): Record<string, any> {
    const out: Record<string, any> = {};
    for (const p of flow.params) {
      out[p.name] =
        p.kind === "bool"
          ? Z3.Bool.const(`${prefix}_p_${p.name}`)
          : Z3.Int.const(`${prefix}_p_${p.name}`);
    }
    return out;
  }

  function paramConstraints(pVars: Record<string, any>): any[] {
    const out: any[] = [];
    for (const p of flow.params) {
      if (p.kind === "int") {
        if (p.min !== undefined) out.push(pVars[p.name].ge(Z3.Int.val(p.min)));
        if (p.max !== undefined) out.push(pVars[p.name].le(Z3.Int.val(p.max)));
      }
    }
    return out;
  }

  function makeSnapshotVars(prefix: string): SymbolicSnapshot {
    const s: Record<string, any> = {};
    for (const f of flow.fields) {
      s[f.name] =
        f.kind === "bool"
          ? Z3.Bool.const(`${prefix}_${f.name}`)
          : Z3.Int.const(`${prefix}_${f.name}`);
    }
    const actors: Record<string, Record<string, any>[]> = {};
    for (const g of flow.actors) {
      actors[g.name] = [];
      for (let i = 0; i < g.count; i++) {
        const av: Record<string, any> = {};
        for (const f of g.fields) {
          av[f.name] =
            f.kind === "bool"
              ? Z3.Bool.const(`${prefix}_a_${g.name}_${i}_${f.name}`)
              : Z3.Int.const(`${prefix}_a_${g.name}_${i}_${f.name}`);
        }
        actors[g.name].push(av);
      }
    }
    return { s, actors };
  }

  function domainConstraints(snap: SymbolicSnapshot): any[] {
    return [
      snap.s.status.ge(Z3.Int.val(0)),
      snap.s.status.lt(Z3.Int.val(flow.states.length)),
    ];
  }

  function resolveActorArray(target: ts.Expression, env: CompileEnv): Record<string, any>[] {
    const t = unwrap(target);
    if (ts.isIdentifier(t) && env.bindings.others && t.text === env.bindings.others) {
      if (!env.actorGroup || env.actorIndex === undefined) {
        throw new Error(`Referenced "others" outside an actor transition`);
      }
      return env.snap.actors[env.actorGroup].filter((_, i) => i !== env.actorIndex);
    }
    if (ts.isPropertyAccessExpression(t)) {
      const obj = unwrap(t.expression);
      if (ts.isIdentifier(obj) && env.bindings.actors && obj.text === env.bindings.actors) {
        const list = env.snap.actors[t.name.text];
        if (!list) throw new Error(`Unknown actor group "${t.name.text}"`);
        return list;
      }
    }
    throw new Error(`Expected actors.<group> or others, got: ${target.getText()}`);
  }

  function compileWithLocals(locals: LocalBinding[], env: CompileEnv): CompileEnv {
    if (locals.length === 0) return env;
    const scalarLocals = { ...(env.scalarLocals ?? {}) };
    let curEnv: CompileEnv = { ...env, scalarLocals };
    for (const l of locals) {
      scalarLocals[l.name] = compileExpr(l.init, curEnv);
      curEnv = { ...curEnv, scalarLocals };
    }
    return curEnv;
  }

  function compileDerived(snap: SymbolicSnapshot, pVars: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const d of flow.derived) {
      const env = compileWithLocals(d.fnBody.locals, {
        bindings: d.bindings,
        snap,
        pVars,
        derivedVars: out,
      });
      out[d.name] = compileExpr(d.fnBody.returnExpr, env);
    }
    return out;
  }

  function compileExpr(expr: ts.Expression, env: CompileEnv): any {
    const e = unwrap(expr);

    // `.filter((x) => pred).length`
    if (ts.isPropertyAccessExpression(e) && e.name.text === "length") {
      const inner = unwrap(e.expression);
      if (
        ts.isCallExpression(inner) &&
        ts.isPropertyAccessExpression(inner.expression) &&
        inner.expression.name.text === "filter" &&
        inner.arguments.length === 1
      ) {
        const items = resolveActorArray(inner.expression.expression, env);
        const cb = unwrap(inner.arguments[0]);
        if (!ts.isArrowFunction(cb)) throw new Error(`Expected arrow in .filter()`);
        const itemVarName = cb.parameters[0].name.getText();
        const predBody = ts.isBlock(cb.body)
          ? unwrap(cb.body.statements.find(ts.isReturnStatement)!.expression!)
          : unwrap(cb.body);
        let sum = Z3.Int.val(0);
        for (const item of items) {
          const predZ3 = compileExpr(predBody, {
            ...env,
            actorLocals: { ...(env.actorLocals ?? {}), [itemVarName]: item },
          });
          sum = sum.add(Z3.If(predZ3, Z3.Int.val(1), Z3.Int.val(0)));
        }
        return sum;
      }
    }

    // `.some((x) => pred)` / `.every((x) => pred)`
    if (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      (e.expression.name.text === "some" || e.expression.name.text === "every") &&
      e.arguments.length === 1
    ) {
      const method = e.expression.name.text;
      const items = resolveActorArray(e.expression.expression, env);
      const cb = unwrap(e.arguments[0]);
      if (!ts.isArrowFunction(cb)) throw new Error(`Expected arrow in .${method}()`);
      const itemVarName = cb.parameters[0].name.getText();
      const predBody = ts.isBlock(cb.body)
        ? unwrap(cb.body.statements.find(ts.isReturnStatement)!.expression!)
        : unwrap(cb.body);
      if (items.length === 0) return Z3.Bool.val(method === "every");
      const clauses = items.map((item) =>
        compileExpr(predBody, {
          ...env,
          actorLocals: { ...(env.actorLocals ?? {}), [itemVarName]: item },
        }),
      );
      return method === "some" ? Z3.Or(...clauses) : Z3.And(...clauses);
    }

    // `Math.max(a, b)` / `Math.min(a, b)`
    if (
      ts.isCallExpression(e) &&
      ts.isPropertyAccessExpression(e.expression) &&
      ts.isIdentifier(e.expression.expression) &&
      e.expression.expression.text === "Math" &&
      (e.expression.name.text === "max" || e.expression.name.text === "min") &&
      e.arguments.length === 2
    ) {
      const a = compileExpr(e.arguments[0], env);
      const b = compileExpr(e.arguments[1], env);
      return e.expression.name.text === "max" ? Z3.If(a.ge(b), a, b) : Z3.If(a.le(b), a, b);
    }

    if (ts.isIdentifier(e)) {
      if (env.scalarLocals && Object.prototype.hasOwnProperty.call(env.scalarLocals, e.text)) {
        return env.scalarLocals[e.text];
      }
      throw new Error(`Unknown identifier in proof expression: "${e.text}"`);
    }

    if (ts.isPropertyAccessExpression(e)) {
      const obj = unwrap(e.expression);
      const prop = e.name.text;
      if (ts.isIdentifier(obj)) {
        const name = obj.text;
        if (env.actorLocals && env.actorLocals[name]) {
          const v = env.actorLocals[name][prop];
          if (!v) throw new Error(`Unknown actor field "${prop}"`);
          return v;
        }
        if (env.bindings.s && name === env.bindings.s) {
          const v = env.snap.s[prop];
          if (!v) throw new Error(`Unknown state field "${prop}"`);
          return v;
        }
        if (env.bindings.p && name === env.bindings.p) {
          const v = env.pVars[prop];
          if (!v) throw new Error(`Unknown param "${prop}"`);
          return v;
        }
        if (env.bindings.d && name === env.bindings.d) {
          const v = env.derivedVars?.[prop];
          if (!v) throw new Error(`Unknown derived field "${prop}"`);
          return v;
        }
        if (env.bindings.args && name === env.bindings.args) {
          const v = env.argVars?.[prop];
          if (!v) throw new Error(`Unknown arg "${prop}"`);
          return v;
        }
        if (env.bindings.actor && name === env.bindings.actor) {
          if (!env.actorGroup || env.actorIndex === undefined) {
            throw new Error(`Referenced actor outside an actor transition`);
          }
          const v = env.snap.actors[env.actorGroup][env.actorIndex][prop];
          if (!v) throw new Error(`Unknown actor field "${prop}"`);
          return v;
        }
      }
      throw new Error(`Unsupported property access: ${e.getText()}`);
    }

    if (ts.isNumericLiteral(e)) return Z3.Int.val(Number(e.text));

    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
      const idx = stateIndex.get(e.text);
      if (idx === undefined) throw new Error(`Unknown state literal "${e.text}"`);
      return Z3.Int.val(idx);
    }

    if (e.kind === ts.SyntaxKind.TrueKeyword) return Z3.Bool.val(true);
    if (e.kind === ts.SyntaxKind.FalseKeyword) return Z3.Bool.val(false);

    if (ts.isPrefixUnaryExpression(e)) {
      const inner = compileExpr(e.operand, env);
      if (e.operator === ts.SyntaxKind.ExclamationToken) return Z3.Not(inner);
      if (e.operator === ts.SyntaxKind.MinusToken) return Z3.Int.val(0).sub(inner);
      throw new Error(`Unsupported unary op: ${e.getText()}`);
    }

    if (ts.isConditionalExpression(e)) {
      return Z3.If(
        compileExpr(e.condition, env),
        compileExpr(e.whenTrue, env),
        compileExpr(e.whenFalse, env),
      );
    }

    if (ts.isBinaryExpression(e)) {
      const l = compileExpr(e.left, env);
      const r = compileExpr(e.right, env);
      switch (e.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken:
          return l.add(r);
        case ts.SyntaxKind.MinusToken:
          return l.sub(r);
        case ts.SyntaxKind.AsteriskToken:
          return l.mul(r);
        case ts.SyntaxKind.LessThanToken:
          return l.lt(r);
        case ts.SyntaxKind.LessThanEqualsToken:
          return l.le(r);
        case ts.SyntaxKind.GreaterThanToken:
          return l.gt(r);
        case ts.SyntaxKind.GreaterThanEqualsToken:
          return l.ge(r);
        case ts.SyntaxKind.EqualsEqualsEqualsToken:
        case ts.SyntaxKind.EqualsEqualsToken:
          return l.eq(r);
        case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        case ts.SyntaxKind.ExclamationEqualsToken:
          return l.neq(r);
        case ts.SyntaxKind.AmpersandAmpersandToken:
          return Z3.And(l, r);
        case ts.SyntaxKind.BarBarToken:
          return Z3.Or(l, r);
        default:
          throw new Error(`Unsupported binary op: ${e.operatorToken.getText()}`);
      }
    }

    throw new Error(`Unsupported expression in proof DSL: ${e.getText()}`);
  }

  function initialConstraints(snap: SymbolicSnapshot, pVars: Record<string, any>): any[] {
    const out: any[] = [];
    for (const f of flow.fields) {
      if (f.initialExpr) {
        const rhs = compileExpr(f.initialExpr, {
          bindings: { p: flow.initialParamName ?? "p" },
          snap,
          pVars,
        });
        out.push(snap.s[f.name].eq(rhs));
      } else if (f.kind === "state") {
        out.push(snap.s[f.name].eq(Z3.Int.val(stateIndex.get(String(f.initialLiteral))!)));
      } else if (f.kind === "bool") {
        out.push(snap.s[f.name].eq(Z3.Bool.val(Boolean(f.initialLiteral))));
      } else {
        out.push(snap.s[f.name].eq(Z3.Int.val(Number(f.initialLiteral))));
      }
    }
    for (const g of flow.actors) {
      for (let i = 0; i < g.count; i++) {
        for (const f of g.fields) {
          if (f.kind === "bool") {
            out.push(snap.actors[g.name][i][f.name].eq(Z3.Bool.val(Boolean(f.initialLiteral))));
          } else {
            out.push(snap.actors[g.name][i][f.name].eq(Z3.Int.val(Number(f.initialLiteral))));
          }
        }
      }
    }
    return out;
  }

  function evalInvariant(inv: ParsedInvariant, snap: SymbolicSnapshot, pVars: Record<string, any>) {
    const derivedVars = compileDerived(snap, pVars);
    const env = compileWithLocals(inv.fnBody.locals, {
      bindings: inv.bindings,
      snap,
      pVars,
      derivedVars,
    });
    return compileExpr(inv.fnBody.returnExpr, env);
  }

  function makeArgVars(t: ParsedTransition, prefix: string): Record<string, any> {
    const out: Record<string, any> = {};
    for (const a of t.args) {
      out[a.name] =
        a.kind === "bool"
          ? Z3.Bool.const(`${prefix}_${a.name}`)
          : Z3.Int.const(`${prefix}_${a.name}`);
    }
    return out;
  }

  function transitionConstraint(
    inst: ActionInstance,
    pre: SymbolicSnapshot,
    argVars: Record<string, any>,
    pVars: Record<string, any>,
    post: SymbolicSnapshot,
  ) {
    const { t, actorIndex } = inst;
    const derivedVars = compileDerived(pre, pVars);
    const conds: any[] = [];
    conds.push(Z3.Or(...t.from.map((st) => pre.s.status.eq(Z3.Int.val(stateIndex.get(st)!)))));

    if (t.guard) {
      const gEnv = compileWithLocals(t.guard.fnBody.locals, {
        bindings: t.guard.bindings,
        snap: pre,
        pVars,
        derivedVars,
        argVars,
        actorGroup: t.actorGroup,
        actorIndex,
      });
      conds.push(compileExpr(t.guard.fnBody.returnExpr, gEnv));
    }

    const applyEnv = compileWithLocals(t.apply.locals, {
      bindings: t.apply.bindings,
      snap: pre,
      pVars,
      derivedVars,
      argVars,
      actorGroup: t.actorGroup,
      actorIndex,
    });

    for (const f of flow.fields) {
      if (f.name === "status" && t.to !== undefined) {
        conds.push(post.s.status.eq(Z3.Int.val(stateIndex.get(t.to)!)));
      } else if (t.apply.updates[f.name]) {
        conds.push(post.s[f.name].eq(compileExpr(t.apply.updates[f.name], applyEnv)));
      } else {
        conds.push(post.s[f.name].eq(pre.s[f.name]));
      }
    }

    const applyActorEnv = t.applyActor
      ? compileWithLocals(t.applyActor.locals, {
          bindings: t.applyActor.bindings,
          snap: pre,
          pVars,
          derivedVars,
          argVars,
          actorGroup: t.actorGroup,
          actorIndex,
        })
      : undefined;

    for (const g of flow.actors) {
      for (let i = 0; i < g.count; i++) {
        const isTarget = t.actorGroup === g.name && actorIndex === i && t.applyActor;
        for (const f of g.fields) {
          if (isTarget && t.applyActor!.updates[f.name]) {
            conds.push(
              post.actors[g.name][i][f.name].eq(
                compileExpr(t.applyActor!.updates[f.name], applyActorEnv!),
              ),
            );
          } else {
            conds.push(post.actors[g.name][i][f.name].eq(pre.actors[g.name][i][f.name]));
          }
        }
      }
    }

    return Z3.And(...conds);
  }

  function decodeParams(model: any, pVars: Record<string, any>): Record<string, number | boolean> {
    const out: Record<string, number | boolean> = {};
    for (const p of flow.params) {
      const val = model.eval(pVars[p.name], true).toString();
      out[p.name] = p.kind === "bool" ? val === "true" : Number(val);
    }
    return out;
  }

  function decodeSnapshot(model: any, snap: SymbolicSnapshot): DecodedSnapshot {
    const s: Record<string, string | number | boolean> = {};
    for (const f of flow.fields) {
      const val = model.eval(snap.s[f.name], true).toString();
      if (f.kind === "state") {
        const idx = Number(val);
        s[f.name] = flow.states[idx] ?? `?(${idx})`;
      } else if (f.kind === "bool") {
        s[f.name] = val === "true";
      } else {
        s[f.name] = Number(val);
      }
    }
    if (flow.actors.length === 0) return { s };
    const actors: Record<string, Record<string, string | number | boolean>[]> = {};
    for (const g of flow.actors) {
      actors[g.name] = [];
      for (let i = 0; i < g.count; i++) {
        const a: Record<string, string | number | boolean> = {};
        for (const f of g.fields) {
          const val = model.eval(snap.actors[g.name][i][f.name], true).toString();
          a[f.name] = f.kind === "bool" ? val === "true" : Number(val);
        }
        actors[g.name].push(a);
      }
    }
    return { s, actors };
  }

  function decodeArgs(model: any, t: ParsedTransition, argVars: Record<string, any>) {
    if (t.args.length === 0) return undefined;
    const out: Record<string, number | boolean> = {};
    for (const a of t.args) {
      const val = model.eval(argVars[a.name], true).toString();
      out[a.name] = a.kind === "bool" ? val === "true" : Number(val);
    }
    return out;
  }

  const actionInstances: ActionInstance[] = [];
  for (const t of flow.transitions) {
    if (t.actorGroup) {
      const group = flow.actors.find((g) => g.name === t.actorGroup);
      if (!group) throw new Error(`Transition "${t.name}" references unknown actor "${t.actorGroup}"`);
      for (let i = 0; i < group.count; i++) {
        actionInstances.push({ t, actorIndex: i, label: `${group.name}#${i}` });
      }
    } else {
      actionInstances.push({ t, label: "" });
    }
  }

  return {
    makeParamVars,
    paramConstraints,
    makeSnapshotVars,
    domainConstraints,
    initialConstraints,
    evalInvariant,
    makeArgVars,
    transitionConstraint,
    decodeParams,
    decodeSnapshot,
    decodeArgs,
    actionInstances,
  };
}

export async function verifyFlowFiles(
  filePaths: string[],
  options: { maxDepth?: number; checkReachability?: boolean } = {},
): Promise<FlowVerificationReport[]> {
  const maxDepth = options.maxDepth ?? 6;
  const checkReachability = options.checkReachability ?? true;
  const { Context, em } = await initZ3();
  const Z3: any = Context("main");
  const reports: FlowVerificationReport[] = [];

  try {
    for (const filePath of filePaths) {
      const flows = parseFlowsFromFile(filePath);
      for (const flow of flows) {
        reports.push(await verifySingleFlow(Z3, flow, maxDepth, checkReachability));
      }
    }
  } finally {
    if (em?.PThread?.terminateAllThreads) {
      em.PThread.terminateAllThreads();
    }
  }

  return reports;
}

async function verifySingleFlow(
  Z3: any,
  flow: ParsedFlow,
  maxDepth: number,
  checkReachability: boolean,
): Promise<FlowVerificationReport> {
  const flowStart = performance.now();
  const enc = buildFlowEncoder(Z3, flow);

  async function findShortestCounterexample(inv: ParsedInvariant) {
    for (let depth = 0; depth <= maxDepth; depth++) {
      const solver = new Z3.Solver();
      const pVars = enc.makeParamVars(`bmc_${inv.name}_${depth}`);
      for (const pc of enc.paramConstraints(pVars)) solver.add(pc);

      const snaps: SymbolicSnapshot[] = [];
      for (let k = 0; k <= depth; k++) {
        const snap = enc.makeSnapshotVars(`bmc_${inv.name}_${depth}_${k}`);
        snaps.push(snap);
        for (const dc of enc.domainConstraints(snap)) solver.add(dc);
      }
      for (const ic of enc.initialConstraints(snaps[0], pVars)) solver.add(ic);

      const acts: any[] = [];
      const argMaps: Record<string, any>[][] = [];

      for (let k = 0; k < depth; k++) {
        const act = Z3.Int.const(`act_${inv.name}_${depth}_${k}`);
        acts.push(act);
        solver.add(act.ge(Z3.Int.val(0)));
        solver.add(act.lt(Z3.Int.val(enc.actionInstances.length)));

        const stepArgs: Record<string, any>[] = [];
        for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
          const inst = enc.actionInstances[aIdx];
          const av = enc.makeArgVars(inst.t, `arg_${inv.name}_${depth}_${k}_${aIdx}`);
          stepArgs.push(av);
          solver.add(
            Z3.Implies(
              act.eq(Z3.Int.val(aIdx)),
              enc.transitionConstraint(inst, snaps[k], av, pVars, snaps[k + 1]),
            ),
          );
        }
        argMaps.push(stepArgs);
      }

      solver.add(Z3.Not(enc.evalInvariant(inv, snaps[depth], pVars)));

      if ((await solver.check()) === "sat") {
        const model = solver.model();
        const params = enc.decodeParams(model, pVars);
        const initial = enc.decodeSnapshot(model, snaps[0]);
        const steps: TraceStep[] = [];
        for (let k = 0; k < depth; k++) {
          const aIdx = Number(model.eval(acts[k], true).toString());
          const inst = enc.actionInstances[aIdx];
          steps.push({
            action: inst.t.name,
            actorLabel: inst.label || undefined,
            args: enc.decodeArgs(model, inst.t, argMaps[k][aIdx]),
            snapshot: enc.decodeSnapshot(model, snaps[k + 1]),
          });
        }
        return { params, initial, steps };
      }
    }
    return null;
  }

  const results: InvariantResult[] = [];

  for (const inv of flow.invariants) {
    const invStart = performance.now();

    const baseSolver = new Z3.Solver();
    const pBase = enc.makeParamVars(`base_${inv.name}`);
    for (const pc of enc.paramConstraints(pBase)) baseSolver.add(pc);
    const s0 = enc.makeSnapshotVars(`base_${inv.name}_0`);
    for (const ic of enc.initialConstraints(s0, pBase)) baseSolver.add(ic);
    baseSolver.add(Z3.Not(enc.evalInvariant(inv, s0, pBase)));

    if ((await baseSolver.check()) === "sat") {
      const m = baseSolver.model();
      results.push({
        name: inv.name,
        source: inv.source,
        status: "violated",
        durationMs: Math.round(performance.now() - invStart),
        trace: {
          params: enc.decodeParams(m, pBase),
          initial: enc.decodeSnapshot(m, s0),
          steps: [],
        },
      });
      continue;
    }

    let inductiveFailure: InvariantResult["inductiveWitness"] | null = null;
    for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
      const inst = enc.actionInstances[aIdx];
      const solver = new Z3.Solver();
      const pVars = enc.makeParamVars(`ind_${inv.name}_${aIdx}`);
      for (const pc of enc.paramConstraints(pVars)) solver.add(pc);

      const pre = enc.makeSnapshotVars(`pre_${inv.name}_${aIdx}`);
      const post = enc.makeSnapshotVars(`post_${inv.name}_${aIdx}`);
      for (const dc of enc.domainConstraints(pre)) solver.add(dc);
      for (const dc of enc.domainConstraints(post)) solver.add(dc);

      for (const assumption of flow.invariants) {
        solver.add(enc.evalInvariant(assumption, pre, pVars));
      }
      const argVars = enc.makeArgVars(inst.t, `iarg_${inv.name}_${aIdx}`);
      solver.add(enc.transitionConstraint(inst, pre, argVars, pVars, post));
      solver.add(Z3.Not(enc.evalInvariant(inv, post, pVars)));

      if ((await solver.check()) === "sat") {
        const m = solver.model();
        inductiveFailure = {
          action: inst.t.name,
          actorLabel: inst.label || undefined,
          args: enc.decodeArgs(m, inst.t, argVars),
          params: enc.decodeParams(m, pVars),
          before: enc.decodeSnapshot(m, pre),
          after: enc.decodeSnapshot(m, post),
        };
        break;
      }
    }

    if (!inductiveFailure) {
      results.push({
        name: inv.name,
        source: inv.source,
        status: "proven",
        durationMs: Math.round(performance.now() - invStart),
      });
      continue;
    }

    const trace = await findShortestCounterexample(inv);
    if (trace) {
      results.push({
        name: inv.name,
        source: inv.source,
        status: "violated",
        durationMs: Math.round(performance.now() - invStart),
        trace,
      });
    } else {
      results.push({
        name: inv.name,
        source: inv.source,
        status: "not_inductive",
        durationMs: Math.round(performance.now() - invStart),
        inductiveWitness: inductiveFailure,
      });
    }
  }

  const reachability: ReachabilityResult[] = [];
  if (checkReachability) {
    for (const t of flow.transitions) {
      const targetIndices = enc.actionInstances
        .map((inst, idx) => (inst.t.name === t.name ? idx : -1))
        .filter((i) => i >= 0);

      let foundStep: number | undefined;
      for (let depth = 1; depth <= maxDepth; depth++) {
        const solver = new Z3.Solver();
        const pVars = enc.makeParamVars(`reach_${t.name}_${depth}`);
        for (const pc of enc.paramConstraints(pVars)) solver.add(pc);

        const snaps: SymbolicSnapshot[] = [];
        for (let k = 0; k <= depth; k++) {
          const snap = enc.makeSnapshotVars(`reach_${t.name}_${depth}_${k}`);
          snaps.push(snap);
          for (const dc of enc.domainConstraints(snap)) solver.add(dc);
        }
        for (const ic of enc.initialConstraints(snaps[0], pVars)) solver.add(ic);

        let lastAct: any;
        for (let k = 0; k < depth; k++) {
          const act = Z3.Int.const(`ract_${t.name}_${depth}_${k}`);
          if (k === depth - 1) lastAct = act;
          solver.add(act.ge(Z3.Int.val(0)));
          solver.add(act.lt(Z3.Int.val(enc.actionInstances.length)));

          for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
            const inst = enc.actionInstances[aIdx];
            const av = enc.makeArgVars(inst.t, `rarg_${t.name}_${depth}_${k}_${aIdx}`);
            solver.add(
              Z3.Implies(
                act.eq(Z3.Int.val(aIdx)),
                enc.transitionConstraint(inst, snaps[k], av, pVars, snaps[k + 1]),
              ),
            );
          }
        }

        solver.add(Z3.Or(...targetIndices.map((idx) => lastAct.eq(Z3.Int.val(idx)))));
        if ((await solver.check()) === "sat") {
          foundStep = depth;
          break;
        }
      }

      reachability.push({
        transition: t.name,
        reachable: foundStep !== undefined,
        minSteps: foundStep,
      });
    }
  }

  return {
    flowName: flow.name,
    filePath: flow.filePath,
    stateCount: flow.states.length,
    paramCount: flow.params.length,
    derivedCount: flow.derived.length,
    actorSummary: flow.actors.map((a) => `${a.name}×${a.count}`),
    transitionCount: flow.transitions.length,
    results,
    reachability,
    totalDurationMs: Math.round(performance.now() - flowStart),
  };
}

export async function diffFlowSources(
  base: { source: string; label: string },
  head: { source: string; label: string },
): Promise<FlowDiffReport> {
  const start = performance.now();
  const baseFlows = parseFlowsFromSource(base.source, base.label);
  const headFlows = parseFlowsFromSource(head.source, head.label);
  if (baseFlows.length === 0 || headFlows.length === 0) {
    throw new Error("Both base and head sources must contain a defineFlow(...)");
  }
  const bFlow = baseFlows[0];
  const hFlow = headFlows[0];

  const { Context, em } = await initZ3();
  const Z3: any = Context("diff");
  const baseEnc = buildFlowEncoder(Z3, bFlow);
  const headEnc = buildFlowEncoder(Z3, hFlow);
  const entries: InvariantDiffEntry[] = [];

  try {
    const baseMap = new Map(bFlow.invariants.map((i) => [i.name, i]));
    const headMap = new Map(hFlow.invariants.map((i) => [i.name, i]));
    const allNames = new Set([...baseMap.keys(), ...headMap.keys()]);

    for (const name of allNames) {
      const bInv = baseMap.get(name);
      const hInv = headMap.get(name);
      if (bInv && !hInv) {
        entries.push({ name, status: "removed", baseSource: bInv.source });
        continue;
      }
      if (!bInv && hInv) {
        entries.push({ name, status: "added", headSource: hInv.source });
        continue;
      }
      if (!bInv || !hInv) continue;

      const pVars = baseEnc.makeParamVars(`diff_${name}`);
      const snap = baseEnc.makeSnapshotVars(`diff_${name}`);

      const sWeak = new Z3.Solver();
      for (const pc of baseEnc.paramConstraints(pVars)) sWeak.add(pc);
      for (const dc of baseEnc.domainConstraints(snap)) sWeak.add(dc);
      sWeak.add(headEnc.evalInvariant(hInv, snap, pVars));
      sWeak.add(Z3.Not(baseEnc.evalInvariant(bInv, snap, pVars)));
      const headAllowsForbidden = (await sWeak.check()) === "sat";
      const weakModel = headAllowsForbidden ? sWeak.model() : null;

      const sStrong = new Z3.Solver();
      for (const pc of baseEnc.paramConstraints(pVars)) sStrong.add(pc);
      for (const dc of baseEnc.domainConstraints(snap)) sStrong.add(dc);
      sStrong.add(baseEnc.evalInvariant(bInv, snap, pVars));
      sStrong.add(Z3.Not(headEnc.evalInvariant(hInv, snap, pVars)));
      const headTightens = (await sStrong.check()) === "sat";

      let status: InvariantDiffEntry["status"];
      if (!headAllowsForbidden && !headTightens) status = "equivalent";
      else if (!headAllowsForbidden && headTightens) status = "strengthened";
      else if (headAllowsForbidden && !headTightens) status = "weakened";
      else status = "incomparable";

      entries.push({
        name,
        status,
        baseSource: bInv.source,
        headSource: hInv.source,
        weakeningWitness: weakModel
          ? {
              params: baseEnc.decodeParams(weakModel, pVars),
              snapshot: baseEnc.decodeSnapshot(weakModel, snap),
            }
          : undefined,
      });
    }
  } finally {
    if (em?.PThread?.terminateAllThreads) {
      em.PThread.terminateAllThreads();
    }
  }

  return {
    flowName: hFlow.name,
    baseLabel: base.label,
    headLabel: head.label,
    entries,
    durationMs: Math.round(performance.now() - start),
  };
}

export async function diffFlowFiles(baseFile: string, headFile: string): Promise<FlowDiffReport> {
  return diffFlowSources(
    { source: fs.readFileSync(baseFile, "utf8"), label: baseFile },
    { source: fs.readFileSync(headFile, "utf8"), label: headFile },
  );
}
