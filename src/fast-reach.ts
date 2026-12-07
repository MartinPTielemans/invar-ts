import * as ts from "typescript";
import type {
  ActionInstance,
  CtxBindings,
  DecodedSnapshot,
  LocalBinding,
  ParsedFlow,
  ParsedTransition,
} from "./verifier.js";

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

interface EvalEnv {
  bindings: CtxBindings;
  s: Record<string, string | number | boolean>;
  p: Record<string, number | boolean>;
  d: Record<string, number | boolean>;
  actors: Record<string, Record<string, string | number | boolean>[]>;
  args?: Record<string, number | boolean>;
  actorGroup?: string;
  actorIndex?: number;
  actorLocals?: Record<string, Record<string, string | number | boolean>>;
  scalarLocals?: Record<string, string | number | boolean>;
}

function resolveActors(target: ts.Expression, env: EvalEnv): Record<string, string | number | boolean>[] {
  const t = unwrap(target);
  if (ts.isIdentifier(t) && env.bindings.others && t.text === env.bindings.others) {
    return env.actors[env.actorGroup!].filter((_, i) => i !== env.actorIndex);
  }
  if (ts.isPropertyAccessExpression(t)) {
    const obj = unwrap(t.expression);
    if (ts.isIdentifier(obj) && env.bindings.actors && obj.text === env.bindings.actors) {
      return env.actors[t.name.text];
    }
  }
  throw new Error(`Cannot eval actor array: ${target.getText()}`);
}

function evalExpr(expr: ts.Expression, env: EvalEnv): any {
  const e = unwrap(expr);

  if (ts.isPropertyAccessExpression(e) && e.name.text === "length") {
    const inner = unwrap(e.expression);
    if (
      ts.isCallExpression(inner) &&
      ts.isPropertyAccessExpression(inner.expression) &&
      inner.expression.name.text === "filter" &&
      inner.arguments.length === 1
    ) {
      const items = resolveActors(inner.expression.expression, env);
      const cb = unwrap(inner.arguments[0]) as ts.ArrowFunction;
      const itemVar = cb.parameters[0].name.getText();
      const predBody = ts.isBlock(cb.body)
        ? unwrap(cb.body.statements.find(ts.isReturnStatement)!.expression!)
        : unwrap(cb.body);
      let count = 0;
      for (const item of items) {
        if (
          evalExpr(predBody, {
            ...env,
            actorLocals: { ...(env.actorLocals ?? {}), [itemVar]: item },
          })
        ) {
          count++;
        }
      }
      return count;
    }
  }

  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    (e.expression.name.text === "some" || e.expression.name.text === "every") &&
    e.arguments.length === 1
  ) {
    const method = e.expression.name.text;
    const items = resolveActors(e.expression.expression, env);
    const cb = unwrap(e.arguments[0]) as ts.ArrowFunction;
    const itemVar = cb.parameters[0].name.getText();
    const predBody = ts.isBlock(cb.body)
      ? unwrap(cb.body.statements.find(ts.isReturnStatement)!.expression!)
      : unwrap(cb.body);
    if (method === "some") {
      return items.some((item) =>
        Boolean(
          evalExpr(predBody, {
            ...env,
            actorLocals: { ...(env.actorLocals ?? {}), [itemVar]: item },
          }),
        ),
      );
    }
    return items.every((item) =>
      Boolean(
        evalExpr(predBody, {
          ...env,
          actorLocals: { ...(env.actorLocals ?? {}), [itemVar]: item },
        }),
      ),
    );
  }

  if (
    ts.isCallExpression(e) &&
    ts.isPropertyAccessExpression(e.expression) &&
    ts.isIdentifier(e.expression.expression) &&
    e.expression.expression.text === "Math" &&
    (e.expression.name.text === "max" || e.expression.name.text === "min") &&
    e.arguments.length === 2
  ) {
    const a = Number(evalExpr(e.arguments[0], env));
    const b = Number(evalExpr(e.arguments[1], env));
    return e.expression.name.text === "max" ? Math.max(a, b) : Math.min(a, b);
  }

  if (ts.isIdentifier(e)) {
    if (env.scalarLocals && Object.prototype.hasOwnProperty.call(env.scalarLocals, e.text)) {
      return env.scalarLocals[e.text];
    }
    throw new Error(`Unknown identifier: ${e.text}`);
  }

  if (ts.isPropertyAccessExpression(e)) {
    const obj = unwrap(e.expression);
    const prop = e.name.text;
    if (ts.isIdentifier(obj)) {
      const name = obj.text;
      if (env.actorLocals?.[name]) return env.actorLocals[name][prop];
      if (env.bindings.s && name === env.bindings.s) return env.s[prop];
      if (env.bindings.p && name === env.bindings.p) return env.p[prop];
      if (env.bindings.d && name === env.bindings.d) return env.d[prop];
      if (env.bindings.args && name === env.bindings.args) return env.args?.[prop];
      if (env.bindings.actor && name === env.bindings.actor) {
        return env.actors[env.actorGroup!][env.actorIndex!][prop];
      }
    }
    throw new Error(`Unsupported property access: ${e.getText()}`);
  }

  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;

  if (ts.isPrefixUnaryExpression(e)) {
    const inner = evalExpr(e.operand, env);
    if (e.operator === ts.SyntaxKind.ExclamationToken) return !inner;
    if (e.operator === ts.SyntaxKind.MinusToken) return -Number(inner);
  }

  if (ts.isConditionalExpression(e)) {
    return evalExpr(e.condition, env)
      ? evalExpr(e.whenTrue, env)
      : evalExpr(e.whenFalse, env);
  }

  if (ts.isBinaryExpression(e)) {
    switch (e.operatorToken.kind) {
      case ts.SyntaxKind.AmpersandAmpersandToken:
        return Boolean(evalExpr(e.left, env)) && Boolean(evalExpr(e.right, env));
      case ts.SyntaxKind.BarBarToken:
        return Boolean(evalExpr(e.left, env)) || Boolean(evalExpr(e.right, env));
    }
    const l = evalExpr(e.left, env);
    const r = evalExpr(e.right, env);
    switch (e.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return Number(l) + Number(r);
      case ts.SyntaxKind.MinusToken:
        return Number(l) - Number(r);
      case ts.SyntaxKind.AsteriskToken:
        return Number(l) * Number(r);
      case ts.SyntaxKind.LessThanToken:
        return Number(l) < Number(r);
      case ts.SyntaxKind.LessThanEqualsToken:
        return Number(l) <= Number(r);
      case ts.SyntaxKind.GreaterThanToken:
        return Number(l) > Number(r);
      case ts.SyntaxKind.GreaterThanEqualsToken:
        return Number(l) >= Number(r);
      case ts.SyntaxKind.EqualsEqualsEqualsToken:
      case ts.SyntaxKind.EqualsEqualsToken:
        return l === r;
      case ts.SyntaxKind.ExclamationEqualsEqualsToken:
      case ts.SyntaxKind.ExclamationEqualsToken:
        return l !== r;
    }
  }

  throw new Error(`Unsupported expr in fast evaluator: ${e.getText()}`);
}

