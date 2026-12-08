import * as ts from "typescript";
import { nodeText, parseFnBlockBody, unwrap, } from "./parser.js";
const JS_BIN = {
    [ts.SyntaxKind.PlusToken]: (l, r) => Number(l) + Number(r),
    [ts.SyntaxKind.MinusToken]: (l, r) => Number(l) - Number(r),
    [ts.SyntaxKind.AsteriskToken]: (l, r) => Number(l) * Number(r),
    [ts.SyntaxKind.SlashToken]: (l, r) => Number(l) / Number(r),
    [ts.SyntaxKind.PercentToken]: (l, r) => Number(l) % Number(r),
    [ts.SyntaxKind.LessThanToken]: (l, r) => Number(l) < Number(r),
    [ts.SyntaxKind.LessThanEqualsToken]: (l, r) => Number(l) <= Number(r),
    [ts.SyntaxKind.GreaterThanToken]: (l, r) => Number(l) > Number(r),
    [ts.SyntaxKind.GreaterThanEqualsToken]: (l, r) => Number(l) >= Number(r),
    [ts.SyntaxKind.EqualsEqualsEqualsToken]: (l, r) => l === r,
    [ts.SyntaxKind.EqualsEqualsToken]: (l, r) => l === r,
    [ts.SyntaxKind.ExclamationEqualsEqualsToken]: (l, r) => l !== r,
    [ts.SyntaxKind.ExclamationEqualsToken]: (l, r) => l !== r,
};
function parseCallbackBody(cb) {
    return parseFnBlockBody(cb.body, undefined, nodeText(cb));
}
function resolveCollection(target, env) {
    const t = unwrap(target);
    if (ts.isIdentifier(t)) {
        if (env.collectionLocals?.[t.text])
            return env.collectionLocals[t.text];
        if (env.bindings.others === t.text)
            return env.actors[env.actorGroup].filter((_, i) => i !== env.actorIndex);
    }
    if (ts.isPropertyAccessExpression(t) && ts.isIdentifier(unwrap(t.expression))) {
        const root = unwrap(t.expression).text;
        if (root === env.bindings.actors)
            return env.actors[t.name.text];
        if (root === env.bindings.records)
            return env.records[t.name.text];
    }
    throw new Error(`Unsupported collection: ${nodeText(target)}`);
}
function evalExpr(expr, env) {
    const e = unwrap(expr);
    if (ts.isPropertyAccessExpression(e) && e.name.text === "length") {
        const inner = unwrap(e.expression);
        if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression) && inner.expression.name.text === "filter") {
            const cb = unwrap(inner.arguments[0]);
            const v = nodeText(cb.parameters[0].name);
            const idxName = cb.parameters[1] ? nodeText(cb.parameters[1].name) : undefined;
            const cbBody = parseCallbackBody(cb);
            return resolveCollection(inner.expression.expression, env).filter((item, i) => {
                const itemEnv = withLocals(cbBody.locals, {
                    ...env,
                    actorLocals: { ...env.actorLocals, [v]: item },
                    ...(idxName ? { scalarLocals: { ...env.scalarLocals, [idxName]: i } } : {}),
                });
                return Boolean(evalExpr(cbBody.returnExpr, itemEnv));
            }).length;
        }
        return resolveCollection(inner, env).length;
    }
    if (ts.isCallExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
        const fnName = unwrap(e.expression).text;
        const helper = env.helpers?.[fnName];
        if (helper) {
            const callBindings = {};
            const callScalars = {};
            const callActorLocals = {};
            const callCollections = {};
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
                        const idx = Number(evalExpr(argExpr.argumentExpression, env));
                        if (list[idx]) {
                            callActorLocals[pName] = list[idx];
                            continue;
                        }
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
                        callActorLocals[pName] = env.s;
                        continue;
                    }
                    if (argExpr.text === env.bindings.p) {
                        callActorLocals[pName] = env.p;
                        continue;
                    }
                    if (argExpr.text === env.bindings.d) {
                        callActorLocals[pName] = env.d;
                        continue;
                    }
                    if (argExpr.text === env.bindings.args && env.args) {
                        callActorLocals[pName] = env.args;
                        continue;
                    }
                    if (argExpr.text === env.bindings.record && env.currentRecord) {
                        callActorLocals[pName] = env.currentRecord;
                        continue;
                    }
                    if (argExpr.text === env.bindings.actor && env.actorGroup !== undefined && env.actorIndex !== undefined) {
                        callActorLocals[pName] = env.actors[env.actorGroup][env.actorIndex];
                        continue;
                    }
                    if (env.actorLocals?.[argExpr.text]) {
                        callActorLocals[pName] = env.actorLocals[argExpr.text];
                        continue;
                    }
                }
                callScalars[pName] = evalExpr(argExpr, env);
            }
            const hEnv = withLocals(helper.fnBody.locals, {
                bindings: callBindings,
                s: env.s,
                p: env.p,
                d: env.d,
                actors: env.actors,
                records: env.records,
                consts: env.consts,
                helpers: env.helpers,
                actorLocals: callActorLocals,
                collectionLocals: callCollections,
                scalarLocals: callScalars,
            });
            return evalExpr(helper.fnBody.returnExpr, hEnv);
        }
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
        const m = e.expression.name.text;
        if (m === "some" || m === "every") {
            const cb = unwrap(e.arguments[0]);
            const v = nodeText(cb.parameters[0].name);
            const idxName = cb.parameters[1] ? nodeText(cb.parameters[1].name) : undefined;
            const cbBody = parseCallbackBody(cb);
            const list = resolveCollection(e.expression.expression, env);
            const check = (item, i) => {
                const itemEnv = withLocals(cbBody.locals, {
                    ...env,
                    actorLocals: { ...env.actorLocals, [v]: item },
                    ...(idxName ? { scalarLocals: { ...env.scalarLocals, [idxName]: i } } : {}),
                });
                return Boolean(evalExpr(cbBody.returnExpr, itemEnv));
            };
            return m === "some" ? list.some(check) : list.every(check);
        }
        if (m === "reduce") {
            const cb = unwrap(e.arguments[0]);
            const accName = nodeText(cb.parameters[0].name);
            const itemName = nodeText(cb.parameters[1].name);
            const cbBody = parseCallbackBody(cb);
            const items = resolveCollection(e.expression.expression, env);
            let acc = e.arguments[1] ? evalExpr(e.arguments[1], env) : 0;
            for (const item of items) {
                const itemEnv = withLocals(cbBody.locals, {
                    ...env,
                    scalarLocals: { ...env.scalarLocals, [accName]: acc },
                    actorLocals: { ...env.actorLocals, [itemName]: item },
                });
                acc = evalExpr(cbBody.returnExpr, itemEnv);
            }
            return acc;
        }
        if (ts.isIdentifier(e.expression.expression) && e.expression.expression.text === "Math") {
            if (m === "max" || m === "min") {
                return Math[m](Number(evalExpr(e.arguments[0], env)), Number(evalExpr(e.arguments[1], env)));
            }
            if (m === "abs" && e.arguments.length === 1)
                return Math.abs(Number(evalExpr(e.arguments[0], env)));
            if (m === "floor" && e.arguments.length === 1)
                return Math.floor(Number(evalExpr(e.arguments[0], env)));
        }
    }
    if (ts.isPropertyAccessExpression(e) && ts.isElementAccessExpression(unwrap(e.expression))) {
        const elem = unwrap(e.expression);
        const list = resolveCollection(elem.expression, env);
        const idx = Number(evalExpr(elem.argumentExpression, env));
        const item = list[idx];
        if (item !== undefined)
            return item[e.name.text];
    }
    if (ts.isIdentifier(e) && env.scalarLocals && e.text in env.scalarLocals)
        return env.scalarLocals[e.text];
    if (ts.isIdentifier(e) && env.bindings.index === e.text && env.currentRecordIndex !== undefined)
        return env.currentRecordIndex;
    if (ts.isIdentifier(e) && env.bindings.actorIndex === e.text && env.actorIndex !== undefined)
        return env.actorIndex;
    if (ts.isIdentifier(e) && env.consts && e.text in env.consts)
        return env.consts[e.text];
    if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(unwrap(e.expression))) {
        const name = unwrap(e.expression).text;
        const map = env.actorLocals?.[name] ??
            (name === env.bindings.record ? env.currentRecord : undefined) ??
            (name === env.bindings.s ? env.s : undefined) ??
            (name === env.bindings.p ? env.p : undefined) ??
            (name === env.bindings.d ? env.d : undefined) ??
            (name === env.bindings.args ? env.args : undefined) ??
            (name === env.bindings.actor ? env.actors[env.actorGroup][env.actorIndex] : undefined);
        if (map)
            return map[e.name.text];
    }
    if (ts.isNumericLiteral(e))
        return Number(e.text);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
        return e.text;
    if (e.kind === ts.SyntaxKind.TrueKeyword)
        return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword)
        return false;
    if (ts.isPrefixUnaryExpression(e)) {
        const v = evalExpr(e.operand, env);
        return e.operator === ts.SyntaxKind.ExclamationToken ? !v : -Number(v);
    }
    if (ts.isConditionalExpression(e))
        return evalExpr(e.condition, env) ? evalExpr(e.whenTrue, env) : evalExpr(e.whenFalse, env);
    if (ts.isBinaryExpression(e)) {
        if (e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
            return Boolean(evalExpr(e.left, env)) && Boolean(evalExpr(e.right, env));
        if (e.operatorToken.kind === ts.SyntaxKind.BarBarToken)
            return Boolean(evalExpr(e.left, env)) || Boolean(evalExpr(e.right, env));
        const fn = JS_BIN[e.operatorToken.kind];
        if (fn)
            return fn(evalExpr(e.left, env), evalExpr(e.right, env));
    }
    throw new Error(`Unsupported expr in fast-reach: ${e.getText()}`);
}
function withLocals(locals, env) {
    if (locals.length === 0)
        return env;
    const scalarLocals = { ...env.scalarLocals };
    const actorLocals = { ...env.actorLocals };
    let cur = { ...env, scalarLocals, actorLocals };
    for (const l of locals) {
        const init = unwrap(l.init);
        if (ts.isElementAccessExpression(init)) {
            let list;
            try {
                list = resolveCollection(init.expression, cur);
            }
            catch {
                list = undefined;
            }
            if (list) {
                const idx = Number(evalExpr(init.argumentExpression, cur));
                if (list[idx]) {
                    actorLocals[l.name] = list[idx];
                    cur = { ...cur, actorLocals };
                    continue;
                }
            }
        }
        scalarLocals[l.name] = evalExpr(l.init, cur);
        cur = { ...cur, scalarLocals };
    }
    return cur;
}
function sampleValuesForArg(a, recordCounts) {
    if (a.kind === "bool")
        return [true, false];
    if (a.kind === "enum")
        return a.enumValues ?? [];
    if (a.kind === "index") {
        const count = recordCounts.get(a.record) ?? 0;
        return Array.from({ length: count }, (_, i) => i);
    }
    const lo = a.min ?? 1;
    const hi = a.max ?? Math.max(lo + 9, 10);
    const candidates = [lo, lo + 1, Math.min(hi, lo + 4), hi].filter((v) => v >= lo && v <= hi);
    return Array.from(new Set(candidates));
}
function sampleArgs(t, recordCounts) {
    if (t.args.length === 0)
        return [{}];
    let combos = [{}];
    for (const a of t.args) {
        const vals = sampleValuesForArg(a, recordCounts);
        combos = combos.flatMap((c) => vals.map((v) => ({ ...c, [a.name]: v }))).slice(0, 16);
    }
    return combos;
}
/** Sound ~0.1ms concrete BFS reachability witness search; misses fall back to Z3. */
export function findFastReachableTransitions(flow, actionInstances, maxDepth, maxStates = 128, assume) {
    const reached = new Map();
    const recordCounts = new Map(flow.records.map((r) => [r.name, r.count]));
    const p = Object.fromEntries(flow.params.map((param) => {
        if (assume && param.name in assume) {
            const raw = assume[param.name];
            if (param.kind === "bool")
                return [param.name, typeof raw === "boolean" ? raw : raw === "true"];
            if (param.kind === "enum")
                return [param.name, String(raw)];
            return [param.name, Number(raw)];
        }
        if (param.kind === "bool")
            return [param.name, true];
        if (param.kind === "enum")
            return [param.name, param.enumValues?.[0] ?? ""];
        const lo = param.min ?? 0;
        const hi = param.max ?? lo + 100;
        return [param.name, Math.min(hi, Math.max(lo, lo > 0 ? Math.min(hi, lo + 9) : 10))];
    }));
    if (flow.paramConstraint) {
        const ok = evalExpr(flow.paramConstraint.fnBody.returnExpr, withLocals(flow.paramConstraint.fnBody.locals, {
            bindings: { p: flow.paramConstraint.paramName },
            s: {},
            p,
            d: {},
            actors: {},
            records: {},
            consts: flow.consts,
            helpers: flow.helpers,
        }));
        if (!ok)
            return reached;
    }
    const initS = {};
    for (const f of flow.fields) {
        initS[f.name] = f.initialExpr
            ? evalExpr(f.initialExpr, { bindings: { p: flow.initialParamName ?? "p" }, s: initS, p, d: {}, actors: {}, records: {}, consts: flow.consts, helpers: flow.helpers })
            : f.initialLiteral;
    }
    const initActors = Object.fromEntries(flow.actors.map((g) => [
        g.name,
        Array.from({ length: g.count }, (_, idx) => {
            const baseEnv = {
                bindings: g.initialParamName ? { p: g.initialParamName } : {},
                s: initS,
                p,
                d: {},
                actors: {},
                records: {},
                consts: flow.consts,
                helpers: flow.helpers,
                ...(g.indexParamName ? { scalarLocals: { [g.indexParamName]: idx } } : {}),
            };
            const rowEnv = withLocals(g.initialLocals, baseEnv);
            return Object.fromEntries(g.fields.map((f) => [f.name, f.initialExpr ? evalExpr(f.initialExpr, rowEnv) : f.initialLiteral]));
        }),
    ]));
    const initRecords = Object.fromEntries(flow.records.map((r) => [
        r.name,
        Array.from({ length: r.count }, (_, idx) => {
            const baseEnv = {
                bindings: r.initialParamName ? { p: r.initialParamName } : {},
                s: initS,
                p,
                d: {},
                actors: initActors,
                records: {},
                consts: flow.consts,
                helpers: flow.helpers,
                ...(r.indexParamName ? { scalarLocals: { [r.indexParamName]: idx } } : {}),
            };
            const rowEnv = withLocals(r.initialLocals, baseEnv);
            return Object.fromEntries(r.fields.map((f) => [f.name, f.initialExpr ? evalExpr(f.initialExpr, rowEnv) : f.initialLiteral]));
        }),
    ]));
    const initSnap = {
        s: initS,
        ...(flow.actors.length > 0 ? { actors: initActors } : {}),
        ...(flow.records.length > 0 ? { records: initRecords } : {}),
    };
    const visited = new Set([JSON.stringify(initSnap)]);
    const queue = [{ snap: initSnap, depth: 0 }];
    const argCache = new Map(flow.transitions.map((t) => [t.name, sampleArgs(t, recordCounts)]));
    try {
        while (queue.length > 0 && reached.size < flow.transitions.length && visited.size < maxStates) {
            const { snap, depth } = queue.shift();
            if (depth >= maxDepth)
                continue;
            const actors = snap.actors ?? {};
            const records = snap.records ?? {};
            const d = {};
            for (const der of flow.derived) {
                d[der.name] = evalExpr(der.fnBody.returnExpr, withLocals(der.fnBody.locals, { bindings: der.bindings, s: snap.s, p, d, actors, records, consts: flow.consts, helpers: flow.helpers }));
            }
            for (const { t, actorIndex } of actionInstances) {
                if (!t.from.includes(String(snap.s.status)))
                    continue;
                for (const args of argCache.get(t.name) ?? [{}]) {
                    const mkEnv = (bindings) => ({
                        bindings, s: snap.s, p, d, actors, records, args, actorGroup: t.actorGroup, actorIndex, consts: flow.consts, helpers: flow.helpers,
                    });
                    if (t.guard && !evalExpr(t.guard.fnBody.returnExpr, withLocals(t.guard.fnBody.locals, mkEnv(t.guard.bindings))))
                        continue;
                    // Validate record target bounds
                    const recTargets = [];
                    let oob = false;
                    for (const [rName, spec] of Object.entries(t.applyRecords ?? {})) {
                        if (spec.mode === "at") {
                            const idx = Number(evalExpr(spec.at.fnBody.returnExpr, withLocals(spec.at.fnBody.locals, mkEnv(spec.at.bindings))));
                            if (!Number.isInteger(idx) || idx < 0 || idx >= (records[rName]?.length ?? 0)) {
                                oob = true;
                                break;
                            }
                            recTargets.push({ name: rName, mode: "at", idx });
                        }
                        else {
                            recTargets.push({ name: rName, mode: spec.mode });
                        }
                    }
                    if (oob)
                        continue;
                    if (!reached.has(t.name)) {
                        reached.set(t.name, depth + 1);
                        if (reached.size === flow.transitions.length)
                            return reached;
                    }
                    const aEnv = withLocals(t.apply.locals, mkEnv(t.apply.bindings));
                    const nextS = { ...snap.s };
                    for (const [k, expr] of Object.entries(t.apply.updates))
                        nextS[k] = evalExpr(expr, aEnv);
                    if (t.to !== undefined)
                        nextS.status = t.to;
                    let nextActors;
                    if (flow.actors.length > 0) {
                        nextActors = Object.fromEntries(flow.actors.map((g) => [g.name, actors[g.name].map((a) => ({ ...a }))]));
                        if (t.actorGroup && actorIndex !== undefined && t.applyActor) {
                            const aaEnv = withLocals(t.applyActor.locals, mkEnv(t.applyActor.bindings));
                            const updated = { ...nextActors[t.actorGroup][actorIndex] };
                            for (const [k, expr] of Object.entries(t.applyActor.updates))
                                updated[k] = evalExpr(expr, aaEnv);
                            nextActors[t.actorGroup][actorIndex] = updated;
                        }
                    }
                    let nextRecords;
                    if (flow.records.length > 0) {
                        nextRecords = Object.fromEntries(flow.records.map((r) => [r.name, records[r.name].map((row) => ({ ...row }))]));
                        for (const target of recTargets) {
                            const { name: rName, mode, idx } = target;
                            const spec = t.applyRecords[rName];
                            const applyRow = (rowIdx) => {
                                const ruEnv = withLocals(spec.update.locals, { ...mkEnv(spec.update.bindings), currentRecord: records[rName][rowIdx], currentRecordIndex: rowIdx });
                                const updated = { ...nextRecords[rName][rowIdx] };
                                for (const [k, expr] of Object.entries(spec.update.updates))
                                    updated[k] = evalExpr(expr, ruEnv);
                                nextRecords[rName][rowIdx] = updated;
                            };
                            if (mode === "all") {
                                for (let rowIdx = 0; rowIdx < records[rName].length; rowIdx++)
                                    applyRow(rowIdx);
                            }
                            else if (mode === "where") {
                                for (let rowIdx = 0; rowIdx < records[rName].length; rowIdx++) {
                                    const wEnv = withLocals(spec.where.fnBody.locals, { ...mkEnv(spec.where.bindings), currentRecord: records[rName][rowIdx], currentRecordIndex: rowIdx });
                                    if (evalExpr(spec.where.fnBody.returnExpr, wEnv))
                                        applyRow(rowIdx);
                                }
                            }
                            else {
                                applyRow(idx);
                            }
                        }
                    }
                    const nextSnap = {
                        s: nextS,
                        ...(nextActors ? { actors: nextActors } : {}),
                        ...(nextRecords ? { records: nextRecords } : {}),
                    };
                    const key = JSON.stringify(nextSnap);
                    if (!visited.has(key) && visited.size < maxStates) {
                        visited.add(key);
                        queue.push({ snap: nextSnap, depth: depth + 1 });
                    }
                    break;
                }
            }
        }
    }
    catch {
        // Fall back to Z3 for any unsupported expression edge case
    }
    return reached;
}
//# sourceMappingURL=fast-reach.js.map