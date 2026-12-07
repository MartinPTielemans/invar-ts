import * as ts from "typescript";
import type {
  ActionInstance,
  CtxBindings,
  LocalBinding,
  ParsedFlow,
  ParsedInvariant,
  ParsedTransition,
} from "./verifier.js";

export interface SmtSnapshotNames {
  s: Record<string, string>;
  actors: Record<string, Record<string, string>[]>;
}

export interface SmtEnv {
  bindings: CtxBindings;
  snap: SmtSnapshotNames;
  pNames: Record<string, string>;
  derivedNames?: Record<string, string>;
  argNames?: Record<string, string>;
  actorGroup?: string;
  actorIndex?: number;
  actorLocals?: Record<string, Record<string, string>>;
  scalarLocals?: Record<string, string>;
}

export function smtInt(n: number): string {
  return n < 0 ? `(- ${Math.abs(n)})` : String(n);
}

export function smtBool(b: boolean): string {
  return b ? "true" : "false";
}

export function smtAnd(parts: string[]): string {
  if (parts.length === 0) return "true";
  if (parts.length === 1) return parts[0];
  return `(and ${parts.join(" ")})`;
}

export function smtOr(parts: string[]): string {
  if (parts.length === 0) return "false";
  if (parts.length === 1) return parts[0];
  return `(or ${parts.join(" ")})`;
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

export function createSmtEncoder(flow: ParsedFlow) {
  const stateIndex = new Map<string, number>();
  flow.states.forEach((st, i) => stateIndex.set(st, i));

  function paramNames(prefix: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const p of flow.params) out[p.name] = `${prefix}_p_${p.name}`;
    return out;
  }

  function paramDecls(pNames: Record<string, string>): string[] {
    return flow.params.map(
      (p) => `(declare-const ${pNames[p.name]} ${p.kind === "bool" ? "Bool" : "Int"})`,
    );
  }

  function paramAssertions(pNames: Record<string, string>): string[] {
    const out: string[] = [];
    for (const p of flow.params) {
      if (p.kind === "int") {
        if (p.min !== undefined) out.push(`(>= ${pNames[p.name]} ${smtInt(p.min)})`);
        if (p.max !== undefined) out.push(`(<= ${pNames[p.name]} ${smtInt(p.max)})`);
      }
    }
    return out;
  }

  function snapshotNames(prefix: string): SmtSnapshotNames {
    const s: Record<string, string> = {};
    for (const f of flow.fields) s[f.name] = `${prefix}_${f.name}`;
    const actors: Record<string, Record<string, string>[]> = {};
    for (const g of flow.actors) {
      actors[g.name] = [];
      for (let i = 0; i < g.count; i++) {
        const av: Record<string, string> = {};
        for (const f of g.fields) av[f.name] = `${prefix}_a_${g.name}_${i}_${f.name}`;
        actors[g.name].push(av);
      }
    }
    return { s, actors };
  }

  function snapshotDecls(snap: SmtSnapshotNames): string[] {
    const out: string[] = [];
    for (const f of flow.fields) {
      out.push(`(declare-const ${snap.s[f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`);
    }
    for (const g of flow.actors) {
      for (let i = 0; i < g.count; i++) {
        for (const f of g.fields) {
          out.push(
            `(declare-const ${snap.actors[g.name][i][f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`,
          );
        }
      }
    }
    return out;
  }

  function domainAssertions(snap: SmtSnapshotNames): string[] {
    return [
      `(>= ${snap.s.status} 0)`,
      `(< ${snap.s.status} ${flow.states.length})`,
    ];
  }

  function argNames(t: ParsedTransition, prefix: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const a of t.args) out[a.name] = `${prefix}_${a.name}`;
    return out;
  }

  function argDecls(t: ParsedTransition, aNames: Record<string, string>): string[] {
    return t.args.map(
      (a) => `(declare-const ${aNames[a.name]} ${a.kind === "bool" ? "Bool" : "Int"})`,
    );
  }

  function resolveActorArray(target: ts.Expression, env: SmtEnv): Record<string, string>[] {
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

  function wrapLocals(
    locals: LocalBinding[],
    env: SmtEnv,
    compileBody: (innerEnv: SmtEnv) => string,
  ): string {
    if (locals.length === 0) return compileBody(env);
    let curEnv = env;
    const wrappers: Array<[string, string]> = [];
    for (let i = 0; i < locals.length; i++) {
      const l = locals[i];
      const sym = `__loc_${l.name}_${i}`;
      const valExpr = compileExpr(l.init, curEnv);
      wrappers.push([sym, valExpr]);
      curEnv = {
        ...curEnv,
        scalarLocals: { ...(curEnv.scalarLocals ?? {}), [l.name]: sym },
      };
    }
    let body = compileBody(curEnv);
    for (let i = wrappers.length - 1; i >= 0; i--) {
      body = `(let ((${wrappers[i][0]} ${wrappers[i][1]})) ${body})`;
    }
    return body;
  }

  function wrapDerived(
    snap: SmtSnapshotNames,
    pNames: Record<string, string>,
    compileBody: (derivedNames: Record<string, string>) => string,
  ): string {
    if (flow.derived.length === 0) return compileBody({});
    const derivedNames: Record<string, string> = {};
    const bindings: Array<[string, string]> = [];
    for (const d of flow.derived) {
      const sym = `__der_${d.name}`;
      const expr = wrapLocals(
        d.fnBody.locals,
        { bindings: d.bindings, snap, pNames, derivedNames },
        (e) => compileExpr(d.fnBody.returnExpr, e),
      );
      bindings.push([sym, expr]);
      derivedNames[d.name] = sym;
    }
    let body = compileBody(derivedNames);
    for (let i = bindings.length - 1; i >= 0; i--) {
      body = `(let ((${bindings[i][0]} ${bindings[i][1]})) ${body})`;
    }
    return body;
  }

  function compileExpr(expr: ts.Expression, env: SmtEnv): string {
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
        if (items.length === 0) return "0";
        const terms = items.map((item) => {
          const pred = compileExpr(predBody, {
            ...env,
            actorLocals: { ...(env.actorLocals ?? {}), [itemVarName]: item },
          });
          return `(ite ${pred} 1 0)`;
        });
        return terms.length === 1 ? terms[0] : `(+ ${terms.join(" ")})`;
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
      const clauses = items.map((item) =>
        compileExpr(predBody, {
          ...env,
          actorLocals: { ...(env.actorLocals ?? {}), [itemVarName]: item },
        }),
      );
      return method === "some" ? smtOr(clauses) : smtAnd(clauses);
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
      return e.expression.name.text === "max"
        ? `(let ((__ma ${a}) (__mb ${b})) (ite (>= __ma __mb) __ma __mb))`
        : `(let ((__ma ${a}) (__mb ${b})) (ite (<= __ma __mb) __ma __mb))`;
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
          const v = env.pNames[prop];
          if (!v) throw new Error(`Unknown param "${prop}"`);
          return v;
        }
        if (env.bindings.d && name === env.bindings.d) {
          const v = env.derivedNames?.[prop];
          if (!v) throw new Error(`Unknown derived field "${prop}"`);
          return v;
        }
        if (env.bindings.args && name === env.bindings.args) {
          const v = env.argNames?.[prop];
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

    if (ts.isNumericLiteral(e)) return smtInt(Number(e.text));

    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) {
      const idx = stateIndex.get(e.text);
      if (idx === undefined) throw new Error(`Unknown state literal "${e.text}"`);
      return smtInt(idx);
    }

    if (e.kind === ts.SyntaxKind.TrueKeyword) return "true";
    if (e.kind === ts.SyntaxKind.FalseKeyword) return "false";

    if (ts.isPrefixUnaryExpression(e)) {
      const inner = compileExpr(e.operand, env);
      if (e.operator === ts.SyntaxKind.ExclamationToken) return `(not ${inner})`;
      if (e.operator === ts.SyntaxKind.MinusToken) return `(- 0 ${inner})`;
      throw new Error(`Unsupported unary op: ${e.getText()}`);
    }

    if (ts.isConditionalExpression(e)) {
      return `(ite ${compileExpr(e.condition, env)} ${compileExpr(e.whenTrue, env)} ${compileExpr(e.whenFalse, env)})`;
    }

    if (ts.isBinaryExpression(e)) {
      const l = compileExpr(e.left, env);
      const r = compileExpr(e.right, env);
      switch (e.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken:
          return `(+ ${l} ${r})`;
        case ts.SyntaxKind.MinusToken:
          return `(- ${l} ${r})`;
        case ts.SyntaxKind.AsteriskToken:
          return `(* ${l} ${r})`;
        case ts.SyntaxKind.LessThanToken:
          return `(< ${l} ${r})`;
        case ts.SyntaxKind.LessThanEqualsToken:
          return `(<= ${l} ${r})`;
        case ts.SyntaxKind.GreaterThanToken:
          return `(> ${l} ${r})`;
        case ts.SyntaxKind.GreaterThanEqualsToken:
          return `(>= ${l} ${r})`;
        case ts.SyntaxKind.EqualsEqualsEqualsToken:
        case ts.SyntaxKind.EqualsEqualsToken:
          return `(= ${l} ${r})`;
        case ts.SyntaxKind.ExclamationEqualsEqualsToken:
        case ts.SyntaxKind.ExclamationEqualsToken:
          return `(not (= ${l} ${r}))`;
        case ts.SyntaxKind.AmpersandAmpersandToken:
          return `(and ${l} ${r})`;
        case ts.SyntaxKind.BarBarToken:
          return `(or ${l} ${r})`;
        default:
          throw new Error(`Unsupported binary op: ${e.operatorToken.getText()}`);
      }
    }

    throw new Error(`Unsupported expression in proof DSL: ${e.getText()}`);
  }

  function initialAssertions(snap: SmtSnapshotNames, pNames: Record<string, string>): string[] {
    const out: string[] = [];
    for (const f of flow.fields) {
      if (f.initialExpr) {
        const rhs = compileExpr(f.initialExpr, {
          bindings: { p: flow.initialParamName ?? "p" },
          snap,
          pNames,
        });
        out.push(`(= ${snap.s[f.name]} ${rhs})`);
      } else if (f.kind === "state") {
        out.push(`(= ${snap.s[f.name]} ${smtInt(stateIndex.get(String(f.initialLiteral))!)})`);
      } else if (f.kind === "bool") {
        out.push(`(= ${snap.s[f.name]} ${smtBool(Boolean(f.initialLiteral))})`);
      } else {
        out.push(`(= ${snap.s[f.name]} ${smtInt(Number(f.initialLiteral))})`);
      }
    }
    for (const g of flow.actors) {
      for (let i = 0; i < g.count; i++) {
        for (const f of g.fields) {
          out.push(
            `(= ${snap.actors[g.name][i][f.name]} ${
              f.kind === "bool"
                ? smtBool(Boolean(f.initialLiteral))
                : smtInt(Number(f.initialLiteral))
            })`,
          );
        }
      }
    }
    return out;
  }

  function invariantExpr(
    inv: ParsedInvariant,
    snap: SmtSnapshotNames,
    pNames: Record<string, string>,
  ): string {
    return wrapDerived(snap, pNames, (derivedNames) =>
      wrapLocals(
        inv.fnBody.locals,
        { bindings: inv.bindings, snap, pNames, derivedNames },
        (env) => compileExpr(inv.fnBody.returnExpr, env),
      ),
    );
  }

  function allInvariantsExpr(snap: SmtSnapshotNames, pNames: Record<string, string>): string {
    return wrapDerived(snap, pNames, (derivedNames) =>
      smtAnd(
        flow.invariants.map((inv) =>
          wrapLocals(
            inv.fnBody.locals,
            { bindings: inv.bindings, snap, pNames, derivedNames },
            (env) => compileExpr(inv.fnBody.returnExpr, env),
          ),
        ),
      ),
    );
  }

  function transitionExpr(
    inst: ActionInstance,
    pre: SmtSnapshotNames,
    aNames: Record<string, string>,
    pNames: Record<string, string>,
    post: SmtSnapshotNames,
  ): string {
    const { t, actorIndex } = inst;
    return wrapDerived(pre, pNames, (derivedNames) => {
      const conds: string[] = [];
      conds.push(
        smtOr(t.from.map((st) => `(= ${pre.s.status} ${smtInt(stateIndex.get(st)!)})`)),
      );

      if (t.guard) {
        conds.push(
          wrapLocals(
            t.guard.fnBody.locals,
            {
              bindings: t.guard.bindings,
              snap: pre,
              pNames,
              derivedNames,
              argNames: aNames,
              actorGroup: t.actorGroup,
              actorIndex,
            },
            (env) => compileExpr(t.guard!.fnBody.returnExpr, env),
          ),
        );
      }

      conds.push(
        wrapLocals(
          t.apply.locals,
          {
            bindings: t.apply.bindings,
            snap: pre,
            pNames,
            derivedNames,
            argNames: aNames,
            actorGroup: t.actorGroup,
            actorIndex,
          },
          (env) => {
            const eqs: string[] = [];
            for (const f of flow.fields) {
              if (f.name === "status" && t.to !== undefined) {
                eqs.push(`(= ${post.s.status} ${smtInt(stateIndex.get(t.to)!)})`);
              } else if (t.apply.updates[f.name]) {
                eqs.push(`(= ${post.s[f.name]} ${compileExpr(t.apply.updates[f.name], env)})`);
              } else {
                eqs.push(`(= ${post.s[f.name]} ${pre.s[f.name]})`);
              }
            }
            return smtAnd(eqs);
          },
        ),
      );

      if (flow.actors.length > 0) {
        const actorEqs: string[] = [];
        for (const g of flow.actors) {
          for (let i = 0; i < g.count; i++) {
            const isTarget = t.actorGroup === g.name && actorIndex === i && t.applyActor;
            if (isTarget) {
              actorEqs.push(
                wrapLocals(
                  t.applyActor!.locals,
                  {
                    bindings: t.applyActor!.bindings,
                    snap: pre,
                    pNames,
                    derivedNames,
                    argNames: aNames,
                    actorGroup: t.actorGroup,
                    actorIndex,
                  },
                  (env) => {
                    const eqs: string[] = [];
                    for (const f of g.fields) {
                      if (t.applyActor!.updates[f.name]) {
                        eqs.push(
                          `(= ${post.actors[g.name][i][f.name]} ${compileExpr(t.applyActor!.updates[f.name], env)})`,
                        );
                      } else {
                        eqs.push(
                          `(= ${post.actors[g.name][i][f.name]} ${pre.actors[g.name][i][f.name]})`,
                        );
                      }
                    }
                    return smtAnd(eqs);
                  },
                ),
              );
            } else {
              for (const f of g.fields) {
                actorEqs.push(
                  `(= ${post.actors[g.name][i][f.name]} ${pre.actors[g.name][i][f.name]})`,
                );
              }
            }
          }
        }
        conds.push(smtAnd(actorEqs));
      }

      return smtAnd(conds);
    });
  }

  function snapshotVarList(snap: SmtSnapshotNames): string[] {
    const out: string[] = flow.fields.map((f) => snap.s[f.name]);
    for (const g of flow.actors) {
      for (let i = 0; i < g.count; i++) {
        for (const f of g.fields) out.push(snap.actors[g.name][i][f.name]);
      }
    }
    return out;
  }

  function decodeValuesToParams(
    vals: Map<string, string>,
    pNames: Record<string, string>,
  ): Record<string, number | boolean> {
    const out: Record<string, number | boolean> = {};
    for (const p of flow.params) {
      const raw = vals.get(pNames[p.name]) ?? "0";
      out[p.name] = p.kind === "bool" ? raw === "true" : parseSmtInt(raw);
    }
    return out;
  }

  function decodeValuesToSnapshot(
    vals: Map<string, string>,
    snap: SmtSnapshotNames,
  ) {
    const s: Record<string, string | number | boolean> = {};
    for (const f of flow.fields) {
      const raw = vals.get(snap.s[f.name]) ?? "0";
      if (f.kind === "state") {
        const idx = parseSmtInt(raw);
        s[f.name] = flow.states[idx] ?? `?(${idx})`;
      } else if (f.kind === "bool") {
        s[f.name] = raw === "true";
      } else {
        s[f.name] = parseSmtInt(raw);
      }
    }
    if (flow.actors.length === 0) return { s };
    const actors: Record<string, Record<string, string | number | boolean>[]> = {};
    for (const g of flow.actors) {
      actors[g.name] = [];
      for (let i = 0; i < g.count; i++) {
        const a: Record<string, string | number | boolean> = {};
        for (const f of g.fields) {
          const raw = vals.get(snap.actors[g.name][i][f.name]) ?? "0";
          a[f.name] = f.kind === "bool" ? raw === "true" : parseSmtInt(raw);
        }
        actors[g.name].push(a);
      }
    }
    return { s, actors };
  }

  function decodeValuesToArgs(
    vals: Map<string, string>,
    t: ParsedTransition,
    aNames: Record<string, string>,
  ) {
    if (t.args.length === 0) return undefined;
    const out: Record<string, number | boolean> = {};
    for (const a of t.args) {
      const raw = vals.get(aNames[a.name]) ?? "0";
      out[a.name] = a.kind === "bool" ? raw === "true" : parseSmtInt(raw);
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
    stateIndex,
    paramNames,
    paramDecls,
    paramAssertions,
    snapshotNames,
    snapshotDecls,
    domainAssertions,
    argNames,
    argDecls,
    initialAssertions,
    invariantExpr,
    allInvariantsExpr,
    transitionExpr,
    snapshotVarList,
    decodeValuesToParams,
    decodeValuesToSnapshot,
    decodeValuesToArgs,
    actionInstances,
  };
}

export function parseSmtInt(raw: string): number {
  const s = raw.trim();
  const neg = s.match(/^\(\s*-\s*(\d+)\s*\)$/);
  if (neg) return -Number(neg[1]);
  return Number(s);
}
