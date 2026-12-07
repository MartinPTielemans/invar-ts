import * as ts from "typescript";
import {
  unwrap,
  type ActionInstance,
  type CtxBindings,
  type LocalBinding,
  type ParsedFlow,
  type ParsedTransition,
} from "./parser.js";
import type { DecodedSnapshot } from "./verifier.js";

type Val = string | number | boolean;
interface EvalEnv {
  bindings: CtxBindings;
  s: Record<string, Val>;
  p: Record<string, number | boolean>;
  d: Record<string, number | boolean>;
  actors: Record<string, Record<string, Val>[]>;
  args?: Record<string, number | boolean>;
  actorGroup?: string;
  actorIndex?: number;
  actorLocals?: Record<string, Record<string, Val>>;
  scalarLocals?: Record<string, Val>;
}

const JS_BIN: Partial<Record<ts.SyntaxKind, (l: any, r: any) => any>> = {
  [ts.SyntaxKind.PlusToken]: (l, r) => Number(l) + Number(r),
  [ts.SyntaxKind.MinusToken]: (l, r) => Number(l) - Number(r),
  [ts.SyntaxKind.AsteriskToken]: (l, r) => Number(l) * Number(r),
  [ts.SyntaxKind.LessThanToken]: (l, r) => Number(l) < Number(r),
  [ts.SyntaxKind.LessThanEqualsToken]: (l, r) => Number(l) <= Number(r),
  [ts.SyntaxKind.GreaterThanToken]: (l, r) => Number(l) > Number(r),
  [ts.SyntaxKind.GreaterThanEqualsToken]: (l, r) => Number(l) >= Number(r),
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: (l, r) => l === r,
  [ts.SyntaxKind.EqualsEqualsToken]: (l, r) => l === r,
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: (l, r) => l !== r,
  [ts.SyntaxKind.ExclamationEqualsToken]: (l, r) => l !== r,
};

function arrowBody(cb: ts.ArrowFunction): ts.Expression {
  return ts.isBlock(cb.body) ? unwrap(cb.body.statements.find(ts.isReturnStatement)!.expression!) : unwrap(cb.body);
}

function resolveActors(target: ts.Expression, env: EvalEnv): Record<string, Val>[] {
  const t = unwrap(target);
  if (ts.isIdentifier(t) && env.bindings.others === t.text) return env.actors[env.actorGroup!].filter((_, i) => i !== env.actorIndex);
  if (ts.isPropertyAccessExpression(t) && ts.isIdentifier(unwrap(t.expression)) && (unwrap(t.expression) as ts.Identifier).text === env.bindings.actors) {
    return env.actors[t.name.text];
  }
  throw new Error(`Unsupported actor array: ${target.getText()}`);
}

