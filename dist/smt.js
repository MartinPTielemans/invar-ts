import * as ts from "typescript";
import { unwrap, } from "./parser.js";
const BIN_OPS = {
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
export const smtInt = (n) => (n < 0 ? `(- ${Math.abs(n)})` : String(n));
export const smtBool = (b) => (b ? "true" : "false");
export const smtAnd = (parts) => (parts.length === 0 ? "true" : parts.length === 1 ? parts[0] : `(and ${parts.join(" ")})`);
export const smtOr = (parts) => (parts.length === 0 ? "false" : parts.length === 1 ? parts[0] : `(or ${parts.join(" ")})`);
export const smtLit = (kind, v) => (kind === "bool" ? smtBool(Boolean(v)) : smtInt(Number(v)));
export function parseSmtInt(raw) {
    const s = raw.trim();
    const neg = s.match(/^\(\s*-\s*(\d+)\s*\)$/);
    return neg ? -Number(neg[1]) : Number(s);
}
function arrowBody(cb) {
    return ts.isBlock(cb.body)
        ? unwrap(cb.body.statements.find(ts.isReturnStatement).expression)
        : unwrap(cb.body);
}
export function createSmtEncoder(flow) {
    const stateIndex = new Map(flow.states.map((st, i) => [st, i]));
    const paramNames = (prefix) => Object.fromEntries(flow.params.map((p) => [p.name, `${prefix}_p_${p.name}`]));
    const paramDecls = (pNames) => flow.params.map((p) => `(declare-const ${pNames[p.name]} ${p.kind === "bool" ? "Bool" : "Int"})`);
    const paramAssertions = (pNames) => flow.params.flatMap((p) => p.kind !== "int"
        ? []
        : [
            ...(p.min !== undefined ? [`(>= ${pNames[p.name]} ${smtInt(p.min)})`] : []),
            ...(p.max !== undefined ? [`(<= ${pNames[p.name]} ${smtInt(p.max)})`] : []),
        ]);
    function snapshotNames(prefix) {
        const s = Object.fromEntries(flow.fields.map((f) => [f.name, `${prefix}_${f.name}`]));
        const actors = Object.fromEntries(flow.actors.map((g) => [
            g.name,
            Array.from({ length: g.count }, (_, i) => Object.fromEntries(g.fields.map((f) => [f.name, `${prefix}_a_${g.name}_${i}_${f.name}`]))),
        ]));
        return { s, actors };
    }
    function snapshotDecls(snap) {
        return [
            ...flow.fields.map((f) => `(declare-const ${snap.s[f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`),
            ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.map((f) => `(declare-const ${av[f.name]} ${f.kind === "bool" ? "Bool" : "Int"})`))),
        ];
    }
    const domainAssertions = (snap) => [
        `(>= ${snap.s.status} 0)`,
        `(< ${snap.s.status} ${flow.states.length})`,
    ];
    const argNames = (t, prefix) => Object.fromEntries(t.args.map((a) => [a.name, `${prefix}_${a.name}`]));
    const argDecls = (t, aNames) => t.args.map((a) => `(declare-const ${aNames[a.name]} ${a.kind === "bool" ? "Bool" : "Int"})`);
    function resolveActors(target, env) {
        const t = unwrap(target);
        if (ts.isIdentifier(t) && env.bindings.others === t.text) {
            return env.snap.actors[env.actorGroup].filter((_, i) => i !== env.actorIndex);
        }
        if (ts.isPropertyAccessExpression(t) && ts.isIdentifier(unwrap(t.expression)) && unwrap(t.expression).text === env.bindings.actors) {
            return env.snap.actors[t.name.text];
        }
        throw new Error(`Expected actors.<group> or others, got: ${target.getText()}`);
    }
    function wrapLocals(locals, env, bodyFn) {
        if (locals.length === 0)
            return bodyFn(env);
        let cur = env;
        const pairs = [];
        for (let i = 0; i < locals.length; i++) {
            const sym = `__loc_${locals[i].name}_${i}`;
            pairs.push([sym, compileExpr(locals[i].init, cur)]);
            cur = { ...cur, scalarLocals: { ...(cur.scalarLocals ?? {}), [locals[i].name]: sym } };
        }
        return pairs.reduceRight((acc, [sym, v]) => `(let ((${sym} ${v})) ${acc})`, bodyFn(cur));
    }
    function wrapDerived(snap, pNames, bodyFn) {
        if (flow.derived.length === 0)
            return bodyFn({});
        const derivedNames = {};
        const pairs = [];
        for (const d of flow.derived) {
            const sym = `__der_${d.name}`;
            pairs.push([sym, wrapLocals(d.fnBody.locals, { bindings: d.bindings, snap, pNames, derivedNames }, (e) => compileExpr(d.fnBody.returnExpr, e))]);
            derivedNames[d.name] = sym;
        }
        return pairs.reduceRight((acc, [sym, v]) => `(let ((${sym} ${v})) ${acc})`, bodyFn(derivedNames));
    }
    function compileExpr(expr, env) {
        const e = unwrap(expr);
        if (ts.isPropertyAccessExpression(e) && e.name.text === "length") {
            const inner = unwrap(e.expression);
            if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "filter") {
                const cb = unwrap(inner.arguments[0]);
                const vName = cb.parameters[0].name.getText();
                const pred = arrowBody(cb);
                const terms = resolveActors(inner.expression.expression, env).map((item) => `(ite ${compileExpr(pred, { ...env, actorLocals: { ...env.actorLocals, [vName]: item } })} 1 0)`);
                return terms.length === 0 ? "0" : terms.length === 1 ? terms[0] : `(+ ${terms.join(" ")})`;
            }
            return smtInt(resolveActors(inner, env).length);
        }
        if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
            const m = e.expression.name.text;
            if (m === "some" || m === "every") {
                const cb = unwrap(e.arguments[0]);
                const vName = cb.parameters[0].name.getText();
                const pred = arrowBody(cb);
                const clauses = resolveActors(e.expression.expression, env).map((item) => compileExpr(pred, { ...env, actorLocals: { ...env.actorLocals, [vName]: item } }));
                return m === "some" ? smtOr(clauses) : smtAnd(clauses);
            }
            if (m === "reduce") {
                const cb = unwrap(e.arguments[0]);
                const accName = cb.parameters[0].name.getText();
                const itemName = cb.parameters[1].name.getText();
                const body = arrowBody(cb);
                const items = resolveActors(e.expression.expression, env);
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
            const elem = unwrap(e.expression);
            const idxExpr = unwrap(elem.argumentExpression);
            if (ts.isNumericLiteral(idxExpr)) {
                const list = resolveActors(elem.expression, env);
                const item = list[Number(idxExpr.text)];
                if (item?.[e.name.text])
                    return item[e.name.text];
            }
        }
        if (ts.isIdentifier(e)) {
            if (env.scalarLocals && e.text in env.scalarLocals)
                return env.scalarLocals[e.text];
            throw new Error(`Unknown identifier: "${e.text}"`);
        }
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
            const name = unwrap(e.expression).text;
            const prop = e.name.text;
            const map = env.actorLocals?.[name] ??
                (name === env.bindings.s ? env.snap.s : undefined) ??
                (name === env.bindings.p ? env.pNames : undefined) ??
                (name === env.bindings.d ? env.derivedNames : undefined) ??
                (name === env.bindings.args ? env.argNames : undefined) ??
                (name === env.bindings.actor ? env.snap.actors[env.actorGroup][env.actorIndex] : undefined);
            if (map?.[prop])
                return map[prop];
            throw new Error(`Unsupported property access: ${e.getText()}`);
        }
        if (ts.isNumericLiteral(e))
            return smtInt(Number(e.text));
        if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
            return smtInt(stateIndex.get(e.text));
        if (e.kind === ts.SyntaxKind.TrueKeyword)
            return "true";
        if (e.kind === ts.SyntaxKind.FalseKeyword)
            return "false";
        if (ts.isPrefixUnaryExpression(e)) {
            const inner = compileExpr(e.operand, env);
            return e.operator === ts.SyntaxKind.ExclamationToken ? `(not ${inner})` : `(- 0 ${inner})`;
        }
        if (ts.isConditionalExpression(e)) {
            return `(ite ${compileExpr(e.condition, env)} ${compileExpr(e.whenTrue, env)} ${compileExpr(e.whenFalse, env)})`;
        }
        if (ts.isBinaryExpression(e) && BIN_OPS[e.operatorToken.kind]) {
            return BIN_OPS[e.operatorToken.kind](compileExpr(e.left, env), compileExpr(e.right, env));
        }
        throw new Error(`Unsupported proof expression: ${e.getText()}`);
    }
    function initialAssertions(snap, pNames) {
        return [
            ...flow.fields.map((f) => {
                const rhs = f.initialExpr
                    ? compileExpr(f.initialExpr, { bindings: { p: flow.initialParamName ?? "p" }, snap, pNames })
                    : f.kind === "state"
                        ? smtInt(stateIndex.get(String(f.initialLiteral)))
                        : smtLit(f.kind, f.initialLiteral);
                return `(= ${snap.s[f.name]} ${rhs})`;
            }),
            ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.map((f) => `(= ${av[f.name]} ${smtLit(f.kind, f.initialLiteral)})`))),
        ];
    }
    const invariantExpr = (inv, snap, pNames) => wrapDerived(snap, pNames, (derivedNames) => wrapLocals(inv.fnBody.locals, { bindings: inv.bindings, snap, pNames, derivedNames }, (e) => compileExpr(inv.fnBody.returnExpr, e)));
    const allInvariantsExpr = (snap, pNames) => wrapDerived(snap, pNames, (derivedNames) => smtAnd(flow.invariants.map((inv) => wrapLocals(inv.fnBody.locals, { bindings: inv.bindings, snap, pNames, derivedNames }, (e) => compileExpr(inv.fnBody.returnExpr, e)))));
    function transitionExpr(inst, pre, aNames, pNames, post) {
        const { t, actorIndex } = inst;
        const baseEnv = (bindings, derivedNames) => ({
            bindings, snap: pre, pNames, derivedNames, argNames: aNames, actorGroup: t.actorGroup, actorIndex,
        });
        return wrapDerived(pre, pNames, (derivedNames) => {
            const conds = [smtOr(t.from.map((st) => `(= ${pre.s.status} ${smtInt(stateIndex.get(st))})`))];
            if (t.guard) {
                conds.push(wrapLocals(t.guard.fnBody.locals, baseEnv(t.guard.bindings, derivedNames), (e) => compileExpr(t.guard.fnBody.returnExpr, e)));
            }
            conds.push(wrapLocals(t.apply.locals, baseEnv(t.apply.bindings, derivedNames), (e) => smtAnd(flow.fields.map((f) => f.name === "status" && t.to !== undefined
                ? `(= ${post.s.status} ${smtInt(stateIndex.get(t.to))})`
                : t.apply.updates[f.name]
                    ? `(= ${post.s[f.name]} ${compileExpr(t.apply.updates[f.name], e)})`
                    : `(= ${post.s[f.name]} ${pre.s[f.name]})`))));
            for (const g of flow.actors) {
                for (let i = 0; i < g.count; i++) {
                    if (t.actorGroup === g.name && actorIndex === i && t.applyActor) {
                        conds.push(wrapLocals(t.applyActor.locals, baseEnv(t.applyActor.bindings, derivedNames), (e) => smtAnd(g.fields.map((f) => t.applyActor.updates[f.name]
                            ? `(= ${post.actors[g.name][i][f.name]} ${compileExpr(t.applyActor.updates[f.name], e)})`
                            : `(= ${post.actors[g.name][i][f.name]} ${pre.actors[g.name][i][f.name]})`))));
                    }
                    else {
                        for (const f of g.fields)
                            conds.push(`(= ${post.actors[g.name][i][f.name]} ${pre.actors[g.name][i][f.name]})`);
                    }
                }
            }
            return smtAnd(conds);
        });
    }
    const snapshotVarList = (snap) => [
        ...flow.fields.map((f) => snap.s[f.name]),
        ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.map((f) => av[f.name]))),
    ];
    const decodeScalar = (kind, raw) => kind === "bool" ? raw === "true" : parseSmtInt(raw ?? "0");
    const decodeValuesToParams = (vals, pNames) => Object.fromEntries(flow.params.map((p) => [p.name, decodeScalar(p.kind, vals.get(pNames[p.name]))]));
    function decodeValuesToSnapshot(vals, snap) {
        const s = Object.fromEntries(flow.fields.map((f) => {
            const raw = vals.get(snap.s[f.name]);
            return [
                f.name,
                f.kind === "state" ? (flow.states[parseSmtInt(raw ?? "0")] ?? `?`) : decodeScalar(f.kind, raw),
            ];
        }));
        if (flow.actors.length === 0)
            return { s };
        const actors = Object.fromEntries(flow.actors.map((g) => [
            g.name,
            snap.actors[g.name].map((av) => Object.fromEntries(g.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(av[f.name]))]))),
        ]));
        return { s, actors };
    }
    const decodeValuesToArgs = (vals, t, aNames) => t.args.length === 0
        ? undefined
        : Object.fromEntries(t.args.map((a) => [a.name, decodeScalar(a.kind, vals.get(aNames[a.name]))]));
    const actionInstances = flow.transitions.flatMap((t) => {
        if (!t.actorGroup)
            return [{ t, label: "" }];
        const g = flow.actors.find((a) => a.name === t.actorGroup);
        if (!g)
            throw new Error(`Transition "${t.name}" references unknown actor "${t.actorGroup}"`);
        return Array.from({ length: g.count }, (_, i) => ({ t, actorIndex: i, label: `${g.name}#${i}` }));
    });
    return {
        stateIndex, paramNames, paramDecls, paramAssertions, snapshotNames, snapshotDecls,
        domainAssertions, argNames, argDecls, initialAssertions, invariantExpr, allInvariantsExpr,
        transitionExpr, snapshotVarList, decodeValuesToParams, decodeValuesToSnapshot, decodeValuesToArgs,
        actionInstances,
    };
}
//# sourceMappingURL=smt.js.map