function evalLocals(locals: LocalBinding[], env: EvalEnv): EvalEnv {
  if (locals.length === 0) return env;
  const scalarLocals = { ...(env.scalarLocals ?? {}) };
  let cur = { ...env, scalarLocals };
  for (const l of locals) {
    scalarLocals[l.name] = evalExpr(l.init, cur);
    cur = { ...cur, scalarLocals };
  }
  return cur;
}

function computeDerived(
  flow: ParsedFlow,
  s: Record<string, string | number | boolean>,
  p: Record<string, number | boolean>,
  actors: Record<string, Record<string, string | number | boolean>[]>,
): Record<string, number | boolean> {
  const d: Record<string, number | boolean> = {};
  for (const der of flow.derived) {
    const env = evalLocals(der.fnBody.locals, { bindings: der.bindings, s, p, d, actors });
    d[der.name] = evalExpr(der.fnBody.returnExpr, env);
  }
  return d;
}

function sampleArgCombos(t: ParsedTransition): Record<string, number | boolean>[] {
  if (t.args.length === 0) return [{}];
  if (t.args.length === 1) {
    const a = t.args[0];
    if (a.kind === "bool") return [{ [a.name]: true }, { [a.name]: false }];
    return [1, 2, 5, 10].map((v) => ({ [a.name]: v }));
  }
  // Small cartesian product for multi-arg transitions
  let combos: Record<string, number | boolean>[] = [{}];
  for (const a of t.args) {
    const vals = a.kind === "bool" ? [true, false] : [1, 5];
    const next: Record<string, number | boolean>[] = [];
    for (const c of combos) {
      for (const v of vals) next.push({ ...c, [a.name]: v });
    }
    combos = next.slice(0, 8);
  }
  return combos;
}

function stateKey(snap: DecodedSnapshot): string {
  return JSON.stringify(snap);
}

/**
 * Ultra-fast (~0.1ms) sound existential reachability prover via bounded concrete BFS.
 * Any transition fired by a valid concrete trace from `init` is mathematically guaranteed
 * to be reachable; any transition NOT reached here falls back to Z3 for exact verification.
 */