function evalExpr(expr: ts.Expression, env: EvalEnv): any {
  const e = unwrap(expr);

  if (ts.isPropertyAccessExpression(e) && e.name.text === "length") {
    const inner = unwrap(e.expression);
    if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "filter") {
      const cb = unwrap(inner.arguments[0]) as ts.ArrowFunction;
      const v = cb.parameters[0].name.getText();
      const pred = arrowBody(cb);
      return resolveActors(inner.expression.expression, env).filter((item) =>
        Boolean(evalExpr(pred, { ...env, actorLocals: { ...env.actorLocals, [v]: item } })),
      ).length;
    }
    return resolveActors(inner, env).length;
  }

  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
    const m = e.expression.name.text;
    if (m === "some" || m === "every") {
      const cb = unwrap(e.arguments[0]) as ts.ArrowFunction;
      const v = cb.parameters[0].name.getText();
      const pred = arrowBody(cb);
      const list = resolveActors(e.expression.expression, env);
      const check = (item: Record<string, Val>) => Boolean(evalExpr(pred, { ...env, actorLocals: { ...env.actorLocals, [v]: item } }));
      return m === "some" ? list.some(check) : list.every(check);
    }
    if (m === "reduce") {
      const cb = unwrap(e.arguments[0]) as ts.ArrowFunction;
      const accName = cb.parameters[0].name.getText();
      const itemName = cb.parameters[1].name.getText();
      const body = arrowBody(cb);
      const items = resolveActors(e.expression.expression, env);
      let acc = e.arguments[1] ? evalExpr(e.arguments[1], env) : 0;
      for (const item of items) {
        acc = evalExpr(body, {
          ...env,
          scalarLocals: { ...env.scalarLocals, [accName]: acc },
          actorLocals: { ...env.actorLocals, [itemName]: item },
        });
      }
      return acc;
    }
    if (ts.isIdentifier(e.expression.expression) && e.expression.expression.text === "Math" && (m === "max" || m === "min")) {
      return Math[m](Number(evalExpr(e.arguments[0], env)), Number(evalExpr(e.arguments[1], env)));
    }
  }

  if (ts.isPropertyAccessExpression(e) && ts.isElementAccessExpression(unwrap(e.expression))) {
    const elem = unwrap(e.expression) as ts.ElementAccessExpression;
    const idxExpr = unwrap(elem.argumentExpression);
    if (ts.isNumericLiteral(idxExpr)) {
      const item = resolveActors(elem.expression, env)[Number(idxExpr.text)];
      if (item) return item[e.name.text];
    }
  }

  if (ts.isIdentifier(e) && env.scalarLocals && e.text in env.scalarLocals) return env.scalarLocals[e.text];
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
    const name = (unwrap(e.expression) as ts.Identifier).text;
    const map =
      env.actorLocals?.[name] ??
      (name === env.bindings.s ? env.s : undefined) ??
      (name === env.bindings.p ? env.p : undefined) ??
      (name === env.bindings.d ? env.d : undefined) ??
      (name === env.bindings.args ? env.args : undefined) ??
      (name === env.bindings.actor ? env.actors[env.actorGroup!][env.actorIndex!] : undefined);
    if (map) return map[e.name.text];
  }
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(e)) {
    const v = evalExpr(e.operand, env);
    return e.operator === ts.SyntaxKind.ExclamationToken ? !v : -Number(v);
  }
  if (ts.isConditionalExpression(e)) return evalExpr(e.condition, env) ? evalExpr(e.whenTrue, env) : evalExpr(e.whenFalse, env);
  if (ts.isBinaryExpression(e)) {
    if (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return Boolean(evalExpr(e.left, env)) && Boolean(evalExpr(e.right, env));
    if (e.operatorToken.kind === ts.SyntaxKind.BarBarToken) return Boolean(evalExpr(e.left, env)) || Boolean(evalExpr(e.right, env));
    const fn = JS_BIN[e.operatorToken.kind];
    if (fn) return fn(evalExpr(e.left, env), evalExpr(e.right, env));
  }
  throw new Error(`Unsupported expr in fast-reach: ${e.getText()}`);
}

function withLocals(locals: LocalBinding[], env: EvalEnv): EvalEnv {
  if (locals.length === 0) return env;
  const scalarLocals = { ...env.scalarLocals };
  let cur = { ...env, scalarLocals };
  for (const l of locals) {
    scalarLocals[l.name] = evalExpr(l.init, cur);
    cur = { ...cur, scalarLocals };
  }
  return cur;
}

function sampleArgs(t: ParsedTransition): Record<string, number | boolean>[] {
  if (t.args.length === 0) return [{}];
  if (t.args.length === 1) {
    const a = t.args[0];
    return (a.kind === "bool" ? [true, false] : [1, 2, 5, 10]).map((v) => ({ [a.name]: v }));
  }
  let combos: Record<string, number | boolean>[] = [{}];
  for (const a of t.args) {
    combos = combos.flatMap((c) => (a.kind === "bool" ? [true, false] : [1, 5]).map((v) => ({ ...c, [a.name]: v }))).slice(0, 8);
  }
  return combos;
}

