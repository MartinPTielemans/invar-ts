import * as ts from "typescript";
import { formatNodeLoc, nodeText, parseFnBlockBody, unwrap, } from "./parser.js";
const BIN_OPS = {
    [ts.SyntaxKind.PlusToken]: (l, r) => `(+ ${l} ${r})`,
    [ts.SyntaxKind.MinusToken]: (l, r) => `(- ${l} ${r})`,
    [ts.SyntaxKind.AsteriskToken]: (l, r) => `(* ${l} ${r})`,
    [ts.SyntaxKind.PercentToken]: (l, r) => `(mod ${l} ${r})`,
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
function parseCallbackBody(cb) {
    return parseFnBlockBody(cb.body, undefined, nodeText(cb));
}
export function createSmtEncoder(flow) {
    // Unified symbol table: flow.states occupy indices 0..states.length-1, followed by all enum values.
    const symbolTable = [];
    const symbolIndex = new Map();
    const internSymbol = (s) => {
        const existing = symbolIndex.get(s);
        if (existing !== undefined)
            return existing;
        const idx = symbolTable.length;
        symbolTable.push(s);
        symbolIndex.set(s, idx);
        return idx;
    };
    for (const st of flow.states)
        internSymbol(st);
    const stateIndex = new Map(flow.states.map((st, i) => [st, i]));
    for (const vals of Object.values(flow.enums))
        vals.forEach(internSymbol);
    for (const p of flow.params)
        p.enumValues?.forEach(internSymbol);
    for (const f of flow.fields)
        f.enumValues?.forEach(internSymbol);
    for (const g of flow.actors)
        g.fields.forEach((f) => f.enumValues?.forEach(internSymbol));
    for (const r of flow.records)
        r.fields.forEach((f) => f.enumValues?.forEach(internSymbol));
    for (const t of flow.transitions)
        t.args.forEach((a) => a.enumValues?.forEach(internSymbol));
    const recordCountMap = new Map(flow.records.map((r) => [r.name, r.count]));
    const enumConstraint = (varName, values) => {
        if (!values || values.length === 0)
            return [];
        const ids = values.map((v) => internSymbol(v));
        return [smtOr(ids.map((id) => `(= ${varName} ${smtInt(id)})`))];
    };
    const encodeValue = (kind, v) => {
        if (kind === "bool")
            return smtBool(Boolean(v));
        if (kind === "state" || kind === "enum")
            return smtInt(internSymbol(String(v)));
        return smtInt(Number(v));
    };
    const paramNames = (prefix) => Object.fromEntries(flow.params.map((p) => [p.name, `${prefix}_p_${p.name}`]));
    const paramDecls = (pNames) => flow.params.map((p) => `(declare-const ${pNames[p.name]} ${p.kind === "bool" ? "Bool" : "Int"})`);
    const paramAssumeAssertions = (pNames, assume) => {
        if (!assume)
            return [];
        const out = [];
        for (const [k, rawVal] of Object.entries(assume)) {
            const p = flow.params.find((x) => x.name === k);
            if (!p)
                throw new Error(`Unknown param "${k}" in --assume (available: ${flow.params.map((x) => x.name).join(", ") || "none"})`);
            if (p.kind === "bool") {
                const b = typeof rawVal === "boolean" ? rawVal : rawVal === "true" ? true : rawVal === "false" ? false : undefined;
                if (b === undefined)
                    throw new Error(`Invalid bool value "${rawVal}" for --assume ${k} (expected true or false)`);
                out.push(`(= ${pNames[k]} ${smtBool(b)})`);
            }
            else if (p.kind === "enum") {
                const s = String(rawVal);
                if (p.enumValues && !p.enumValues.includes(s)) {
                    throw new Error(`Invalid enum value "${s}" for --assume ${k} (allowed: ${p.enumValues.join(", ")})`);
                }
                out.push(`(= ${pNames[k]} ${smtInt(internSymbol(s))})`);
            }
            else {
                const n = Number(rawVal);
                if (!Number.isInteger(n))
                    throw new Error(`Invalid integer value "${rawVal}" for --assume ${k}`);
                if (p.min !== undefined && n < p.min) {
                    throw new Error(`Out-of-range value ${n} for --assume ${k} (min is ${p.min})`);
                }
                if (p.max !== undefined && n > p.max) {
                    throw new Error(`Out-of-range value ${n} for --assume ${k} (max is ${p.max})`);
                }
                out.push(`(= ${pNames[k]} ${smtInt(n)})`);
            }
        }
        return out;
    };
    const paramAssertions = (pNames) => {
        const out = flow.params.flatMap((p) => {
            if (p.kind === "enum")
                return enumConstraint(pNames[p.name], p.enumValues);
            if (p.kind !== "int")
                return [];
            return [
                ...(p.min !== undefined ? [`(>= ${pNames[p.name]} ${smtInt(p.min)})`] : []),
                ...(p.max !== undefined ? [`(<= ${pNames[p.name]} ${smtInt(p.max)})`] : []),
            ];
        });
        if (flow.paramConstraint) {
            const dummySnap = { s: {}, actors: {}, records: {} };
            const env = { bindings: { p: flow.paramConstraint.paramName }, snap: dummySnap, pNames };
            out.push(wrapLocals(flow.paramConstraint.fnBody.locals, env, (e) => compileExpr(flow.paramConstraint.fnBody.returnExpr, e)));
        }
        return out;
    };
    function snapshotNames(prefix) {
        const s = Object.fromEntries(flow.fields.map((f) => [f.name, `${prefix}_${f.name}`]));
        const actors = Object.fromEntries(flow.actors.map((g) => [
            g.name,
            Array.from({ length: g.count }, (_, i) => Object.fromEntries(g.fields.map((f) => [f.name, `${prefix}_a_${g.name}_${i}_${f.name}`]))),
        ]));
        const records = Object.fromEntries(flow.records.map((r) => [
            r.name,
            Array.from({ length: r.count }, (_, i) => Object.fromEntries(r.fields.map((f) => [f.name, `${prefix}_r_${r.name}_${i}_${f.name}`]))),
        ]));
        return { s, actors, records };
    }
    function paramTypedDecls(pNames) {
        return flow.params.map((p) => [pNames[p.name], p.kind === "bool" ? "Bool" : "Int"]);
    }
    function snapshotTypedDecls(snap) {
        return [
            ...flow.fields.map((f) => [snap.s[f.name], f.kind === "bool" ? "Bool" : "Int"]),
            ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.map((f) => [av[f.name], f.kind === "bool" ? "Bool" : "Int"]))),
            ...flow.records.flatMap((r) => snap.records[r.name].flatMap((rv) => r.fields.map((f) => [rv[f.name], f.kind === "bool" ? "Bool" : "Int"]))),
        ];
    }
    function argTypedDecls(t, aNames) {
        return t.args.map((a) => [aNames[a.name], a.kind === "bool" ? "Bool" : "Int"]);
    }
    function snapshotDecls(snap) {
        return snapshotTypedDecls(snap).map(([v, sort]) => `(declare-const ${v} ${sort})`);
    }
    const domainAssertions = (snap) => [
        `(>= ${snap.s.status} 0)`,
        `(< ${snap.s.status} ${flow.states.length})`,
        ...flow.fields.flatMap((f) => (f.kind === "enum" ? enumConstraint(snap.s[f.name], f.enumValues) : [])),
        ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.flatMap((f) => (f.kind === "enum" ? enumConstraint(av[f.name], f.enumValues) : [])))),
        ...flow.records.flatMap((r) => snap.records[r.name].flatMap((rv) => r.fields.flatMap((f) => (f.kind === "enum" ? enumConstraint(rv[f.name], f.enumValues) : [])))),
    ];
    const argNames = (t, prefix) => Object.fromEntries(t.args.map((a) => [a.name, `${prefix}_${a.name}`]));
    const argDecls = (t, aNames) => t.args.map((a) => `(declare-const ${aNames[a.name]} ${a.kind === "bool" ? "Bool" : "Int"})`);
    const argAssertions = (t, aNames) => t.args.flatMap((a) => {
        if (a.kind === "enum")
            return enumConstraint(aNames[a.name], a.enumValues);
        if (a.kind === "index") {
            const cnt = recordCountMap.get(a.record);
            if (cnt === undefined)
                throw new Error(`Arg "${a.name}" references unknown record "${a.record}"`);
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
    function resolveCollection(target, env) {
        const t = unwrap(target);
        if (ts.isIdentifier(t) && env.collectionLocals?.[t.text]) {
            return env.collectionLocals[t.text];
        }
        if (ts.isIdentifier(t) && env.bindings.others === t.text) {
            return env.snap.actors[env.actorGroup].filter((_, i) => i !== env.actorIndex);
        }
        if (ts.isPropertyAccessExpression(t) && ts.isIdentifier(unwrap(t.expression))) {
            const root = unwrap(t.expression).text;
            if (root === env.bindings.actors) {
                const list = env.snap.actors[t.name.text];
                if (!list)
                    throw new Error(`Unknown actor group: ${t.name.text}`);
                return list;
            }
            if (root === env.bindings.records) {
                const list = env.snap.records[t.name.text];
                if (!list)
                    throw new Error(`Unknown record table: ${t.name.text}`);
                return list;
            }
        }
        throw new Error(`Expected actors.<group>, records.<table>, or others, got: ${target.getText()}`);
    }
    function wrapLocals(locals, env, bodyFn) {
        if (locals.length === 0)
            return bodyFn(env);
        let cur = env;
        const pairs = [];
        for (let i = 0; i < locals.length; i++) {
            const init = unwrap(locals[i].init);
            if (ts.isElementAccessExpression(init)) {
                let list;
                try {
                    list = resolveCollection(init.expression, cur);
                }
                catch {
                    list = undefined;
                }
                if (list) {
                    const idxExpr = unwrap(init.argumentExpression);
                    if (ts.isNumericLiteral(idxExpr)) {
                        cur = { ...cur, rowLocals: { ...(cur.rowLocals ?? {}), [locals[i].name]: { list, idxSmt: Number(idxExpr.text) } } };
                    }
                    else {
                        const sym = `__loc_idx_${locals[i].name}_${i}`;
                        pairs.push([sym, compileExpr(idxExpr, cur)]);
                        cur = { ...cur, rowLocals: { ...(cur.rowLocals ?? {}), [locals[i].name]: { list, idxSmt: sym } } };
                    }
                    continue;
                }
            }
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
                const vName = nodeText(cb.parameters[0].name);
                const idxName = cb.parameters[1] ? nodeText(cb.parameters[1].name) : undefined;
                const cbBody = parseCallbackBody(cb);
                const terms = resolveCollection(inner.expression.expression, env).map((item, i) => {
                    const itemEnv = {
                        ...env,
                        actorLocals: { ...env.actorLocals, [vName]: item },
                        ...(idxName ? { scalarLocals: { ...env.scalarLocals, [idxName]: smtInt(i) } } : {}),
                    };
                    return `(ite ${wrapLocals(cbBody.locals, itemEnv, (le) => compileExpr(cbBody.returnExpr, le))} 1 0)`;
                });
                return terms.length === 0 ? "0" : terms.length === 1 ? terms[0] : `(+ ${terms.join(" ")})`;
            }
            return smtInt(resolveCollection(inner, env).length);
        }
        if (ts.isCallExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
            const fnName = unwrap(e.expression).text;
            const helper = flow.helpers[fnName];
            if (helper) {
                const depth = env.helperDepth ?? 0;
                if (depth >= 8)
                    throw new Error(`Helper recursion limit exceeded in "${fnName}"`);
                if (e.arguments.length !== helper.params.length) {
                    throw new Error(`Helper "${fnName}" expects ${helper.params.length} args, got ${e.arguments.length}`);
                }
                const pairs = [];
                const callBindings = {};
                const callScalars = {};
                const callCollections = {};
                const callActorLocals = {};
                const callRowLocals = {};
                for (let i = 0; i < helper.params.length; i++) {
                    const pName = helper.params[i];
                    const argExpr = unwrap(e.arguments[i]);
                    let coll;
                    try {
                        coll = resolveCollection(argExpr, env);
                    }
                    catch {
                        coll = undefined;
                    }
                    if (coll) {
                        callCollections[pName] = coll;
                        continue;
                    }
                    if (ts.isElementAccessExpression(argExpr)) {
                        let list;
                        try {
                            list = resolveCollection(argExpr.expression, env);
                        }
                        catch {
                            list = undefined;
                        }
                        if (list) {
                            const idxExpr = unwrap(argExpr.argumentExpression);
                            if (ts.isNumericLiteral(idxExpr)) {
                                callRowLocals[pName] = { list, idxSmt: Number(idxExpr.text) };
                            }
                            else {
                                const sym = `__hp_idx_${fnName}_${depth}_${i}`;
                                pairs.push([sym, compileExpr(idxExpr, env)]);
                                callRowLocals[pName] = { list, idxSmt: sym };
                            }
                            continue;
                        }
                    }
                    if (ts.isIdentifier(argExpr)) {
                        if (argExpr.text === env.bindings.records) {
                            callBindings.records = pName;
                            continue;
                        }
                        if (argExpr.text === env.bindings.actors) {
                            callBindings.actors = pName;
                            continue;
                        }
                        if (argExpr.text === env.bindings.s) {
                            callActorLocals[pName] = env.snap.s;
                            continue;
                        }
                        if (argExpr.text === env.bindings.p) {
                            callActorLocals[pName] = env.pNames;
                            continue;
                        }
                        if (argExpr.text === env.bindings.d && env.derivedNames) {
                            callActorLocals[pName] = env.derivedNames;
                            continue;
                        }
                        if (argExpr.text === env.bindings.args && env.argNames) {
                            callActorLocals[pName] = env.argNames;
                            continue;
                        }
                        if (argExpr.text === env.bindings.record && env.currentRecord) {
                            callActorLocals[pName] = env.currentRecord;
                            continue;
                        }
                        if (argExpr.text === env.bindings.actor && env.actorGroup !== undefined && env.actorIndex !== undefined) {
                            callActorLocals[pName] = env.snap.actors[env.actorGroup][env.actorIndex];
                            continue;
                        }
                        if (env.actorLocals?.[argExpr.text]) {
                            callActorLocals[pName] = env.actorLocals[argExpr.text];
                            continue;
                        }
                        if (env.rowLocals?.[argExpr.text]) {
                            callRowLocals[pName] = env.rowLocals[argExpr.text];
                            continue;
                        }
                    }
                    const sym = `__hp_${fnName}_${depth}_${i}`;
                    pairs.push([sym, compileExpr(argExpr, env)]);
                    callScalars[pName] = sym;
                }
                const helperEnv = {
                    bindings: callBindings,
                    snap: env.snap,
                    pNames: env.pNames,
                    actorLocals: callActorLocals,
                    rowLocals: callRowLocals,
                    collectionLocals: callCollections,
                    scalarLocals: callScalars,
                    helperDepth: depth + 1,
                    helperName: fnName,
                };
                const bodySmt = wrapLocals(helper.fnBody.locals, helperEnv, (he) => compileExpr(helper.fnBody.returnExpr, he));
                return pairs.reduceRight((acc, [sym, v]) => `(let ((${sym} ${v})) ${acc})`, bodySmt);
            }
        }
        if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
            const m = e.expression.name.text;
            if (m === "some" || m === "every") {
                const cb = unwrap(e.arguments[0]);
                const vName = nodeText(cb.parameters[0].name);
                const idxName = cb.parameters[1] ? nodeText(cb.parameters[1].name) : undefined;
                const cbBody = parseCallbackBody(cb);
                const clauses = resolveCollection(e.expression.expression, env).map((item, i) => {
                    const itemEnv = {
                        ...env,
                        actorLocals: { ...env.actorLocals, [vName]: item },
                        ...(idxName ? { scalarLocals: { ...env.scalarLocals, [idxName]: smtInt(i) } } : {}),
                    };
                    return wrapLocals(cbBody.locals, itemEnv, (le) => compileExpr(cbBody.returnExpr, le));
                });
                return m === "some" ? smtOr(clauses) : smtAnd(clauses);
            }
            if (m === "reduce") {
                const cb = unwrap(e.arguments[0]);
                const accName = nodeText(cb.parameters[0].name);
                const itemName = nodeText(cb.parameters[1].name);
                const idxName = cb.parameters[2] ? nodeText(cb.parameters[2].name) : undefined;
                const cbBody = parseCallbackBody(cb);
                const items = resolveCollection(e.expression.expression, env);
                let exprAcc = e.arguments[1] ? compileExpr(e.arguments[1], env) : "0";
                for (let i = 0; i < items.length; i++) {
                    const sym = `__red_${accName}_${i}`;
                    const itemEnv = {
                        ...env,
                        scalarLocals: {
                            ...env.scalarLocals,
                            [accName]: sym,
                            ...(idxName ? { [idxName]: smtInt(i) } : {}),
                        },
                        actorLocals: { ...env.actorLocals, [itemName]: items[i] },
                    };
                    const step = wrapLocals(cbBody.locals, itemEnv, (le) => compileExpr(cbBody.returnExpr, le));
                    exprAcc = `(let ((${sym} ${exprAcc})) ${step})`;
                }
                return exprAcc;
            }
            if (ts.isIdentifier(e.expression.expression) && e.expression.expression.text === "Math") {
                if (m === "max" || m === "min") {
                    const op = m === "max" ? ">=" : "<=";
                    return `(let ((__ma ${compileExpr(e.arguments[0], env)}) (__mb ${compileExpr(e.arguments[1], env)})) (ite (${op} __ma __mb) __ma __mb))`;
                }
                if (m === "abs" && e.arguments.length === 1) {
                    return `(let ((__ax ${compileExpr(e.arguments[0], env)})) (ite (>= __ax 0) __ax (- 0 __ax)))`;
                }
                if (m === "floor" && e.arguments.length === 1) {
                    const inner = unwrap(e.arguments[0]);
                    if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.SlashToken) {
                        const numSmt = compileExpr(inner.left, env);
                        const denUnwrapped = unwrap(inner.right);
                        if (ts.isNumericLiteral(denUnwrapped) && Number(denUnwrapped.text) > 0) {
                            return `(div ${numSmt} ${smtInt(Number(denUnwrapped.text))})`;
                        }
                        const denSmt = compileExpr(inner.right, env);
                        // SMT-LIB Euclidean (div a b) equals JS Math.floor(a / b) whenever b > 0;
                        // when b < 0, (div (- 0 a) (- 0 b)) matches JS Math.floor(a / b) for all a.
                        return `(let ((__da ${numSmt}) (__db ${denSmt})) (ite (> __db 0) (div __da __db) (div (- 0 __da) (- 0 __db))))`;
                    }
                    return compileExpr(inner, env);
                }
            }
        }
        if (ts.isPropertyAccessExpression(e) && ts.isElementAccessExpression(unwrap(e.expression))) {
            const elem = unwrap(e.expression);
            const list = resolveCollection(elem.expression, env);
            const field = e.name.text;
            const idxExpr = unwrap(elem.argumentExpression);
            if (ts.isNumericLiteral(idxExpr)) {
                const item = list[Number(idxExpr.text)];
                if (item?.[field])
                    return item[field];
                throw new Error(`Out-of-bounds or missing field: ${e.getText()}`);
            }
            if (list.length === 0 || !list[0][field])
                throw new Error(`Missing field "${field}" in ${e.getText()}`);
            if (list.length === 1)
                return list[0][field];
            const idxSmt = compileExpr(idxExpr, env);
            let acc = list[list.length - 1][field];
            for (let i = list.length - 2; i >= 0; i--) {
                acc = `(ite (= __idx ${smtInt(i)}) ${list[i][field]} ${acc})`;
            }
            return `(let ((__idx ${idxSmt})) ${acc})`;
        }
        if (ts.isIdentifier(e)) {
            if (env.scalarLocals && e.text in env.scalarLocals)
                return env.scalarLocals[e.text];
            if (env.bindings.index === e.text && env.currentRecordIndex !== undefined)
                return smtInt(env.currentRecordIndex);
            if (env.bindings.actorIndex === e.text && env.actorIndex !== undefined)
                return smtInt(env.actorIndex);
            if (e.text in flow.consts) {
                const cv = flow.consts[e.text];
                if (typeof cv === "boolean")
                    return smtBool(cv);
                if (typeof cv === "string")
                    return smtInt(internSymbol(cv));
                return smtInt(cv);
            }
            const loc = formatNodeLoc(e, flow.sourceFile, flow.filePath);
            const stateHint = e.text === "state" ? ' (did you mean "s.status"?)' : "";
            throw new Error(env.helperName
                ? `${loc}Unknown identifier: "${e.text}" in helper "${env.helperName}"${stateHint}`
                : `${loc}Unknown identifier: "${e.text}"${stateHint}`);
        }
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
            const name = unwrap(e.expression).text;
            const prop = e.name.text;
            const rowAlias = env.rowLocals?.[name];
            if (rowAlias) {
                const { list, idxSmt } = rowAlias;
                if (typeof idxSmt === "number") {
                    const item = list[idxSmt];
                    if (item?.[prop])
                        return item[prop];
                    throw new Error(`Out-of-bounds or missing field: ${e.getText()}`);
                }
                if (list.length === 0 || !list[0][prop])
                    throw new Error(`Missing field "${prop}" in ${e.getText()}`);
                if (list.length === 1)
                    return list[0][prop];
                let acc = list[list.length - 1][prop];
                for (let i = list.length - 2; i >= 0; i--) {
                    acc = `(ite (= ${idxSmt} ${smtInt(i)}) ${list[i][prop]} ${acc})`;
                }
                return acc;
            }
            const map = env.actorLocals?.[name] ??
                (name === env.bindings.record ? env.currentRecord : undefined) ??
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
            return smtInt(internSymbol(e.text));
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
    // Track which fields are ever written by any transition so unwritten fields get automatic
    // immutability invariants in inductive proofs (prevents spurious NOT INDUCTIVE pre-states).
    const writtenStateFields = new Set();
    const writtenActorFields = new Map();
    const writtenRecordFields = new Map();
    for (const t of flow.transitions) {
        if (t.to !== undefined)
            writtenStateFields.add("status");
        for (const k of Object.keys(t.apply.updates))
            writtenStateFields.add(k);
        if (t.actorGroup && t.applyActor) {
            let set = writtenActorFields.get(t.actorGroup);
            if (!set) {
                set = new Set();
                writtenActorFields.set(t.actorGroup, set);
            }
            for (const k of Object.keys(t.applyActor.updates))
                set.add(k);
        }
        for (const [rName, rSpec] of Object.entries(t.applyRecords ?? {})) {
            let set = writtenRecordFields.get(rName);
            if (!set) {
                set = new Set();
                writtenRecordFields.set(rName, set);
            }
            for (const k of Object.keys(rSpec.update.updates))
                set.add(k);
        }
    }
    function initialFieldRhs(f, snap, pNames) {
        return f.initialExpr
            ? compileExpr(f.initialExpr, { bindings: { p: flow.initialParamName ?? "p" }, snap, pNames })
            : encodeValue(f.kind, f.initialLiteral);
    }
    function initialActorFieldRhs(g, f, idx, snap, pNames) {
        if (!f.initialExpr)
            return encodeValue(f.kind, f.initialLiteral);
        const baseRowEnv = {
            bindings: g.initialParamName ? { p: g.initialParamName } : {},
            snap,
            pNames,
            ...(g.indexParamName ? { scalarLocals: { [g.indexParamName]: smtInt(idx) } } : {}),
        };
        return wrapLocals(g.initialLocals, baseRowEnv, (e) => compileExpr(f.initialExpr, e));
    }
    function initialRecordFieldRhs(r, f, idx, snap, pNames) {
        if (!f.initialExpr)
            return encodeValue(f.kind, f.initialLiteral);
        const baseRowEnv = {
            bindings: r.initialParamName ? { p: r.initialParamName } : {},
            snap,
            pNames,
            ...(r.indexParamName ? { scalarLocals: { [r.indexParamName]: smtInt(idx) } } : {}),
        };
        return wrapLocals(r.initialLocals, baseRowEnv, (e) => compileExpr(f.initialExpr, e));
    }
    function initialAssertions(snap, pNames) {
        return [
            ...flow.fields.map((f) => `(= ${snap.s[f.name]} ${initialFieldRhs(f, snap, pNames)})`),
            ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av, idx) => g.fields.map((f) => `(= ${av[f.name]} ${initialActorFieldRhs(g, f, idx, snap, pNames)})`))),
            ...flow.records.flatMap((r) => snap.records[r.name].flatMap((rv, idx) => r.fields.map((f) => `(= ${rv[f.name]} ${initialRecordFieldRhs(r, f, idx, snap, pNames)})`))),
        ];
    }
    const TOP_IV = [-Infinity, Infinity];
    const isTop = (iv) => iv[0] === -Infinity && iv[1] === Infinity;
    const joinInterval = (a, b) => [Math.min(a[0], b[0]), Math.max(a[1], b[1])];
    const addInterval = (a, b) => {
        const lo = Number.isFinite(a[0]) && Number.isFinite(b[0]) ? a[0] + b[0] : -Infinity;
        const hi = Number.isFinite(a[1]) && Number.isFinite(b[1]) ? a[1] + b[1] : Infinity;
        return [Number.isSafeInteger(lo) ? lo : -Infinity, Number.isSafeInteger(hi) ? hi : Infinity];
    };
    const stateFieldBounds = new Map();
    const actorFieldBounds = new Map();
    const recordFieldBounds = new Map();
    function exprInterval(expr, ctx) {
        const e = unwrap(expr);
        if (ts.isNumericLiteral(e)) {
            const n = Number(e.text);
            return [n, n];
        }
        if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand)) {
            const n = -Number(e.operand.text);
            return [n, n];
        }
        if (ts.isIdentifier(e)) {
            const locIdx = ctx.locals ? ctx.locals.findIndex((l) => l.name === e.text) : -1;
            if (locIdx >= 0) {
                return exprInterval(ctx.locals[locIdx].init, { ...ctx, locals: ctx.locals.slice(0, locIdx) });
            }
            if (ctx.bindings.index === e.text && ctx.indexRange)
                return ctx.indexRange;
            if (ctx.bindings.actorIndex === e.text && ctx.actorIndexRange)
                return ctx.actorIndexRange;
            if (e.text in flow.consts && typeof flow.consts[e.text] === "number") {
                const n = flow.consts[e.text];
                return [n, n];
            }
            return TOP_IV;
        }
        if (ts.isConditionalExpression(e)) {
            return joinInterval(exprInterval(e.whenTrue, ctx), exprInterval(e.whenFalse, ctx));
        }
        if (ts.isBinaryExpression(e)) {
            if (e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
                return addInterval(exprInterval(e.left, ctx), exprInterval(e.right, ctx));
            }
            if (e.operatorToken.kind === ts.SyntaxKind.PercentToken) {
                const modIv = exprInterval(e.right, ctx);
                if (modIv[0] === modIv[1] && modIv[0] > 0) {
                    const leftIv = exprInterval(e.left, ctx);
                    return leftIv[0] >= 0 ? [0, modIv[0] - 1] : [-(modIv[0] - 1), modIv[0] - 1];
                }
            }
            return TOP_IV;
        }
        if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && ts.isIdentifier(e.expression.expression) && e.expression.expression.text === "Math") {
            const m = e.expression.name.text;
            if ((m === "max" || m === "min") && e.arguments.length >= 2) {
                let acc = exprInterval(e.arguments[0], ctx);
                for (let ai = 1; ai < e.arguments.length; ai++) {
                    const b = exprInterval(e.arguments[ai], ctx);
                    acc = m === "max"
                        ? [Math.max(acc[0], b[0]), Math.max(acc[1], b[1])]
                        : [Math.min(acc[0], b[0]), Math.min(acc[1], b[1])];
                }
                return acc;
            }
            if (m === "abs" && e.arguments.length === 1) {
                const iv = exprInterval(e.arguments[0], ctx);
                const lo = iv[0] >= 0 ? iv[0] : iv[1] <= 0 ? -iv[1] : 0;
                const hi = Math.max(Math.abs(iv[0]), Math.abs(iv[1]));
                return [lo, hi];
            }
            if (m === "floor" && e.arguments.length === 1) {
                const inner = unwrap(e.arguments[0]);
                if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.SlashToken) {
                    const nIv = exprInterval(inner.left, ctx);
                    const dIv = exprInterval(inner.right, ctx);
                    if (dIv[0] >= 1) {
                        const lo = nIv[0] >= 0
                            ? (Number.isFinite(dIv[1]) ? Math.floor(nIv[0] / dIv[1]) : 0)
                            : (Number.isFinite(nIv[0]) ? Math.floor(nIv[0] / dIv[0]) : -Infinity);
                        const hi = nIv[1] >= 0
                            ? (Number.isFinite(nIv[1]) ? Math.floor(nIv[1] / dIv[0]) : Infinity)
                            : (Number.isFinite(dIv[1]) ? Math.floor(nIv[1] / dIv[1]) : 0);
                        return [lo, hi];
                    }
                    return TOP_IV;
                }
                return exprInterval(inner, ctx);
            }
        }
        if (ts.isPropertyAccessExpression(e)) {
            const prop = e.name.text;
            const base = unwrap(e.expression);
            if (ts.isElementAccessExpression(base)) {
                const coll = unwrap(base.expression);
                if (ts.isPropertyAccessExpression(coll) && ts.isIdentifier(unwrap(coll.expression))) {
                    const root = unwrap(coll.expression).text;
                    const tbl = coll.name.text;
                    if (root === ctx.bindings.records)
                        return recordFieldBounds.get(tbl)?.get(prop) ?? TOP_IV;
                    if (root === ctx.bindings.actors)
                        return actorFieldBounds.get(tbl)?.get(prop) ?? TOP_IV;
                }
                return TOP_IV;
            }
            if (ts.isIdentifier(base)) {
                const root = base.text;
                if (root === ctx.bindings.args) {
                    const a = ctx.args.find((x) => x.name === prop);
                    if (!a)
                        return TOP_IV;
                    if (a.kind === "index") {
                        const cnt = recordCountMap.get(a.record);
                        return cnt !== undefined && cnt > 0 ? [0, cnt - 1] : TOP_IV;
                    }
                    if (a.kind === "int")
                        return [a.min ?? -Infinity, a.max ?? Infinity];
                    return TOP_IV;
                }
                if (root === ctx.bindings.p) {
                    const p = flow.params.find((x) => x.name === prop);
                    if (p && p.kind === "int")
                        return [p.min ?? -Infinity, p.max ?? Infinity];
                    return TOP_IV;
                }
                if (root === ctx.bindings.s)
                    return stateFieldBounds.get(prop) ?? TOP_IV;
                if (root === ctx.bindings.actor && ctx.actorGroup)
                    return actorFieldBounds.get(ctx.actorGroup)?.get(prop) ?? TOP_IV;
                if (root === ctx.bindings.record && ctx.currentRecordName)
                    return recordFieldBounds.get(ctx.currentRecordName)?.get(prop) ?? TOP_IV;
            }
        }
        return TOP_IV;
    }
    // Initialize bounds from initial values
    for (const f of flow.fields) {
        if (f.kind !== "int")
            continue;
        const initIv = typeof f.initialLiteral === "number"
            ? [f.initialLiteral, f.initialLiteral]
            : f.initialExpr
                ? exprInterval(f.initialExpr, { bindings: { p: flow.initialParamName ?? "p" }, args: [] })
                : TOP_IV;
        stateFieldBounds.set(f.name, initIv);
    }
    for (const g of flow.actors) {
        const m = new Map();
        for (const f of g.fields) {
            if (f.kind !== "int")
                continue;
            const initIv = typeof f.initialLiteral === "number"
                ? [f.initialLiteral, f.initialLiteral]
                : f.initialExpr
                    ? exprInterval(f.initialExpr, {
                        bindings: {
                            ...(g.indexParamName ? { index: g.indexParamName } : {}),
                            ...(g.initialParamName ? { p: g.initialParamName } : {}),
                        },
                        args: [],
                        locals: g.initialLocals,
                        indexRange: [0, g.count - 1],
                    })
                    : TOP_IV;
            m.set(f.name, initIv);
        }
        actorFieldBounds.set(g.name, m);
    }
    for (const r of flow.records) {
        const m = new Map();
        for (const f of r.fields) {
            if (f.kind !== "int")
                continue;
            const initIv = typeof f.initialLiteral === "number"
                ? [f.initialLiteral, f.initialLiteral]
                : f.initialExpr
                    ? exprInterval(f.initialExpr, {
                        bindings: {
                            ...(r.indexParamName ? { index: r.indexParamName } : {}),
                            ...(r.initialParamName ? { p: r.initialParamName } : {}),
                        },
                        args: [],
                        locals: r.initialLocals,
                        indexRange: [0, r.count - 1],
                    })
                    : TOP_IV;
            m.set(f.name, initIv);
        }
        recordFieldBounds.set(r.name, m);
    }
    // Widening fixed-point over transition writes: guaranteed to converge to a 1-inductive post-fixpoint.
    const widen = (prev, next, pass) => {
        const j = joinInterval(prev, next);
        if (pass >= 2) {
            return [j[0] < prev[0] ? -Infinity : j[0], j[1] > prev[1] ? Infinity : j[1]];
        }
        return j;
    };
    const totalIntFields = stateFieldBounds.size +
        Array.from(actorFieldBounds.values()).reduce((acc, m) => acc + m.size, 0) +
        Array.from(recordFieldBounds.values()).reduce((acc, m) => acc + m.size, 0);
    const maxPasses = totalIntFields * 2 + 6;
    let intervalConverged = false;
    for (let pass = 0; pass < maxPasses; pass++) {
        let changed = false;
        const updateMap = (map, name, rhsIv) => {
            const prev = map.get(name) ?? TOP_IV;
            const next = widen(prev, rhsIv, pass);
            if (next[0] !== prev[0] || next[1] !== prev[1]) {
                map.set(name, next);
                changed = true;
            }
        };
        for (const t of flow.transitions) {
            const actorRange = t.actorGroup
                ? [0, (flow.actors.find((a) => a.name === t.actorGroup)?.count ?? 1) - 1]
                : undefined;
            for (const [fName, expr] of Object.entries(t.apply.updates)) {
                if (!stateFieldBounds.has(fName))
                    continue;
                updateMap(stateFieldBounds, fName, exprInterval(expr, { bindings: t.apply.bindings, args: t.args, locals: t.apply.locals, actorGroup: t.actorGroup, actorIndexRange: actorRange }));
            }
            if (t.actorGroup && t.applyActor) {
                const m = actorFieldBounds.get(t.actorGroup);
                if (m) {
                    for (const [fName, expr] of Object.entries(t.applyActor.updates)) {
                        if (!m.has(fName))
                            continue;
                        updateMap(m, fName, exprInterval(expr, { bindings: t.applyActor.bindings, args: t.args, locals: t.applyActor.locals, actorGroup: t.actorGroup, actorIndexRange: actorRange }));
                    }
                }
            }
            for (const [rName, rSpec] of Object.entries(t.applyRecords ?? {})) {
                const m = recordFieldBounds.get(rName);
                const rCnt = recordCountMap.get(rName) ?? 1;
                if (m) {
                    for (const [fName, expr] of Object.entries(rSpec.update.updates)) {
                        if (!m.has(fName))
                            continue;
                        updateMap(m, fName, exprInterval(expr, {
                            bindings: rSpec.update.bindings,
                            args: t.args,
                            locals: rSpec.update.locals,
                            actorGroup: t.actorGroup,
                            currentRecordName: rName,
                            indexRange: [0, rCnt - 1],
                            actorIndexRange: actorRange,
                        }));
                    }
                }
            }
        }
        if (!changed) {
            intervalConverged = true;
            break;
        }
    }
    if (!intervalConverged) {
        stateFieldBounds.clear();
        actorFieldBounds.clear();
        recordFieldBounds.clear();
    }
    function inferredBoundAssertions(snap) {
        const out = [];
        const emit = (v, iv) => {
            if (isTop(iv))
                return;
            if (Number.isFinite(iv[0]))
                out.push(`(>= ${v} ${smtInt(iv[0])})`);
            if (Number.isFinite(iv[1]))
                out.push(`(<= ${v} ${smtInt(iv[1])})`);
        };
        for (const [fName, iv] of stateFieldBounds) {
            if (writtenStateFields.has(fName))
                emit(snap.s[fName], iv);
        }
        for (const g of flow.actors) {
            const m = actorFieldBounds.get(g.name);
            const w = writtenActorFields.get(g.name);
            if (!m || !w)
                continue;
            for (const av of snap.actors[g.name]) {
                for (const [fName, iv] of m)
                    if (w.has(fName))
                        emit(av[fName], iv);
            }
        }
        for (const r of flow.records) {
            const m = recordFieldBounds.get(r.name);
            const w = writtenRecordFields.get(r.name);
            if (!m || !w)
                continue;
            for (const rv of snap.records[r.name]) {
                for (const [fName, iv] of m)
                    if (w.has(fName))
                        emit(rv[fName], iv);
            }
        }
        return out;
    }
    function immutableAssertions(snap, pNames) {
        return [
            ...flow.fields
                .filter((f) => !writtenStateFields.has(f.name))
                .map((f) => `(= ${snap.s[f.name]} ${initialFieldRhs(f, snap, pNames)})`),
            ...flow.actors.flatMap((g) => {
                const w = writtenActorFields.get(g.name);
                return snap.actors[g.name].flatMap((av, idx) => g.fields
                    .filter((f) => !w?.has(f.name))
                    .map((f) => `(= ${av[f.name]} ${initialActorFieldRhs(g, f, idx, snap, pNames)})`));
            }),
            ...flow.records.flatMap((r) => {
                const w = writtenRecordFields.get(r.name);
                return snap.records[r.name].flatMap((rv, idx) => r.fields
                    .filter((f) => !w?.has(f.name))
                    .map((f) => `(= ${rv[f.name]} ${initialRecordFieldRhs(r, f, idx, snap, pNames)})`));
            }),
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
            const conds = [
                ...argAssertions(t, aNames),
                smtOr(t.from.map((st) => `(= ${pre.s.status} ${smtInt(stateIndex.get(st))})`)),
            ];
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
            for (const r of flow.records) {
                const recSpec = t.applyRecords?.[r.name];
                if (recSpec) {
                    const buildRowUpdate = (i) => wrapLocals(recSpec.update.locals, { ...baseEnv(recSpec.update.bindings, derivedNames), currentRecord: pre.records[r.name][i], currentRecordIndex: i }, (e) => smtAnd(r.fields.map((f) => recSpec.update.updates[f.name]
                        ? `(= ${post.records[r.name][i][f.name]} ${compileExpr(recSpec.update.updates[f.name], e)})`
                        : `(= ${post.records[r.name][i][f.name]} ${pre.records[r.name][i][f.name]})`)));
                    const buildRowSame = (i) => smtAnd(r.fields.map((f) => `(= ${post.records[r.name][i][f.name]} ${pre.records[r.name][i][f.name]})`));
                    if (recSpec.mode === "all") {
                        for (let i = 0; i < r.count; i++)
                            conds.push(buildRowUpdate(i));
                    }
                    else if (recSpec.mode === "where") {
                        for (let i = 0; i < r.count; i++) {
                            const pred = wrapLocals(recSpec.where.fnBody.locals, { ...baseEnv(recSpec.where.bindings, derivedNames), currentRecord: pre.records[r.name][i], currentRecordIndex: i }, (e) => compileExpr(recSpec.where.fnBody.returnExpr, e));
                            conds.push(`(ite ${pred} ${buildRowUpdate(i)} ${buildRowSame(i)})`);
                        }
                    }
                    else {
                        const idxSym = `__ridx_${r.name}`;
                        const idxExpr = wrapLocals(recSpec.at.fnBody.locals, baseEnv(recSpec.at.bindings, derivedNames), (e) => compileExpr(recSpec.at.fnBody.returnExpr, e));
                        const rowClauses = [`(>= ${idxSym} 0)`, `(< ${idxSym} ${smtInt(r.count)})`];
                        for (let i = 0; i < r.count; i++) {
                            rowClauses.push(`(ite (= ${idxSym} ${smtInt(i)}) ${buildRowUpdate(i)} ${buildRowSame(i)})`);
                        }
                        conds.push(`(let ((${idxSym} ${idxExpr})) ${smtAnd(rowClauses)})`);
                    }
                }
                else {
                    for (let i = 0; i < r.count; i++) {
                        for (const f of r.fields)
                            conds.push(`(= ${post.records[r.name][i][f.name]} ${pre.records[r.name][i][f.name]})`);
                    }
                }
            }
            return smtAnd(conds);
        });
    }
    const snapshotVarList = (snap) => [
        ...flow.fields.map((f) => snap.s[f.name]),
        ...flow.actors.flatMap((g) => snap.actors[g.name].flatMap((av) => g.fields.map((f) => av[f.name]))),
        ...flow.records.flatMap((r) => snap.records[r.name].flatMap((rv) => r.fields.map((f) => rv[f.name]))),
    ];
    const decodeScalar = (kind, raw) => {
        if (kind === "bool")
            return raw === "true";
        if (kind === "state" || kind === "enum")
            return symbolTable[parseSmtInt(raw ?? "0")] ?? "?";
        return parseSmtInt(raw ?? "0");
    };
    const decodeValuesToParams = (vals, pNames) => Object.fromEntries(flow.params.map((p) => [p.name, decodeScalar(p.kind, vals.get(pNames[p.name]))]));
    function decodeValuesToSnapshot(vals, snap) {
        const s = Object.fromEntries(flow.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(snap.s[f.name]))]));
        const out = { s };
        if (flow.actors.length > 0) {
            out.actors = Object.fromEntries(flow.actors.map((g) => [
                g.name,
                snap.actors[g.name].map((av) => Object.fromEntries(g.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(av[f.name]))]))),
            ]));
        }
        if (flow.records.length > 0) {
            out.records = Object.fromEntries(flow.records.map((r) => [
                r.name,
                snap.records[r.name].map((rv) => Object.fromEntries(r.fields.map((f) => [f.name, decodeScalar(f.kind, vals.get(rv[f.name]))]))),
            ]));
        }
        return out;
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
        stateIndex, symbolIndex, symbolTable, encodeValue, paramNames, paramDecls, paramTypedDecls, paramAssertions, paramAssumeAssertions,
        snapshotNames, snapshotDecls, snapshotTypedDecls, domainAssertions, argNames, argDecls, argTypedDecls, argAssertions,
        initialAssertions, immutableAssertions, inferredBoundAssertions, invariantExpr, allInvariantsExpr, transitionExpr, snapshotVarList,
        decodeValuesToParams, decodeValuesToSnapshot, decodeValuesToArgs, actionInstances,
    };
}
//# sourceMappingURL=smt.js.map