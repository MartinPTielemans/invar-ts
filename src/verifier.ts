import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "typescript";
import {
  createSmtEncoder,
  parseSmtInt,
  smtAnd,
  smtBool,
  smtInt,
  smtOr,
  type SmtSnapshotNames,
} from "./smt.js";
import { findFastReachableTransitions } from "./fast-reach.js";
import {
  getSolverBackend,
  shutdownSolver,
  type BatchQuery,
  type SmtSolverBackend,
} from "./solver.js";

export type FieldKind = "state" | "int" | "bool";

export interface ParamDef {
  name: string;
  kind: "int" | "bool";
  min?: number;
  max?: number;
}

export interface FieldSpec {
  name: string;
  kind: FieldKind;
  initialExpr?: ts.Expression;
  initialLiteral?: string | number | boolean;
}

export interface ActorGroupSpec {
  name: string;
  count: number;
  fields: FieldSpec[];
}

export interface CtxBindings {
  s?: string;
  args?: string;
  p?: string;
  d?: string;
  actor?: string;
  others?: string;
  actors?: string;
}

export interface LocalBinding {
  name: string;
  init: ts.Expression;
}

export interface ParsedFnBody {
  locals: LocalBinding[];
  returnExpr: ts.Expression;
}

export interface ParsedDerived {
  name: string;
  bindings: CtxBindings;
  fnBody: ParsedFnBody;
  source: string;
}

export interface ParsedInvariant {
  name: string;
  bindings: CtxBindings;
  fnBody: ParsedFnBody;
  source: string;
}

export interface ArgFieldSpec {
  name: string;
  kind: "int" | "bool";
}