/** Sound ~0.1ms concrete BFS reachability witness search; misses fall back to Z3. */
export function findFastReachableTransitions(
  flow: ParsedFlow,
  actionInstances: ActionInstance[],
  maxDepth: number,
  maxStates = 128,
): Map<string, number> {
  const reached = new Map<string, number>();
  const p = Object.fromEntries(
    flow.params.map((param) => {
      if (param.kind === "bool") return [param.name, true];
      const lo = param.min ?? 0;
      const hi = param.max ?? lo + 100;
      return [param.name, Math.min(hi, Math.max(lo, lo > 0 ? Math.min(hi, lo + 9) : 10))];
    }),
  ) as Record<string, number | boolean>;

  const initS: Record<string, Val> = {};
  for (const f of flow.fields) {
    initS[f.name] = f.initialExpr
      ? evalExpr(f.initialExpr, { bindings: { p: flow.initialParamName ?? "p" }, s: initS, p, d: {}, actors: {} })
      : f.initialLiteral!;
  }
  const initActors = Object.fromEntries(
    flow.actors.map((g) => [g.name, Array.from({ length: g.count }, () => Object.fromEntries(g.fields.map((f) => [f.name, f.initialLiteral!])))]),
  );
  const initSnap: DecodedSnapshot = flow.actors.length > 0 ? { s: initS, actors: initActors } : { s: initS };

  const visited = new Set([JSON.stringify(initSnap)]);
  const queue: Array<{ snap: DecodedSnapshot; depth: number }> = [{ snap: initSnap, depth: 0 }];
  const argCache = new Map(flow.transitions.map((t) => [t.name, sampleArgs(t)]));

  try {
    while (queue.length > 0 && reached.size < flow.transitions.length && visited.size < maxStates) {
      const { snap, depth } = queue.shift()!;
      if (depth >= maxDepth) continue;
      const actors = snap.actors ?? {};
      const d: Record<string, number | boolean> = {};
      for (const der of flow.derived) {
        d[der.name] = evalExpr(der.fnBody.returnExpr, withLocals(der.fnBody.locals, { bindings: der.bindings, s: snap.s, p, d, actors }));
      }

      for (const { t, actorIndex } of actionInstances) {
        if (!t.from.includes(String(snap.s.status))) continue;
        for (const args of argCache.get(t.name) ?? [{}]) {
          const mkEnv = (bindings: CtxBindings): EvalEnv => ({
            bindings, s: snap.s, p, d, actors, args, actorGroup: t.actorGroup, actorIndex,
          });
          if (t.guard && !evalExpr(t.guard.fnBody.returnExpr, withLocals(t.guard.fnBody.locals, mkEnv(t.guard.bindings)))) continue;

          if (!reached.has(t.name)) {
            reached.set(t.name, depth + 1);
            if (reached.size === flow.transitions.length) return reached;
          }

          const aEnv = withLocals(t.apply.locals, mkEnv(t.apply.bindings));
          const nextS: Record<string, Val> = { ...snap.s };
          for (const [k, expr] of Object.entries(t.apply.updates)) nextS[k] = evalExpr(expr, aEnv);
          if (t.to !== undefined) nextS.status = t.to;

          let nextActors: Record<string, Record<string, Val>[]> | undefined;
          if (flow.actors.length > 0) {
            nextActors = Object.fromEntries(flow.actors.map((g) => [g.name, actors[g.name].map((a) => ({ ...a }))]));
            if (t.actorGroup && actorIndex !== undefined && t.applyActor) {
              const aaEnv = withLocals(t.applyActor.locals, mkEnv(t.applyActor.bindings));
              const updated = { ...nextActors[t.actorGroup][actorIndex] };
              for (const [k, expr] of Object.entries(t.applyActor.updates)) updated[k] = evalExpr(expr, aaEnv);
              nextActors[t.actorGroup][actorIndex] = updated;
            }
          }

          const nextSnap: DecodedSnapshot = nextActors ? { s: nextS, actors: nextActors } : { s: nextS };
          const key = JSON.stringify(nextSnap);
          if (!visited.has(key) && visited.size < maxStates) {
            visited.add(key);
            queue.push({ snap: nextSnap, depth: depth + 1 });
          }
          break;
        }
      }
    }
  } catch {
    // Fall back to Z3 for any unsupported expression edge case
  }
  return reached;
}