export function findFastReachableTransitions(
  flow: ParsedFlow,
  actionInstances: ActionInstance[],
  maxDepth: number,
  maxStates = 128,
): Map<string, number> {
  const reached = new Map<string, number>();

  // Pick a clean valid param assignment respecting min/max bounds
  const p: Record<string, number | boolean> = {};
  for (const param of flow.params) {
    if (param.kind === "bool") {
      p[param.name] = true;
    } else {
      const lo = param.min ?? 0;
      const hi = param.max ?? lo + 100;
      p[param.name] = Math.min(hi, Math.max(lo, lo > 0 ? Math.min(hi, lo + 9) : 10));
    }
  }

  const initS: Record<string, string | number | boolean> = {};
  for (const f of flow.fields) {
    if (f.initialExpr) {
      initS[f.name] = evalExpr(f.initialExpr, {
        bindings: { p: flow.initialParamName ?? "p" },
        s: initS,
        p,
        d: {},
        actors: {},
      });
    } else {
      initS[f.name] = f.initialLiteral!;
    }
  }

  const initActors: Record<string, Record<string, string | number | boolean>[]> = {};
  for (const g of flow.actors) {
    initActors[g.name] = Array.from({ length: g.count }, () => {
      const obj: Record<string, string | number | boolean> = {};
      for (const f of g.fields) obj[f.name] = f.initialLiteral!;
      return obj;
    });
  }

  const initSnap: DecodedSnapshot =
    flow.actors.length > 0 ? { s: initS, actors: initActors } : { s: initS };

  const visited = new Set<string>([stateKey(initSnap)]);
  const queue: Array<{ snap: DecodedSnapshot; depth: number }> = [{ snap: initSnap, depth: 0 }];
  const argCache = new Map(flow.transitions.map((t) => [t.name, sampleArgCombos(t)]));

  try {
    while (queue.length > 0 && reached.size < flow.transitions.length && visited.size < maxStates) {
      const { snap, depth } = queue.shift()!;
      if (depth >= maxDepth) continue;
      const actors = snap.actors ?? {};
      const d = computeDerived(flow, snap.s, p, actors);

      for (const inst of actionInstances) {
        const { t, actorIndex } = inst;
        if (!t.from.includes(String(snap.s.status))) continue;
        const combos = argCache.get(t.name) ?? [{}];

        for (const args of combos) {
          if (t.guard) {
            const gEnv = evalLocals(t.guard.fnBody.locals, {
              bindings: t.guard.bindings,
              s: snap.s,
              p,
              d,
              actors,
              args,
              actorGroup: t.actorGroup,
              actorIndex,
            });
            if (!evalExpr(t.guard.fnBody.returnExpr, gEnv)) continue;
          }

          if (!reached.has(t.name)) {
            reached.set(t.name, depth + 1);
            if (reached.size === flow.transitions.length) return reached;
          }

          // Advance state for BFS
          const aEnv = evalLocals(t.apply.locals, {
            bindings: t.apply.bindings,
            s: snap.s,
            p,
            d,
            actors,
            args,
            actorGroup: t.actorGroup,
            actorIndex,
          });
          const nextS: Record<string, string | number | boolean> = { ...snap.s };
          for (const [k, expr] of Object.entries(t.apply.updates)) {
            nextS[k] = evalExpr(expr, aEnv);
          }
          if (t.to !== undefined) nextS.status = t.to;

          let nextActors: Record<string, Record<string, string | number | boolean>[]> | undefined;
          if (flow.actors.length > 0) {
            nextActors = {};
            for (const g of flow.actors) {
              nextActors[g.name] = actors[g.name].map((a) => ({ ...a }));
            }
            if (t.actorGroup && actorIndex !== undefined && t.applyActor) {
              const aaEnv = evalLocals(t.applyActor.locals, {
                bindings: t.applyActor.bindings,
                s: snap.s,
                p,
                d,
                actors,
                args,
                actorGroup: t.actorGroup,
                actorIndex,
              });
              const updated = { ...nextActors[t.actorGroup][actorIndex] };
              for (const [k, expr] of Object.entries(t.applyActor.updates)) {
                updated[k] = evalExpr(expr, aaEnv);
              }
              nextActors[t.actorGroup][actorIndex] = updated;
            }
          }

          const nextSnap: DecodedSnapshot = nextActors
            ? { s: nextS, actors: nextActors }
            : { s: nextS };
          const key = stateKey(nextSnap);
          if (!visited.has(key) && visited.size < maxStates) {
            visited.add(key);
            queue.push({ snap: nextSnap, depth: depth + 1 });
          }
          // One firing per action instance per state is enough for fast reachability expansion
          break;
        }
      }
    }
  } catch {
    // Any unsupported edge case falls back cleanly to Z3 reachability
  }

  return reached;
}