export interface ParsedTransition {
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

export interface ActionInstance {
  t: ParsedTransition;
  actorIndex?: number;
  label: string;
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

export interface ReplayResult {
  status: "confirmed" | "mismatch" | "skipped";
  reason?: string;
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
  replay?: ReplayResult;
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
  solver: "native-z3" | "wasm-z3";
  stateCount: number;
  paramCount: number;
  derivedCount: number;
  actorSummary: string[];
  transitionCount: number;
  results: InvariantResult[];
  reachability: ReachabilityResult[];
  smtFiles?: string[];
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

export interface StepEvalCase {
  params: Record<string, number | boolean>;
  snapshot: DecodedSnapshot;
  action: string;
  actorIndex?: number;
  args?: Record<string, number | boolean>;
}

export interface StepEvalResult {
  enabled: boolean;
  nextSnapshot?: DecodedSnapshot;
  invariants: Record<string, boolean>;
}

/** Terminates persistent solver processes cleanly before exit. */
export async function shutdownZ3(): Promise<void> {
  await shutdownSolver();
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
  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    e.expression.name.text === "on" &&
    e.arguments.length >= 1
  ) {
    const inner = unwrap(e.arguments[0]);
    if (ts.isObjectLiteralExpression(inner)) return inner;
  }
  throw new Error(
    `Transition definition must be an object literal or t.on({ ... }): ${expr.getText()}`,
  );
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

function sanitizeFilePart(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "flow";
}

function formatSmtLib2(meta: {
  flowName: string;
  invariant: string;
  check: string;
  expected: "unsat" | "sat";
  decls: string[];
  assertions: string[];
}): string {
  return [
    `; invar-ts SMT-LIB2 proof obligation`,
    `; flow: ${meta.flowName}`,
    `; invariant: ${meta.invariant}`,
    `; check: ${meta.check}`,
    `; expected: ${meta.expected}`,
    `(set-logic QF_NIA)`,
    ...meta.decls,
    ...meta.assertions.map((a) => `(assert ${a})`),
    `(check-sat)`,
    ``,
  ].join("\n");
}

function snapshotsEqual(a: DecodedSnapshot, b: DecodedSnapshot): string | null {
  for (const [k, v] of Object.entries(b.s)) {
    if (a.s[k] !== v) {
      return `state.${k} mismatch: JS=${JSON.stringify(a.s[k])} vs Z3=${JSON.stringify(v)}`;
    }
  }
  if (b.actors) {
    for (const [group, expectedList] of Object.entries(b.actors)) {
      const actualList = a.actors?.[group];
      if (!actualList || actualList.length !== expectedList.length) {
        return `actors.${group} length mismatch`;
      }
      for (let i = 0; i < expectedList.length; i++) {
        for (const [f, v] of Object.entries(expectedList[i])) {
          if (actualList[i][f] !== v) {
            return `actors.${group}[${i}].${f} mismatch: JS=${JSON.stringify(actualList[i][f])} vs Z3=${JSON.stringify(v)}`;
          }
        }
      }
    }
  }
  return null;
}

export function replayTraceAgainstFlow(
  compiled: any,
  invName: string,
  trace: NonNullable<InvariantResult["trace"]>,
): ReplayResult {
  try {
    const hasParams = Object.keys(trace.params).length > 0;
    let inst = hasParams ? compiled.initUnchecked(trace.params) : compiled.initUnchecked();

    const initDiff = snapshotsEqual(
      { s: inst.s, actors: Object.keys(inst.actors ?? {}).length > 0 ? inst.actors : undefined },
      trace.initial,
    );
    if (initDiff) return { status: "mismatch", reason: `Initial state ${initDiff}` };

    for (let i = 0; i < trace.steps.length; i++) {
      const step = trace.steps[i];
      const actorIndex = step.actorLabel ? Number(step.actorLabel.split("#").pop()) : undefined;
      const opts =
        step.args !== undefined || actorIndex !== undefined
          ? {
              ...(step.args !== undefined ? { args: step.args } : {}),
              ...(actorIndex !== undefined ? { actorIndex } : {}),
            }
          : undefined;

      const allowed = opts
        ? compiled.can(inst, step.action, opts)
        : compiled.can(inst, step.action);
      if (!allowed) {
        return {
          status: "mismatch",
          reason: `Step ${i + 1} (${step.action}) was allowed by Z3 but rejected by JS guard`,
        };
      }

      inst = opts
        ? compiled.stepUnchecked(inst, step.action, opts)
        : compiled.stepUnchecked(inst, step.action);

      const diff = snapshotsEqual(
        { s: inst.s, actors: Object.keys(inst.actors ?? {}).length > 0 ? inst.actors : undefined },
        step.snapshot,
      );
      if (diff) {
        return { status: "mismatch", reason: `After step ${i + 1} (${step.action}): ${diff}` };
      }
    }

    const invCheck = compiled.checkInvariants(inst);
    if (invCheck.ok || !invCheck.violated.includes(invName)) {
      return {
        status: "mismatch",
        reason: `Final JS state did NOT violate "${invName}" (violated=${invCheck.ok ? "none" : invCheck.violated.join(",")})`,
      };
    }

    return { status: "confirmed" };
  } catch (err) {
    return {
      status: "mismatch",
      reason: `Runtime replay threw unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function tryLoadCompiledFlow(filePath: string, flowName: string): Promise<any | null> {
  try {
    const mod = await import(pathToFileURL(filePath).href);
    for (const val of Object.values(mod)) {
      if (
        val &&
        typeof val === "object" &&
        (val as any).name === flowName &&
        typeof (val as any).stepUnchecked === "function" &&
        typeof (val as any).checkInvariants === "function"
      ) {
        return val;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export async function verifyFlowFiles(
  filePaths: string[],
  options: {
    maxDepth?: number;
    checkReachability?: boolean;
    replay?: boolean;
    emitSmtDir?: string;
  } = {},
): Promise<FlowVerificationReport[]> {
  const maxDepth = options.maxDepth ?? 6;
  const checkReachability = options.checkReachability ?? true;
  const shouldReplay = options.replay ?? true;
  const emitSmtDir = options.emitSmtDir;

  if (emitSmtDir) fs.mkdirSync(emitSmtDir, { recursive: true });

  const backend = getSolverBackend();
  const reports: FlowVerificationReport[] = [];

  for (const filePath of filePaths) {
    const flows = parseFlowsFromFile(filePath);
    for (const flow of flows) {
      reports.push(
        await verifySingleFlow(backend, flow, {
          maxDepth,
          checkReachability,
          shouldReplay,
          emitSmtDir,
        }),
      );
    }
  }

  return reports;
}

async function verifySingleFlow(
  backend: SmtSolverBackend,
  flow: ParsedFlow,
  opts: {
    maxDepth: number;
    checkReachability: boolean;
    shouldReplay: boolean;
    emitSmtDir?: string;
  },
): Promise<FlowVerificationReport> {
  const { maxDepth, checkReachability, shouldReplay, emitSmtDir } = opts;
  const flowStart = performance.now();
  const enc = createSmtEncoder(flow);
  const smtFiles: string[] = [];
  const flowSlug = sanitizeFilePart(flow.name);

  function writeSmt(
    invariant: string,
    check: string,
    expected: "unsat" | "sat",
    decls: string[],
    assertions: string[],
  ) {
    if (!emitSmtDir) return;
    const filename = `${flowSlug}__${sanitizeFilePart(invariant)}__${sanitizeFilePart(check)}.smt2`;
    const fullPath = path.join(emitSmtDir, filename);
    fs.writeFileSync(
      fullPath,
      formatSmtLib2({ flowName: flow.name, invariant, check, expected, decls, assertions }),
      "utf8",
    );
    smtFiles.push(fullPath);
  }

  // --- FAST PATH: Single batched SMT pass for Base Case + Combined Inductive Step across ALL transitions ---
  const pNames = enc.paramNames("v");
  const pre = enc.snapshotNames("pre");
  const post = enc.snapshotNames("post");

  const sharedPreamble = [
    ...enc.paramDecls(pNames),
    ...enc.snapshotDecls(pre),
    ...enc.snapshotDecls(post),
    ...enc.paramAssertions(pNames).map((a) => `(assert ${a})`),
    ...enc.domainAssertions(pre).map((a) => `(assert ${a})`),
    ...enc.domainAssertions(post).map((a) => `(assert ${a})`),
  ];

  const allInvPre = enc.allInvariantsExpr(pre, pNames);
  const allInvPost = enc.allInvariantsExpr(post, pNames);
  const initAsserts = enc.initialAssertions(pre, pNames);

  // 2-QUERY BATCHED COMBINED PROOF (1 pipe round-trip, zero top-level base/ind case-split):
  //   Query 0: init(pre) ∧ ¬AllInvs(pre)
  //   Query 1: AllInvs(pre) ∧ (∃ T: Step(T, pre, post)) ∧ ¬AllInvs(post)
  // If both are UNSAT, EVERY invariant is mathematically proven for base + all transitions in ~2ms.
  const actionArgNames: Record<string, string>[] = [];
  const actionTransExprs: string[] = [];
  const allArgDecls: string[] = [];

  for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
    const inst = enc.actionInstances[aIdx];
    const aNames = enc.argNames(inst.t, `a${aIdx}`);
    actionArgNames.push(aNames);
    allArgDecls.push(...enc.argDecls(inst.t, aNames));
    actionTransExprs.push(enc.transitionExpr(inst, pre, aNames, pNames, post));
  }

  const fastResults = await backend.runBatch(sharedPreamble, [
    {
      assertions: [...initAsserts, `(not ${allInvPre})`],
    },
    {
      decls: allArgDecls,
      assertions: [allInvPre, smtOr(actionTransExprs), `(not ${allInvPost})`],
    },
  ]);
  const batchElapsed = Math.round(performance.now() - flowStart);

  // Emit per-invariant SMT-LIB2 files when requested (zero extra solving!)
  if (emitSmtDir) {
    const baseDecls = [...enc.paramDecls(pNames), ...enc.snapshotDecls(pre)];
    const indBaseDecls = [...baseDecls, ...enc.snapshotDecls(post)];
    const baseExpected = fastResults[0].status === "unsat" ? "unsat" : "sat";
    const indExpected = fastResults[1].status === "unsat" ? "unsat" : "sat";

    for (const inv of flow.invariants) {
      writeSmt(inv.name, "base", baseExpected, baseDecls, [
        ...enc.paramAssertions(pNames),
        ...enc.domainAssertions(pre),
        ...initAsserts,
        `(not ${enc.invariantExpr(inv, pre, pNames)})`,
      ]);
      for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
        const inst = enc.actionInstances[aIdx];
        const checkName = inst.label
          ? `inductive_${inst.t.name}_${inst.label}`
          : `inductive_${inst.t.name}`;
        writeSmt(
          inv.name,
          checkName,
          indExpected,
          [...indBaseDecls, ...enc.argDecls(inst.t, actionArgNames[aIdx])],
          [
            ...enc.paramAssertions(pNames),
            ...enc.domainAssertions(pre),
            ...enc.domainAssertions(post),
            allInvPre,
            actionTransExprs[aIdx],
            `(not ${enc.invariantExpr(inv, post, pNames)})`,
          ],
        );
      }
    }
  }

  const baseFailed = fastResults[0].status !== "unsat";
  const anyIndFailed = fastResults[1].status !== "unsat";

  let results: InvariantResult[];

  if (!baseFailed && !anyIndFailed) {
    // ALL invariants mathematically proven across base + ALL transitions in 1 batched round-trip!
    const perInvMs = Math.max(1, Math.round(batchElapsed / Math.max(1, flow.invariants.length)));
    results = flow.invariants.map((inv) => ({
      name: inv.name,
      source: inv.source,
      status: "proven" as const,
      durationMs: perInvMs,
    }));
  } else {
    let failedActionIndices: number[] = [];
    if (anyIndFailed) {
      const perActionRes = await backend.runBatch(
        sharedPreamble,
        enc.actionInstances.map((inst, aIdx) => ({
          decls: enc.argDecls(inst.t, actionArgNames[aIdx]),
          assertions: [allInvPre, actionTransExprs[aIdx], `(not ${allInvPost})`],
        })),
      );
      failedActionIndices = enc.actionInstances
        .map((_, idx) => (perActionRes[idx].status !== "unsat" ? idx : -1))
        .filter((i) => i >= 0);
    }
    // Drill down ONLY into the invariant(s) that failed base or inductive step (batched!)
    const detailQueries: BatchQuery[] = [];
    const detailMeta: Array<
      | { kind: "base"; invIdx: number }
      | { kind: "ind"; invIdx: number; aIdx: number }
    > = [];

    const allValVars = [
      ...Object.values(pNames),
      ...enc.snapshotVarList(pre),
      ...enc.snapshotVarList(post),
    ];

    if (baseFailed) {
      for (let i = 0; i < flow.invariants.length; i++) {
        detailQueries.push({
          assertions: [...initAsserts, `(not ${enc.invariantExpr(flow.invariants[i], pre, pNames)})`],
          getValues: [...Object.values(pNames), ...enc.snapshotVarList(pre)],
        });
        detailMeta.push({ kind: "base", invIdx: i });
      }
    }

    for (const aIdx of failedActionIndices) {
      const inst = enc.actionInstances[aIdx];
      const aNames = actionArgNames[aIdx];
      for (let i = 0; i < flow.invariants.length; i++) {
        detailQueries.push({
          decls: enc.argDecls(inst.t, aNames),
          assertions: [
            allInvPre,
            actionTransExprs[aIdx],
            `(not ${enc.invariantExpr(flow.invariants[i], post, pNames)})`,
          ],
          getValues: [...allValVars, ...Object.values(aNames)],
        });
        detailMeta.push({ kind: "ind", invIdx: i, aIdx });
      }
    }

    const detailResults = await backend.runBatch(sharedPreamble, detailQueries);

    const baseFailByInv = new Map<number, Map<string, string>>();
    const indFailByInv = new Map<
      number,
      { aIdx: number; vals: Map<string, string> }
    >();

    for (let qIdx = 0; qIdx < detailMeta.length; qIdx++) {
      const r = detailResults[qIdx];
      if (r.status !== "sat") continue;
      const meta = detailMeta[qIdx];
      if (meta.kind === "base") {
        baseFailByInv.set(meta.invIdx, r.values ?? new Map());
      } else if (!indFailByInv.has(meta.invIdx)) {
        indFailByInv.set(meta.invIdx, { aIdx: meta.aIdx, vals: r.values ?? new Map() });
      }
    }

    let compiledFlowCache: any | null | undefined = undefined;
    async function getCompiledFlow() {
      if (compiledFlowCache === undefined) {
        compiledFlowCache = await tryLoadCompiledFlow(flow.filePath, flow.name);
      }
      return compiledFlowCache;
    }

    async function findShortestCounterexample(inv: ParsedInvariant) {
      for (let depth = 1; depth <= maxDepth; depth++) {
        const bP = enc.paramNames(`b${depth}`);
        const snaps: SmtSnapshotNames[] = [];
        const decls: string[] = [...enc.paramDecls(bP)];
        const asserts: string[] = [...enc.paramAssertions(bP)];

        for (let k = 0; k <= depth; k++) {
          const sn = enc.snapshotNames(`b${depth}_${k}`);
          snaps.push(sn);
          decls.push(...enc.snapshotDecls(sn));
          asserts.push(...enc.domainAssertions(sn));
        }
        asserts.push(...enc.initialAssertions(snaps[0], bP));

        const actNames: string[] = [];
        const argNameGrid: Record<string, string>[][] = [];
        const valVars: string[] = [
          ...Object.values(bP),
          ...enc.snapshotVarList(snaps[0]),
        ];

        for (let k = 0; k < depth; k++) {
          const actVar = `act_${depth}_${k}`;
          actNames.push(actVar);
          decls.push(`(declare-const ${actVar} Int)`);
          asserts.push(`(>= ${actVar} 0)`);
          asserts.push(`(< ${actVar} ${enc.actionInstances.length})`);
          valVars.push(actVar, ...enc.snapshotVarList(snaps[k + 1]));

          const stepArgs: Record<string, string>[] = [];
          for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
            const inst = enc.actionInstances[aIdx];
            const aN = enc.argNames(inst.t, `barg_${depth}_${k}_${aIdx}`);
            stepArgs.push(aN);
            decls.push(...enc.argDecls(inst.t, aN));
            valVars.push(...Object.values(aN));
            asserts.push(
              `(=> (= ${actVar} ${aIdx}) ${enc.transitionExpr(inst, snaps[k], aN, bP, snaps[k + 1])})`,
            );
          }
          argNameGrid.push(stepArgs);
        }

        asserts.push(`(not ${enc.invariantExpr(inv, snaps[depth], bP)})`);

        const [res] = await backend.runBatch([], [
          { decls, assertions: asserts, getValues: valVars },
        ]);

        if (res.status === "sat" && res.values) {
          const params = enc.decodeValuesToParams(res.values, bP);
          const initial = enc.decodeValuesToSnapshot(res.values, snaps[0]);
          const steps: TraceStep[] = [];
          for (let k = 0; k < depth; k++) {
            const aIdx = parseSmtInt(res.values.get(actNames[k]) ?? "0");
            const inst = enc.actionInstances[aIdx];
            steps.push({
              action: inst.t.name,
              actorLabel: inst.label || undefined,
              args: enc.decodeValuesToArgs(res.values, inst.t, argNameGrid[k][aIdx]),
              snapshot: enc.decodeValuesToSnapshot(res.values, snaps[k + 1]),
            });
          }
          return { params, initial, steps };
        }
      }
      return null;
    }

    results = [];
    for (let i = 0; i < flow.invariants.length; i++) {
      const inv = flow.invariants[i];
      const invStart = performance.now();

      if (baseFailByInv.has(i)) {
        const vals = baseFailByInv.get(i)!;
        const trace = {
          params: enc.decodeValuesToParams(vals, pNames),
          initial: enc.decodeValuesToSnapshot(vals, pre),
          steps: [] as TraceStep[],
        };
        let replay: ReplayResult | undefined;
        if (shouldReplay) {
          const compiled = await getCompiledFlow();
          replay = compiled
            ? replayTraceAgainstFlow(compiled, inv.name, trace)
            : { status: "skipped", reason: "Could not dynamically import flow module" };
        }
        results.push({
          name: inv.name,
          source: inv.source,
          status: "violated",
          durationMs: Math.round(performance.now() - invStart),
          trace,
          replay,
        });
        continue;
      }

      const indFail = indFailByInv.get(i);
      if (!indFail) {
        results.push({
          name: inv.name,
          source: inv.source,
          status: "proven",
          durationMs: Math.max(1, Math.round(batchElapsed / Math.max(1, flow.invariants.length))),
        });
        continue;
      }

      const trace = await findShortestCounterexample(inv);
      if (trace) {
        let replay: ReplayResult | undefined;
        if (shouldReplay) {
          const compiled = await getCompiledFlow();
          replay = compiled
            ? replayTraceAgainstFlow(compiled, inv.name, trace)
            : { status: "skipped", reason: "Could not dynamically import flow module" };
        }
        results.push({
          name: inv.name,
          source: inv.source,
          status: "violated",
          durationMs: Math.round(performance.now() - invStart),
          trace,
          replay,
        });
      } else {
        const inst = enc.actionInstances[indFail.aIdx];
        results.push({
          name: inv.name,
          source: inv.source,
          status: "not_inductive",
          durationMs: Math.round(performance.now() - invStart),
          inductiveWitness: {
            action: inst.t.name,
            actorLabel: inst.label || undefined,
            args: enc.decodeValuesToArgs(indFail.vals, inst.t, actionArgNames[indFail.aIdx]),
            params: enc.decodeValuesToParams(indFail.vals, pNames),
            before: enc.decodeValuesToSnapshot(indFail.vals, pre),
            after: enc.decodeValuesToSnapshot(indFail.vals, post),
          },
        });
      }
    }
  }

  // --- TWO-TIER ANTI-VACUITY REACHABILITY ---
  // Tier 1 (~0.1ms): Fast concrete BFS witness search from `init` (100% sound existential proof).
  // Tier 2 (Z3): Only transitions not witnessed by Tier 1 are checked with Z3 stutter unrolling!
  const reachability: ReachabilityResult[] = flow.transitions.map((t) => ({
    transition: t.name,
    reachable: false,
  }));

  if (checkReachability && flow.transitions.length > 0) {
    const fastWitnessed = findFastReachableTransitions(flow, enc.actionInstances, maxDepth);
    const unreachedIndices: number[] = [];
    for (let i = 0; i < flow.transitions.length; i++) {
      const steps = fastWitnessed.get(flow.transitions[i].name);
      if (steps !== undefined) {
        reachability[i] = {
          transition: flow.transitions[i].name,
          reachable: true,
          minSteps: steps,
        };
      } else {
        unreachedIndices.push(i);
      }
    }

    if (unreachedIndices.length > 0) {
      const numActions = enc.actionInstances.length;
      const rP = enc.paramNames("r");
      const snaps: SmtSnapshotNames[] = [];
      const preamble: string[] = [
        ...enc.paramDecls(rP),
        ...enc.paramAssertions(rP).map((a) => `(assert ${a})`),
      ];

      for (let k = 0; k <= maxDepth; k++) {
        const sn = enc.snapshotNames(`r_${k}`);
        snaps.push(sn);
        preamble.push(...enc.snapshotDecls(sn));
        preamble.push(...enc.domainAssertions(sn).map((a) => `(assert ${a})`));
      }
      preamble.push(...enc.initialAssertions(snaps[0], rP).map((a) => `(assert ${a})`));

      const actVars: string[] = [];
      for (let k = 0; k < maxDepth; k++) {
        const actVar = `ract_${k}`;
        actVars.push(actVar);
        preamble.push(`(declare-const ${actVar} Int)`);
        preamble.push(`(assert (>= ${actVar} 0))`);
        preamble.push(`(assert (<= ${actVar} ${numActions}))`);

        for (let aIdx = 0; aIdx < numActions; aIdx++) {
          const inst = enc.actionInstances[aIdx];
          const aN = enc.argNames(inst.t, `rarg_${k}_${aIdx}`);
          preamble.push(...enc.argDecls(inst.t, aN));
          preamble.push(
            `(assert (=> (= ${actVar} ${aIdx}) ${enc.transitionExpr(inst, snaps[k], aN, rP, snaps[k + 1])}))`,
          );
        }

        const curVars = enc.snapshotVarList(snaps[k]);
        const nextVars = enc.snapshotVarList(snaps[k + 1]);
        const stutterEqs = curVars.map((v, i) => `(= ${nextVars[i]} ${v})`);
        preamble.push(`(assert (=> (= ${actVar} ${numActions}) ${smtAnd(stutterEqs)}))`);
      }

      const queries: BatchQuery[] = unreachedIndices.map((tIdx) => {
        const tName = flow.transitions[tIdx].name;
        const targetActionIndices = enc.actionInstances
          .map((inst, idx) => (inst.t.name === tName ? idx : -1))
          .filter((i) => i >= 0);
        const firedAtSomeStep = actVars.flatMap((av) =>
          targetActionIndices.map((idx) => `(= ${av} ${idx})`),
        );
        return { assertions: [smtOr(firedAtSomeStep)] };
      });

      const rRes = await backend.runBatch(preamble, queries);
      for (let i = 0; i < unreachedIndices.length; i++) {
        if (rRes[i].status === "sat") {
          const tIdx = unreachedIndices[i];
          reachability[tIdx] = { transition: flow.transitions[tIdx].name, reachable: true };
        }
      }
    }
  }

  return {
    flowName: flow.name,
    filePath: flow.filePath,
    solver: backend.kind,
    stateCount: flow.states.length,
    paramCount: flow.params.length,
    derivedCount: flow.derived.length,
    actorSummary: flow.actors.map((a) => `${a.name}×${a.count}`),
    transitionCount: flow.transitions.length,
    results,
    reachability,
    ...(emitSmtDir ? { smtFiles } : {}),
    totalDurationMs: Math.round(performance.now() - flowStart),
  };
}

/**
 * Evaluates concrete transition & invariant cases inside Z3 in a SINGLE batched pass
 * for blazing-fast differential testing against the JavaScript runtime.
 */
export async function evaluateCasesInZ3(
  filePath: string,
  cases: StepEvalCase[],
): Promise<StepEvalResult[]> {
  const flows = parseFlowsFromFile(filePath);
  if (flows.length === 0) throw new Error(`No defineFlow found in ${filePath}`);
  const flow = flows[0];
  const enc = createSmtEncoder(flow);
  const backend = getSolverBackend();

  const pNames = enc.paramNames("ev");
  const pre = enc.snapshotNames("ev_pre");
  const post = enc.snapshotNames("ev_post");
  const invVars: Record<string, string> = {};
  for (const inv of flow.invariants) invVars[inv.name] = `ev_inv_${inv.name}`;

  const preamble = [
    ...enc.paramDecls(pNames),
    ...enc.snapshotDecls(pre),
    ...enc.snapshotDecls(post),
    ...flow.invariants.map((inv) => `(declare-const ${invVars[inv.name]} Bool)`),
  ];

  // Precompute invariant exprs once!
  const invBindAssertions = flow.invariants.map(
    (inv) => `(= ${invVars[inv.name]} ${enc.invariantExpr(inv, pre, pNames)})`,
  );
  const invVarList = flow.invariants.map((inv) => invVars[inv.name]);
  const postVarList = enc.snapshotVarList(post);

  // Build 2 queries per case: [transitionCheck, invariantCheck] — all in ONE batch!
  const queries: BatchQuery[] = [];
  for (let idx = 0; idx < cases.length; idx++) {
    const c = cases[idx];
    const inst = enc.actionInstances.find(
      (a) =>
        a.t.name === c.action &&
        (a.actorIndex === undefined
          ? c.actorIndex === undefined
          : a.actorIndex === (c.actorIndex ?? 0)),
    );
    if (!inst) throw new Error(`Unknown action "${c.action}" (actorIndex=${c.actorIndex})`);

    const aNames = enc.argNames(inst.t, "eva");
    const pinAsserts: string[] = [];

    for (const p of flow.params) {
      const val = c.params[p.name];
      pinAsserts.push(
        `(= ${pNames[p.name]} ${p.kind === "bool" ? smtBool(Boolean(val)) : smtInt(Number(val))})`,
      );
    }
    for (const f of flow.fields) {
      const val = c.snapshot.s[f.name];
      if (f.kind === "state") {
        pinAsserts.push(`(= ${pre.s[f.name]} ${smtInt(enc.stateIndex.get(String(val))!)})`);
      } else if (f.kind === "bool") {
        pinAsserts.push(`(= ${pre.s[f.name]} ${smtBool(Boolean(val))})`);
      } else {
        pinAsserts.push(`(= ${pre.s[f.name]} ${smtInt(Number(val))})`);
      }
    }
    for (const g of flow.actors) {
      const list = c.snapshot.actors?.[g.name] ?? [];
      for (let i = 0; i < g.count; i++) {
        for (const f of g.fields) {
          const val = list[i][f.name];
          pinAsserts.push(
            `(= ${pre.actors[g.name][i][f.name]} ${
              f.kind === "bool" ? smtBool(Boolean(val)) : smtInt(Number(val))
            })`,
          );
        }
      }
    }

    const argPinAsserts = inst.t.args.map((a) => {
      const val = c.args?.[a.name];
      return `(= ${aNames[a.name]} ${
        a.kind === "bool" ? smtBool(Boolean(val)) : smtInt(Number(val))
      })`;
    });

    // Query 2*idx: transition enabled + post-state
    queries.push({
      decls: enc.argDecls(inst.t, aNames),
      assertions: [
        ...pinAsserts,
        ...argPinAsserts,
        enc.transitionExpr(inst, pre, aNames, pNames, post),
      ],
      getValues: postVarList,
    });

    // Query 2*idx + 1: evaluate all invariants on pre-state
    queries.push({
      assertions: [...pinAsserts, ...invBindAssertions],
      getValues: invVarList,
    });
  }

  const batchRes = await backend.runBatch(preamble, queries);
  const results: StepEvalResult[] = [];

  for (let idx = 0; idx < cases.length; idx++) {
    const tRes = batchRes[idx * 2];
    const iRes = batchRes[idx * 2 + 1];
    const enabled = tRes.status === "sat";
    const nextSnapshot =
      enabled && tRes.values ? enc.decodeValuesToSnapshot(tRes.values, post) : undefined;

    const invariants: Record<string, boolean> = {};
    for (const inv of flow.invariants) {
      invariants[inv.name] = iRes.values?.get(invVars[inv.name]) === "true";
    }
    results.push({ enabled, nextSnapshot, invariants });
  }

  return results;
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

  const baseEnc = createSmtEncoder(bFlow);
  const headEnc = createSmtEncoder(hFlow);
  const backend = getSolverBackend();

  const pNames = baseEnc.paramNames("d");
  const snap = baseEnc.snapshotNames("d");
  const preamble = [
    ...baseEnc.paramDecls(pNames),
    ...baseEnc.snapshotDecls(snap),
    ...baseEnc.paramAssertions(pNames).map((a) => `(assert ${a})`),
    ...baseEnc.domainAssertions(snap).map((a) => `(assert ${a})`),
  ];
  const valVars = [...Object.values(pNames), ...baseEnc.snapshotVarList(snap)];

  const baseMap = new Map(bFlow.invariants.map((i) => [i.name, i]));
  const headMap = new Map(hFlow.invariants.map((i) => [i.name, i]));
  const allNames = [...new Set([...baseMap.keys(), ...headMap.keys()])];

  const entries: InvariantDiffEntry[] = [];
  const sharedNames: string[] = [];
  const queries: BatchQuery[] = [];

  for (const name of allNames) {
    const bInv = baseMap.get(name);
    const hInv = headMap.get(name);
    if (bInv && !hInv) {
      entries.push({ name, status: "removed", baseSource: bInv.source });
    } else if (!bInv && hInv) {
      entries.push({ name, status: "added", headSource: hInv.source });
    } else if (bInv && hInv) {
      sharedNames.push(name);
      const bExpr = baseEnc.invariantExpr(bInv, snap, pNames);
      const hExpr = headEnc.invariantExpr(hInv, snap, pNames);
      queries.push({
        assertions: [hExpr, `(not ${bExpr})`],
        getValues: valVars,
      });
      queries.push({
        assertions: [bExpr, `(not ${hExpr})`],
      });
    }
  }

  const batchRes = await backend.runBatch(preamble, queries);
  for (let i = 0; i < sharedNames.length; i++) {
    const name = sharedNames[i];
    const bInv = baseMap.get(name)!;
    const hInv = headMap.get(name)!;
    const weakRes = batchRes[i * 2];
    const strongRes = batchRes[i * 2 + 1];
    const headAllowsForbidden = weakRes.status === "sat";
    const headTightens = strongRes.status === "sat";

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
      weakeningWitness:
        headAllowsForbidden && weakRes.values
          ? {
              params: baseEnc.decodeValuesToParams(weakRes.values, pNames),
              snapshot: baseEnc.decodeValuesToSnapshot(weakRes.values, snap),
            }
          : undefined,
    });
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
