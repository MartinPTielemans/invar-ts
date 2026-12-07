import * as ts from "typescript";
import {
  unwrap,
  type ActionInstance,
  type CtxBindings,
  type FieldKind,
  type LocalBinding,
  type ParsedFlow,
  type ParsedInvariant,
  type ParsedTransition,
} from "./parser.js";

export interface SmtSnapshotNames {
  s: Record<string, string>;
  actors: Record<string, Record<string, string>[]>;
  records: Record<string, Record<string, string>[]>;
}

interface SmtEnv {
  bindings: CtxBindings;
  snap: SmtSnapshotNames;
  pNames: Record<string, string>;
  derivedNames?: Record<string, string>;
  argNames?: Record<string, string>;
  actorGroup?: string;
  actorIndex?: number;
  currentRecord?: Record<string, string>;
  actorLocals?: Record<string, Record<string, string>>;
  scalarLocals?: Record<string, string>;
}

const BIN_OPS: Partial<Record<ts.SyntaxKind, (l: string, r: string) => string>> = {
  [ts.SyntaxKind.PlusToken]: (l, r) => `(+ ${l} ${r})`,
  [ts.SyntaxKind.MinusToken]: (l, r) => `(- ${l} ${r})`,
  [ts.SyntaxKind.AsteriskToken]: (l, r) => `(* ${l} ${r})`,
  [ts.SyntaxKind.LessThanToken]: (l, r) => `(< ${l} ${r})`,
  [ts.SyntaxKind.LessThanEqualsToken]: (l, r) => `(<= ${l} ${r})`,
  [ts.SyntaxKind.GreaterThanToken]: (l, r) => `(> ${l} ${r})`,
  [ts.SyntaxKind.GreaterThanEqualsToken]: (l, r) => `(>= ${l} ${r})`,
  [ts.SyntaxKind.EqualsEqualsEqualsToken]: (l, r) => `(= ${l} ${r})`,
  [ts.SyntaxKind.EqualsEqualsToken]: (l, r) => `(= ${l} ${r})`,
  [ts.SyntaxKind.ExclamationEqualsEqualsToken]: (l, r) => `(not (= ${l} ${r}))`,
  [ts.SyntaxKind.ExclamationEqualsToken]: (l, r) => `(not (= ${l} ${r}))`,
  [ts.SyntaxKind.AmpersandAmpersandToken]: (l, r) => `(and ${l} ${r})`,
  [ts.SyntaxKind.BarBarToken]: (l, r) => `(or ${l} ${r})`,
};

export const smtInt = (n: number) => (n < 0 ? `(- ${Math.abs(n)})` : String(n));
export const smtBool = (b: boolean) => (b ? "true" : "false");
export const smtAnd = (parts: string[]) => (parts.length === 0 ? "true" : parts.length === 1 ? parts[0] : `(and ${parts.join(" ")})`);
export const smtOr = (parts: string[]) => (parts.length === 0 ? "false" : parts.length === 1 ? parts[0] : `(or ${parts.join(" ")})`);
export const smtLit = (kind: "int" | "bool", v: number | boolean) => (kind === "bool" ? smtBool(Boolean(v)) : smtInt(Number(v)));

export function parseSmtInt(raw: string): number {
  const s = raw.trim();
  const neg = s.match(/^\(\s*-\s*(\d+)\s*\)$/);
  return neg ? -Number(neg[1]) : Number(s);
}

function arrowBody(cb: ts.ArrowFunction): ts.Expression {
  return ts.isBlock(cb.body)
    ? unwrap(cb.body.statements.find(ts.isReturnStatement)!.expression!)
    : unwrap(cb.body);
}

export function createSmtEncoder(flow: ParsedFlow) {
  // Unified symbol table: flow.states occupy indices 0..states.length-1, followed by all enum values.
  const symbolTable: string[] = [];
  const symbolIndex = new Map<string, number>();
  const internSymbol = (s: string): number => {
    const existing = symbolIndex.get(s);
    if (existing !== undefined) return existing;
    const idx = symbolTable.length;
    symbolTable.push(s);
    symbolIndex.set(s, idx);
    return idx;
  };

  for (const st of flow.states) internSymbol(st);
  const stateIndex = new Map(flow.states.map((st, i) => [st, i]));

  for (const vals of Object.values(flow.enums)) vals.forEach(internSymbol);
  for (const p of flow.params) p.enumValues?.forEach(internSymbol);
  for (const f of flow.fields) f.enumValues?.forEach(internSymbol);
  for (const g of flow.actors) g.fields.forEach((f) => f.enumValues?.forEach(internSymbol));
  for (const r of flow.records) r.fields.forEach((f) => f.enumValues?.forEach(internSymbol));
  for (const t of flow.transitions) t.args.forEach((a) => a.enumValues?.forEach(internSymbol));

  const recordCountMap = new Map(flow.records.map((r) => [r.name, r.count]));

  const enumConstraint = (varName: string, values: string[] | undefined): string[] => {
    if (!values || values.length === 0) return [];
    const ids = values.map((v) => internSymbol(v));
    return [smtOr(ids.map((id) => `(= ${varName} ${smtInt(id)})`))];
  };

  const encodeValue = (kind: FieldKind | "index", v: string | number | boolean): string => {
    if (kind === "bool") return smtBool(Boolean(v));
    if (kind === "state" || kind === "enum") return smtInt(internSymbol(String(v)));
    return smtInt(Number(v));
  };

  const paramNames = (prefix: string) =>
    Object.fromEntries(flow.params.map((p) => [p.name, `${prefix}_p_${p.name}`]));

  const paramDecls = (pNames: Record<string, string>) =>
    flow.params.map((p) => `(declare-const ${pNames[p.name]} ${p.kind === "bool" ? "Bool" : "Int"})`);

  const paramAssertions = (pNames: Record<string, string>) =>
    flow.params.flatMap((p) => {
      if (p.kind === "enum") return enumConstraint(pNames[p.name], p.enumValues);
      if (p.kind !== "int") return [];
      return [
        ...(p.min !== undefined ? [`(>= ${pNames[p.name]} ${smtInt(p.min)})`] : []),
        ...(p.max !== undefined ? [`(<= ${pNames[p.name]} ${smtInt(p.max)})`] : []),
      ];
    });

  function snapshotNames(prefix: string): SmtSnapshotNames {
    const s = Object.fromEntries(flow.fields.map((f) => [f.name, `${prefix}_${f.name}`]));
    const actors = Object.fromEntries(
      flow.actors.map((g) => [
        g.name,
        Array.from({ length: g.count }, (_, i) =>
          Object.fromEntries(g.fields.map((f) => [f.name, `${prefix}_a_${g.name}_${i}_${f.name}`])),
        ),
      ]),
    );
    const records = Object.fromEntries(
      flow.records.map((r) => [
        r.name,
        Array.from({ length: r.count }, (_, i) =>
          Object.fromEntries(r.fields.map((f) => [f.name, `${prefix}_r_${r.name}_${i}_${f.name}`])),
        ),
      ]),
    );
    return { s, actors, records };
  }

  function snapshotDecls(snap: SmtSnapshotNames): string[] {
    return [
      ...flow.fields.map((f) => `(declare-const ${snap.s[f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`),
      ...flow.actors.flatMap((g) =>
        snap.actors[g.name].flatMap((av) =>
          g.fields.map((f) => `(declare-const ${av[f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`),
        ),
      ),
      ...flow.records.flatMap((r) =>
        snap.records[r.name].flatMap((rv) =>
          r.fields.map((f) => `(declare-const ${rv[f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`),
        ),
      ),
    ];
  }

  const domainAssertions = (snap: SmtSnapshotNames) => [
    `(>= ${snap.s.status} 0)`,
    `(< ${snap.s.status} ${flow.states.length})`,
    ...flow.fields.flatMap((f) => (f.kind === "enum" ? enumConstraint(snap.s[f.name], f.enumValues) : [])),
    ...flow.actors.flatMap((g) =>
      snap.actors[g.name].flatMap((av) =>
        g.fields.flatMap((f) => (f.kind === "enum" ? enumConstraint(av[f.name], f.enumValues) : [])),
      ),
    ),
    ...flow.records.flatMap((r) =>
      snap.records[r.name].flatMap((rv) =>
        r.fields.flatMap((f) => (f.kind === "enum" ? enumConstraint(rv[f.name], f.enumValues) : [])),
      ),
    ),
  ];

  const argNames = (t: ParsedTransition, prefix: string) =>
    Object.fromEntries(t.args.map((a) => [a.name, `${prefix}_${a.name}`]));

  const argDecls = (t: ParsedTransition, aNames: Record<string, string>) =>
    t.args.map((a) => `(declare-const ${aNames[a.name]} ${a.kind === "bool" ? "Bool" : "Int"})`);

  const argAssertions = (t: ParsedTransition, aNames: Record<string, string>): string[] =>
    t.args.flatMap((a) => {
      if (a.kind === "enum") return enumConstraint(aNames[a.name], a.enumValues);
      if (a.kind === "index") {
        const cnt = recordCountMap.get(a.record!);
        if (cnt === undefined) throw new Error(`Arg "${a.name}" references unknown record "${a.record}"`);
        return [`(>= ${aNames[a.name]} 0)`, `(< ${aNames[a.name]} ${smtInt(cnt)})`];
      }
      if (a.kind === "int") {
        return [
          ...(a.min !== undefined ? [`(>= ${aNames[a.name]} ${smtInt(a.min)})`] : []),
          ...(a.max !== undefined ? [`(<= ${aNames[a.name]} ${smtInt(a.max)})`] : []),
        ];
      }
      return [];
    });

  function resolveCollection(target: ts.Expression, env: SmtEnv): Record<string, string>[] {
    const t = unwrap(target);
    if (ts.isIdentifier(t) && env.bindings.others === t.text) {
      return env.snap.actors[env.actorGroup!].filter((_, i) => i !== env.actorIndex);
    }
    if (ts.isPropertyAccessExpression(t) && ts.isIdentifier(unwrap(t.expression))) {
      const root = (unwrap(t.expression) as ts.Identifier).text;
      if (root === env.bindings.actors) {
        const list = env.snap.actors[t.name.text];
        if (!list) throw new Error(`Unknown actor group: ${t.name.text}`);
        return list;
      }
      if (root === env.bindings.records) {
        const list = env.snap.records[t.name.text];
        if (!list) throw new Error(`Unknown record table: ${t.name.text}`);
        return list;
      }
    }
    throw new Error(`Expected actors.<group>, records.<table>, or others, got: ${target.getText()}`);
  }

  function wrapLocals(locals: LocalBinding[], env: SmtEnv, bodyFn: (e: SmtEnv) => string): string {
    if (locals.length === 0) return bodyFn(env);
    let cur = env;
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i < locals.length; i++) {
      const sym = `__loc_${locals[i].name}_${i}`;
      pairs.push([sym, compileExpr(locals[i].init, cur)]);
      cur = { ...cur, scalarLocals: { ...(cur.scalarLocals ?? {}), [locals[i].name]: sym } };
    }
    return pairs.reduceRight((acc, [sym, v]) => `(let ((${sym} ${v})) ${acc})`, bodyFn(cur));
  }

  function wrapDerived(snap: SmtSnapshotNames, pNames: Record<string, string>, bodyFn: (d: Record<string, string>) => string): string {
    if (flow.derived.length === 0) return bodyFn({});
    const derivedNames: Record<string, string> = {};
    const pairs: Array<[string, string]> = [];
    for (const d of flow.derived) {
      const sym = `__der_${d.name}`;
      pairs.push([sym, wrapLocals(d.fnBody.locals, { bindings: d.bindings, snap, pNames, derivedNames }, (e) => compileExpr(d.fnBody.returnExpr, e))]);
      derivedNames[d.name] = sym;
    }
    return pairs.reduceRight((acc, [sym, v]) => `(let ((${sym} ${v})) ${acc})`, bodyFn(derivedNames));
  }

  function compileExpr(expr: ts.Expression, env: SmtEnv): string {
    const e = unwrap(expr);

    if (ts.isPropertyAccessExpression(e) && e.name.text === "length") {
      const inner = unwrap(e.expression);
      if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "filter") {
        const cb = unwrap(inner.arguments[0]) as ts.ArrowFunction;
        const vName = cb.parameters[0].name.getText();
        const pred = arrowBody(cb);
        const terms = resolveCollection(inner.expression.expression, env).map(
          (item) => `(ite ${compileExpr(pred, { ...env, actorLocals: { ...env.actorLocals, [vName]: item } })} 1 0)`,
        );
        return terms.length === 0 ? "0" : terms.length === 1 ? terms[0] : `(+ ${terms.join(" ")})`;
      }
      return smtInt(resolveCollection(inner, env).length);
    }

    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const m = e.expression.name.text;
      if (m === "some" || m === "every") {
        const cb = unwrap(e.arguments[0]) as ts.ArrowFunction;
        const vName = cb.parameters[0].name.getText();
        const pred = arrowBody(cb);
        const clauses = resolveCollection(e.expression.expression, env).map((item) =>
          compileExpr(pred, { ...env, actorLocals: { ...env.actorLocals, [vName]: item } }),
        );
        return m === "some" ? smtOr(clauses) : smtAnd(clauses);
      }
      if (m === "reduce") {
        const cb = unwrap(e.arguments[0]) as ts.ArrowFunction;
        const accName = cb.parameters[0].name.getText();
        const itemName = cb.parameters[1].name.getText();
        const body = arrowBody(cb);
        const items = resolveCollection(e.expression.expression, env);
        let exprAcc = e.arguments[1] ? compileExpr(e.arguments[1], env) : "0";
        for (let i = 0; i < items.length; i++) {
          const sym = `__red_${accName}_${i}`;
          const step = compileExpr(body, {
            ...env,
            scalarLocals: { ...env.scalarLocals, [accName]: sym },
            actorLocals: { ...env.actorLocals, [itemName]: items[i] },
          });
          exprAcc = `(let ((${sym} ${exprAcc})) ${step})`;
        }
        return exprAcc;
      }
      if (ts.isIdentifier(e.expression.expression) && e.expression.expression.text === "Math" && (m === "max" || m === "min")) {
        const op = m === "max" ? ">=" : "<=";
        return `(let ((__ma ${compileExpr(e.arguments[0], env)}) (__mb ${compileExpr(e.arguments[1], env)})) (ite (${op} __ma __mb) __ma __mb))`;
      }
    }

    if (ts.isPropertyAccessExpression(e) && ts.isElementAccessExpression(unwrap(e.expression))) {
      const elem = unwrap(e.expression) as ts.ElementAccessExpression;
      const list = resolveCollection(elem.expression, env);
      const field = e.name.text;
      const idxExpr = unwrap(elem.argumentExpression);
      if (ts.isNumericLiteral(idxExpr)) {
        const item = list[Number(idxExpr.text)];
        if (item?.[field]) return item[field];
        throw new Error(`Out-of-bounds or missing field: ${e.getText()}`);
      }
      if (list.length === 0 || !list[0][field]) throw new Error(`Missing field "${field}" in ${e.getText()}`);
      if (list.length === 1) return list[0][field];
      const idxSmt = compileExpr(idxExpr, env);
      let acc = list[list.length - 1][field];
      for (let i = list.length - 2; i >= 0; i--) {
        acc = `(ite (= __idx ${smtInt(i)}) ${list[i][field]} ${acc})`;
      }
      return `(let ((__idx ${idxSmt})) ${acc})`;
    }

    if (ts.isIdentifier(e)) {
      if (env.scalarLocals && e.text in env.scalarLocals) return env.scalarLocals[e.text];
      if (e.text in flow.consts) {
        const cv = flow.consts[e.text];
        if (typeof cv === "boolean") return smtBool(cv);
        if (typeof cv === "string") return smtInt(internSymbol(cv));
        return smtInt(cv);
      }
      throw new Error(`Unknown identifier: "${e.text}"`);
    }

    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
      const name = (unwrap(e.expression) as ts.Identifier).text;
      const prop = e.name.text;
      const map =
        env.actorLocals?.[name] ??
        (name === env.bindings.record ? env.currentRecord : undefined) ??
        (name === env.bindings.s ? env.snap.s : undefined) ??
        (name === env.bindings.p ? env.pNames : undefined) ??
        (name === env.bindings.d ? env.derivedNames : undefined) ??
        (name === env.bindings.args ? env.argNames : undefined) ??
        (name === env.bindings.actor ? env.snap.actors[env.actorGroup!][env.actorIndex!] : undefined);
      if (map?.[prop]) return map[prop];
      throw new Error(`Unsupported property access: ${e.getText()}`);
    }

    if (ts.isNumericLiteral(e)) return smtInt(Number(e.text));
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return smtInt(internSymbol(e.text));
    if (e.kind === ts.SyntaxKind.TrueKeyword) return "true";
    if (e.kind === ts.SyntaxKind.FalseKeyword) return "false";
    if (ts.isPrefixUnaryExpression(e)) {
      const inner = compileExpr(e.operand, env);
      return e.operator === ts.SyntaxKind.ExclamationToken ? `(not ${inner})` : `(- 0 ${inner})`;
    }
    if (ts.isConditionalExpression(e)) {
      return `(ite ${compileExpr(e.condition, env)} ${compileExpr(e.whenTrue, env)} ${compileExpr(e.whenFalse, env)})`;
    }
    if (ts.isBinaryExpression(e) && BIN_OPS[e.operatorToken.kind]) {
      return BIN_OPS[e.operatorToken.kind]!(compileExpr(e.left, env), compileExpr(e.right, env));
    }
    throw new Error(`Unsupported proof expression: ${e.getText()}`);
  }

  // Track which fields are ever written by any transition so unwritten fields get automatic
  // immutability invariants in inductive proofs (prevents spurious NOT INDUCTIVE pre-states).
  const writtenStateFields = new Set<string>();
  const writtenActorFields = new Map<string, Set<string>>();
  const writtenRecordFields = new Map<string, Set<string>>();
  for (const t of flow.transitions) {
    if (t.to !== undefined) writtenStateFields.add("status");
    for (const k of Object.keys(t.apply.updates)) writtenStateFields.add(k);
    if (t.actorGroup && t.applyActor) {
      let set = writtenActorFields.get(t.actorGroup);
      if (!set) { set = new Set(); writtenActorFields.set(t.actorGroup, set); }
      for (const k of Object.keys(t.applyActor.updates)) set.add(k);
    }
    for (const [rName, rSpec] of Object.entries(t.applyRecords ?? {})) {
      let set = writtenRecordFields.get(rName);
      if (!set) { set = new Set(); writtenRecordFields.set(rName, set); }
      for (const k of Object.keys(rSpec.update.updates)) set.add(k);
    }
  }

  function initialFieldRhs(
    f: ParsedFlow["fields"][number],
    snap: SmtSnapshotNames,
    pNames: Record<string, string>,
  ): string {
    return f.initialExpr
      ? compileExpr(f.initialExpr, { bindings: { p: flow.initialParamName ?? "p" }, snap, pNames })
      : encodeValue(f.kind, f.initialLiteral!);
  }

  function initialRecordFieldRhs(
    r: ParsedFlow["records"][number],
    f: ParsedFlow["records"][number]["fields"][number],
    idx: number,
    snap: SmtSnapshotNames,
    pNames: Record<string, string>,
  ): string {
    if (!f.initialExpr) return encodeValue(f.kind, f.initialLiteral!);
    const baseRowEnv: SmtEnv = {
      bindings: {},
      snap,
      pNames,
      ...(r.indexParamName ? { scalarLocals: { [r.indexParamName]: smtInt(idx) } } : {}),
    };
    return wrapLocals(r.initialLocals, baseRowEnv, (e) => compileExpr(f.initialExpr!, e));
  }

  function initialAssertions(snap: SmtSnapshotNames, pNames: Record<string, string>): string[] {
    return [
      ...flow.fields.map((f) => `(= ${snap.s[f.name]} ${initialFieldRhs(f, snap, pNames)})`),
      ...flow.actors.flatMap((g) =>
        snap.actors[g.name].flatMap((av) =>
          g.fields.map((f) => `(= ${av[f.name]} ${encodeValue(f.kind, f.initialLiteral!)})`),
        ),
      ),
      ...flow.records.flatMap((r) =>
        snap.records[r.name].flatMap((rv, idx) =>
          r.fields.map((f) => `(= ${rv[f.name]} ${initialRecordFieldRhs(r, f, idx, snap, pNames)})`),
        ),
      ),
    ];
  }

  function immutableAssertions(snap: SmtSnapshotNames, pNames: Record<string, string>): string[] {
    return [
      ...flow.fields
        .filter((f) => !writtenStateFields.has(f.name))
        .map((f) => `(= ${snap.s[f.name]} ${initialFieldRhs(f, snap, pNames)})`),
      ...flow.actors.flatMap((g) => {
        const w = writtenActorFields.get(g.name);
        return snap.actors[g.name].flatMap((av) =>
          g.fields
            .filter((f) => !w?.has(f.name))
            .map((f) => `(= ${av[f.name]} ${encodeValue(f.kind, f.initialLiteral!)})`),
        );
      }),
      ...flow.records.flatMap((r) => {
        const w = writtenRecordFields.get(r.name);
        return snap.records[r.name].flatMap((rv, idx) =>
          r.fields
            .filter((f) => !w?.has(f.name))
            .map((f) => `(= ${rv[f.name]} ${initialRecordFieldRhs(r, f, idx, snap, pNames)})`),
        );
      }),
    ];
  }

  const invariantExpr = (inv: ParsedInvariant, snap: SmtSnapshotNames, pNames: Record<string, string>) =>
    wrapDerived(snap, pNames, (derivedNames) =>
      wrapLocals(inv.fnBody.locals, { bindings: inv.bindings, snap, pNames, derivedNames }, (e) => compileExpr(inv.fnBody.returnExpr, e)),
    );

  const allInvariantsExpr = (snap: SmtSnapshotNames, pNames: Record<string, string>) =>
    wrapDerived(snap, pNames, (derivedNames) =>
      smtAnd(
        flow.invariants.map((inv) =>
          wrapLocals(inv.fnBody.locals, { bindings: inv.bindings, snap, pNames, derivedNames }, (e) => compileExpr(inv.fnBody.returnExpr, e)),
        ),
      ),
    );

  function transitionExpr(
    inst: ActionInstance,
    pre: SmtSnapshotNames,
    aNames: Record<string, string>,
    pNames: Record<string, string>,
    post: SmtSnapshotNames,
  ): string {
    const { t, actorIndex } = inst;
    const baseEnv = (bindings: CtxBindings, derivedNames: Record<string, string>): SmtEnv => ({
      bindings, snap: pre, pNames, derivedNames, argNames: aNames, actorGroup: t.actorGroup, actorIndex,
    });

    return wrapDerived(pre, pNames, (derivedNames) => {
      const conds = [
        ...argAssertions(t, aNames),
        smtOr(t.from.map((st) => `(= ${pre.s.status} ${smtInt(stateIndex.get(st)!)})`)),
      ];
      if (t.guard) {
        conds.push(wrapLocals(t.guard.fnBody.locals, baseEnv(t.guard.bindings, derivedNames), (e) => compileExpr(t.guard!.fnBody.returnExpr, e)));
      }
      conds.push(
        wrapLocals(t.apply.locals, baseEnv(t.apply.bindings, derivedNames), (e) =>
          smtAnd(
            flow.fields.map((f) =>
              f.name === "status" && t.to !== undefined
                ? `(= ${post.s.status} ${smtInt(stateIndex.get(t.to)!)})`
                : t.apply.updates[f.name]
                  ? `(= ${post.s[f.name]} ${compileExpr(t.apply.updates[f.name], e)})`
                  : `(= ${post.s[f.name]} ${pre.s[f.name]})`,
            ),
          ),
        ),
      );
      for (const g of flow.actors) {
        for (let i = 0; i < g.count; i++) {
          if (t.actorGroup === g.name && actorIndex === i && t.applyActor) {
            conds.push(
              wrapLocals(t.applyActor.locals, baseEnv(t.applyActor.bindings, derivedNames), (e) =>
                smtAnd(
                  g.fields.map((f) =>
                    t.applyActor!.updates[f.name]
                      ? `(= ${post.actors[g.name][i][f.name]} ${compileExpr(t.applyActor!.updates[f.name], e)})`
                      : `(= ${post.actors[g.name][i][f.name]} ${pre.actors[g.name][i][f.name]})`,
                  ),
                ),
              ),
            );
          } else {
            for (const f of g.fields) conds.push(`(= ${post.actors[g.name][i][f.name]} ${pre.actors[g.name][i][f.name]})`);
          }
        }
      }
      for (const r of flow.records) {
        const recSpec = t.applyRecords?.[r.name];
        if (recSpec) {
          const buildRowUpdate = (i: number) =>
            wrapLocals(
              recSpec.update.locals,
              { ...baseEnv(recSpec.update.bindings, derivedNames), currentRecord: pre.records[r.name][i] },
              (e) =>
                smtAnd(
                  r.fields.map((f) =>
                    recSpec.update.updates[f.name]
                      ? `(= ${post.records[r.name][i][f.name]} ${compileExpr(recSpec.update.updates[f.name], e)})`
                      : `(= ${post.records[r.name][i][f.name]} ${pre.records[r.name][i][f.name]})`,
                  ),
                ),
            );
          const buildRowSame = (i: number) =>
            smtAnd(r.fields.map((f) => `(= ${post.records[r.name][i][f.name]} ${pre.records[r.name][i][f.name]})`));

          if (recSpec.mode === "all") {
            for (let i = 0; i < r.count; i++) conds.push(buildRowUpdate(i));
          } else if (recSpec.mode === "where") {
            for (let i = 0; i < r.count; i++) {
              const pred = wrapLocals(
                recSpec.where!.fnBody.locals,
                { ...baseEnv(recSpec.where!.bindings, derivedNames), currentRecord: pre.records[r.name][i] },
                (e) => compileExpr(recSpec.where!.fnBody.returnExpr, e),
              );
              conds.push(`(ite ${pred} ${buildRowUpdate(i)} ${buildRowSame(i)})`);
            }
          } else {
            const idxSym = `__ridx_${r.name}`;
            const idxExpr = wrapLocals(recSpec.at!.fnBody.locals, baseEnv(recSpec.at!.bindings, derivedNames), (e) =>
              compileExpr(recSpec.at!.fnBody.returnExpr, e),
            );
            const rowClauses: string[] = [`(>= ${idxSym} 0)`, `(< ${idxSym} ${smtInt(r.count)})`];
            for (let i = 0; i < r.count; i++) {
              rowClauses.push(`(ite (= ${idxSym} ${smtInt(i)}) ${buildRowUpdate(i)} ${buildRowSame(i)})`);
            }
            conds.push(`(let ((${idxSym} ${idxExpr})) ${smtAnd(rowClauses)})`);
          }
        } else {
          for (let i = 0; i < r.count; i++) {
            for (const f of r.fields) conds.push(`(= ${post.records[r.name][i][f.name]} ${pre.records[r.name][i][f.name]})`);
          }
        }
      }
      return smtAnd(conds);
    });
  }

  const snapshotVarList = (snap: SmtSnapshotNames) => [
    ...flow.fields.map((f) => snap.s[f.name]),
    ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.map((f) => av[f.name]))),
    ...flow.records.flatMap((r) => snap.records[r.name].flatMap((rv) => r.fields.map((f) => rv[f.name]))),
  ];

  const decodeScalar = (kind: FieldKind | "index", raw: string | undefined): string | number | boolean => {
    if (kind === "bool") return raw === "true";
    if (kind === "state" || kind === "enum") return symbolTable[parseSmtInt(raw ?? "0")] ?? "?";
    return parseSmtInt(raw ?? "0");
  };

  const decodeValuesToParams = (vals: Map<string, string>, pNames: Record<string, string>) =>
    Object.fromEntries(flow.params.map((p) => [p.name, decodeScalar(p.kind, vals.get(pNames[p.name]))]));

  function decodeValuesToSnapshot(vals: Map<string, string>, snap: SmtSnapshotNames) {
    const s = Object.fromEntries(
      flow.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(snap.s[f.name]))]),
    );
    const out: {
      s: Record<string, string | number | boolean>;
      actors?: Record<string, Record<string, string | number | boolean>[]>;
      records?: Record<string, Record<string, string | number | boolean>[]>;
    } = { s };
    if (flow.actors.length > 0) {
      out.actors = Object.fromEntries(
        flow.actors.map((g) => [
          g.name,
          snap.actors[g.name].map((av) =>
            Object.fromEntries(g.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(av[f.name]))])),
          ),
        ]),
      );
    }
    if (flow.records.length > 0) {
      out.records = Object.fromEntries(
        flow.records.map((r) => [
          r.name,
          snap.records[r.name].map((rv) =>
            Object.fromEntries(r.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(rv[f.name]))])),
          ),
        ]),
      );
    }
    return out;
  }

  const decodeValuesToArgs = (vals: Map<string, string>, t: ParsedTransition, aNames: Record<string, string>) =>
    t.args.length === 0
      ? undefined
      : Object.fromEntries(t.args.map((a) => [a.name, decodeScalar(a.kind, vals.get(aNames[a.name]))]));

  const actionInstances: ActionInstance[] = flow.transitions.flatMap((t) => {
    if (!t.actorGroup) return [{ t, label: "" }];
    const g = flow.actors.find((a) => a.name === t.actorGroup);
    if (!g) throw new Error(`Transition "${t.name}" references unknown actor "${t.actorGroup}"`);
    return Array.from({ length: g.count }, (_, i) => ({ t, actorIndex: i, label: `${g.name}#${i}` }));
  });

  return {
    stateIndex, symbolIndex, symbolTable, encodeValue, paramNames, paramDecls, paramAssertions,
    snapshotNames, snapshotDecls, domainAssertions, argNames, argDecls, argAssertions,
    initialAssertions, immutableAssertions, invariantExpr, allInvariantsExpr, transitionExpr, snapshotVarList,
    decodeValuesToParams, decodeValuesToSnapshot, decodeValuesToArgs, actionInstances,
  };
}
