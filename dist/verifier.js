import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as ts from "typescript";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findFastReachableTransitions } from "./fast-reach.js";
import { nodeText, parseFlowsFromFile, parseFlowsFromSource, unwrap } from "./parser.js";
import { createSmtEncoder, parseSmtInt, smtAnd, smtInt, smtOr } from "./smt.js";
import { getSolverBackend, shutdownSolver } from "./solver.js";
export { parseFlowsFromFile, parseFlowsFromSource } from "./parser.js";
export { generateCounterexampleTest, writeCounterexampleTests, } from "./codegen.js";
export const shutdownZ3 = () => shutdownSolver();
const slug = (s) => s.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "flow";
function mineStatePredicates(flow) {
    const helperMap = new Map(Object.entries(flow.helpers));
    const constNames = new Set(Object.keys(flow.consts));
    const boolFieldNames = new Set(flow.fields.filter((f) => f.kind === "bool").map((f) => f.name));
    const boolParamNames = new Set(flow.params.filter((p) => p.kind === "bool").map((p) => p.name));
    const isBoolAst = (node, b, depth = 0) => {
        if (depth > 4)
            return false;
        const e = unwrap(node);
        if (e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword)
            return true;
        if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken)
            return true;
        if (ts.isBinaryExpression(e)) {
            return [
                ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken,
                ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken,
                ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
                ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken,
                ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken,
            ].includes(e.operatorToken.kind);
        }
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
            if (e.expression.text === b.s && boolFieldNames.has(e.name.text))
                return true;
            if (e.expression.text === b.p && boolParamNames.has(e.name.text))
                return true;
        }
        if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
            const h = helperMap.get(e.expression.text);
            if (h)
                return isBoolAst(h.fnBody.returnExpr, {}, depth + 1);
        }
        return false;
    };
    const inspectExprScope = (node, b, localNames) => {
        let ok = true;
        const stateFields = new Set();
        const allowedRoots = new Set([
            ...(b.s ? [b.s] : []),
            ...(b.p ? [b.p] : []),
            ...helperMap.keys(),
            ...constNames,
        ]);
        const walk = (n) => {
            if (!ok)
                return;
            if (ts.isPropertyAccessExpression(n)) {
                if (ts.isIdentifier(n.expression) && b.s && n.expression.text === b.s) {
                    stateFields.add(n.name.text);
                    return;
                }
                if (ts.isIdentifier(n.expression) && b.p && n.expression.text === b.p)
                    return;
                ok = false;
                return;
            }
            if (ts.isElementAccessExpression(n) || ts.isArrowFunction(n)) {
                ok = false;
                return;
            }
            if (ts.isIdentifier(n)) {
                if (localNames.has(n.text) || !allowedRoots.has(n.text)) {
                    ok = false;
                    return;
                }
                return;
            }
            ts.forEachChild(n, walk);
        };
        walk(node);
        return { ok, stateFields };
    };
    const helperPreds = [];
    const compoundPreds = [];
    const seen = new Set();
    const maybeAdd = (raw, bindings, localNames) => {
        let e = unwrap(raw);
        if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
            e = unwrap(e.operand);
        }
        const isHelperCall = ts.isCallExpression(e) && ts.isIdentifier(e.expression) && helperMap.has(e.expression.text);
        const isCompoundDisj = ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.BarBarToken;
        if (!isHelperCall && !isCompoundDisj)
            return;
        if (!isBoolAst(e, bindings))
            return;
        const scope = inspectExprScope(e, bindings, localNames);
        if (!scope.ok || scope.stateFields.size < 2)
            return;
        const label = nodeText(e).trim().replace(/\s+/g, " ");
        const key = label.replace(/\s+/g, "");
        if (seen.has(key) || label.length > 140)
            return;
        seen.add(key);
        const entry = { label, expr: e, bindings, referencedStateFields: scope.stateFields };
        if (isHelperCall)
            helperPreds.push(entry);
        else
            compoundPreds.push(entry);
    };
    const visitExpr = (node, bindings, localNames) => {
        const e = unwrap(node);
        maybeAdd(e, bindings, localNames);
        if (ts.isPrefixUnaryExpression(e)) {
            visitExpr(e.operand, bindings, localNames);
        }
        else if (ts.isBinaryExpression(e)) {
            visitExpr(e.left, bindings, localNames);
            visitExpr(e.right, bindings, localNames);
        }
        else if (ts.isConditionalExpression(e)) {
            visitExpr(e.condition, bindings, localNames);
            visitExpr(e.whenTrue, bindings, localNames);
            visitExpr(e.whenFalse, bindings, localNames);
        }
    };
    for (const t of flow.transitions) {
        if (t.guard) {
            const locals = new Set(t.guard.fnBody.locals.map((l) => l.name));
            visitExpr(t.guard.fnBody.returnExpr, t.guard.bindings, locals);
        }
        const applyLocals = new Set(t.apply.locals.map((l) => l.name));
        for (const loc of t.apply.locals)
            visitExpr(loc.init, t.apply.bindings, applyLocals);
        for (const valExpr of Object.values(t.apply.updates))
            visitExpr(valExpr, t.apply.bindings, applyLocals);
    }
    return [...helperPreds, ...compoundPreds].slice(0, 10);
}
function snapshotsEqual(a, b) {
    for (const [k, v] of Object.entries(b.s)) {
        if (a.s[k] !== v)
            return `state.${k} mismatch: JS=${JSON.stringify(a.s[k])} vs Z3=${JSON.stringify(v)}`;
    }
    for (const [g, exp] of Object.entries(b.actors ?? {})) {
        const act = a.actors?.[g];
        if (!act || act.length !== exp.length)
            return `actors.${g} length mismatch`;
        for (let i = 0; i < exp.length; i++) {
            for (const [f, v] of Object.entries(exp[i])) {
                if (act[i][f] !== v)
                    return `actors.${g}[${i}].${f} mismatch: JS=${JSON.stringify(act[i][f])} vs Z3=${JSON.stringify(v)}`;
            }
        }
    }
    for (const [r, exp] of Object.entries(b.records ?? {})) {
        const act = a.records?.[r];
        if (!act || act.length !== exp.length)
            return `records.${r} length mismatch`;
        for (let i = 0; i < exp.length; i++) {
            for (const [f, v] of Object.entries(exp[i])) {
                if (act[i][f] !== v)
                    return `records.${r}[${i}].${f} mismatch: JS=${JSON.stringify(act[i][f])} vs Z3=${JSON.stringify(v)}`;
            }
        }
    }
    return null;
}
export function replayTraceAgainstFlow(compiled, invName, trace) {
    try {
        let inst = Object.keys(trace.params).length > 0 ? compiled.initUnchecked(trace.params) : compiled.initUnchecked();
        const toSnap = (x) => ({
            s: x.s,
            actors: Object.keys(x.actors ?? {}).length > 0 ? x.actors : undefined,
            records: Object.keys(x.records ?? {}).length > 0 ? x.records : undefined,
        });
        const initDiff = snapshotsEqual(toSnap(inst), trace.initial);
        if (initDiff)
            return { status: "mismatch", reason: `Initial state ${initDiff}` };
        for (let i = 0; i < trace.steps.length; i++) {
            const step = trace.steps[i];
            const actorIndex = step.actorLabel ? Number(step.actorLabel.split("#").pop()) : undefined;
            const opts = step.args !== undefined || actorIndex !== undefined
                ? { ...(step.args !== undefined ? { args: step.args } : {}), ...(actorIndex !== undefined ? { actorIndex } : {}) }
                : undefined;
            if (!(opts ? compiled.can(inst, step.action, opts) : compiled.can(inst, step.action))) {
                return { status: "mismatch", reason: `Step ${i + 1} (${step.action}) rejected by JS guard` };
            }
            inst = opts ? compiled.stepUnchecked(inst, step.action, opts) : compiled.stepUnchecked(inst, step.action);
            const diff = snapshotsEqual(toSnap(inst), step.snapshot);
            if (diff)
                return { status: "mismatch", reason: `After step ${i + 1} (${step.action}): ${diff}` };
        }
        const inv = compiled.checkInvariants(inst);
        return !inv.ok && inv.violated.includes(invName)
            ? { status: "confirmed" }
            : { status: "mismatch", reason: `Final JS state did not violate "${invName}"` };
    }
    catch (err) {
        return { status: "mismatch", reason: `Replay threw: ${err instanceof Error ? err.message : String(err)}` };
    }
}
function shrinkCounterexampleArgs(compiled, flow, invName, trace, excludes) {
    if (trace.steps.length === 0)
        return;
    const transByName = new Map(flow.transitions.map((t) => [t.name, t]));
    const cloneSnap = (x) => ({
        s: { ...x.s },
        actors: Object.keys(x.actors ?? {}).length > 0
            ? Object.fromEntries(Object.entries(x.actors).map(([g, l]) => [g, l.map((r) => ({ ...r }))]))
            : undefined,
        records: Object.keys(x.records ?? {}).length > 0
            ? Object.fromEntries(Object.entries(x.records).map(([r, l]) => [r, l.map((row) => ({ ...row }))]))
            : undefined,
    });
    const matchesExcludeClause = (inst, action, args) => {
        const cls = excludes?.clauses.get(action);
        if (!cls || cls.length === 0)
            return false;
        return cls.some((atoms) => atoms.every((atom) => {
            if (atom.kind === "arg")
                return args?.[atom.argName] === atom.rawVal;
            if (atom.kind === "state")
                return inst.s?.[atom.fieldName] === atom.rawVal;
            return inst[atom.colKind]?.[atom.group]?.[atom.index]?.[atom.fieldName] === atom.rawVal;
        }));
    };
    const runCandidate = (steps) => {
        try {
            let inst = Object.keys(trace.params).length > 0 ? compiled.initUnchecked(trace.params) : compiled.initUnchecked();
            const out = [];
            for (let i = 0; i < steps.length; i++) {
                const st = steps[i];
                if (matchesExcludeClause(inst, st.action, st.args))
                    return null;
                const actorIndex = st.actorLabel ? Number(st.actorLabel.split("#").pop()) : undefined;
                const opts = st.args !== undefined || actorIndex !== undefined
                    ? { ...(st.args !== undefined ? { args: st.args } : {}), ...(actorIndex !== undefined ? { actorIndex } : {}) }
                    : undefined;
                if (!(opts ? compiled.can(inst, st.action, opts) : compiled.can(inst, st.action)))
                    return null;
                inst = opts ? compiled.stepUnchecked(inst, st.action, opts) : compiled.stepUnchecked(inst, st.action);
                const inv = compiled.checkInvariants(inst);
                const violated = !inv.ok && inv.violated.includes(invName);
                if (i < steps.length - 1 && violated)
                    return null;
                if (i === steps.length - 1 && !violated)
                    return null;
                out.push({ ...st, ...(st.args ? { args: { ...st.args } } : {}), snapshot: cloneSnap(inst) });
            }
            return out;
        }
        catch {
            return null;
        }
    };
    for (let i = 0; i < trace.steps.length; i++) {
        const st = trace.steps[i];
        if (!st.args)
            continue;
        const t = transByName.get(st.action);
        if (!t)
            continue;
        const singleArgExcls = (excludes?.clauses.get(st.action) ?? [])
            .filter((atoms) => atoms.length === 1 && atoms[0].kind === "arg")
            .map((atoms) => atoms[0]);
        for (const a of t.args) {
            if (!(a.name in st.args))
                continue;
            let defVal;
            if (a.kind === "enum") {
                defVal = a.enumValues?.find((v) => !singleArgExcls.some((f) => f.argName === a.name && f.rawVal === v));
            }
            else if (a.kind === "bool") {
                defVal = false;
            }
            else if (a.kind === "index") {
                defVal = 0;
            }
            else if (a.kind === "int") {
                defVal = a.min !== undefined && a.min > 0 ? a.min : a.max !== undefined && a.max < 0 ? a.max : 0;
            }
            if (defVal === undefined || st.args[a.name] === defVal)
                continue;
            if (singleArgExcls.some((f) => f.argName === a.name && f.rawVal === defVal))
                continue;
            const trial = trace.steps.map((s, idx) => idx === i ? { ...s, args: { ...s.args, [a.name]: defVal } } : s);
            const shrunk = runCandidate(trial);
            if (shrunk) {
                trace.steps.splice(0, trace.steps.length, ...shrunk);
            }
        }
    }
}
async function tryLoadFlow(filePath, flowName) {
    const findExport = (mod) => Object.values(mod).find((v) => v?.name === flowName && typeof v.stepUnchecked === "function") ?? null;
    try {
        return findExport(await import(pathToFileURL(filePath).href));
    }
    catch {
        // Scratch *.flow.ts files outside node_modules often import from "invar-ts"; rewrite to local index.js for replay.
        try {
            const raw = fs.readFileSync(filePath, "utf8");
            if (!/["']invar-ts["']/.test(raw))
                return null;
            const here = path.dirname(fileURLToPath(import.meta.url));
            const indexUrl = pathToFileURL(path.resolve(here, "index.js")).href;
            const rewritten = raw.replace(/(from\s+)(["'])invar-ts\2/g, `$1${JSON.stringify(indexUrl)}`);
            const tmpFile = path.join(os.tmpdir(), `invar-replay-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.ts`);
            fs.writeFileSync(tmpFile, rewritten, "utf8");
            try {
                return findExport(await import(pathToFileURL(tmpFile).href));
            }
            finally {
                fs.rmSync(tmpFile, { force: true });
            }
        }
        catch {
            return null;
        }
    }
}
function parseExcludes(flow, enc, excludeTransitions) {
    const whole = new Set();
    const clauses = new Map();
    const labels = [];
    const transByName = new Map(flow.transitions.map((t) => [t.name, t]));
    const fieldByName = new Map(flow.fields.map((f) => [f.name, f]));
    const avail = flow.transitions.map((t) => t.name).join(", ");
    const parseFilterVal = (spec, kind, rawVal, allowedEnums, argMeta) => {
        if (kind === "bool") {
            if (rawVal !== "true" && rawVal !== "false") {
                throw new Error(`Invalid bool value "${rawVal}" for --exclude ${spec} (expected true or false).`);
            }
            return rawVal === "true";
        }
        if (kind === "enum" || kind === "state") {
            const cleanVal = rawVal.replace(/^["']|["']$/g, "");
            if (allowedEnums && !allowedEnums.includes(cleanVal)) {
                throw new Error(`Invalid enum value "${cleanVal}" for --exclude ${spec} (allowed: ${allowedEnums.join(", ")}).`);
            }
            return cleanVal;
        }
        const n = Number(rawVal);
        if (!Number.isInteger(n)) {
            throw new Error(`Invalid integer value "${rawVal}" for --exclude ${spec}.`);
        }
        if (argMeta && argMeta.kind === "index") {
            const rec = flow.records.find((r) => r.name === argMeta.record);
            if (rec && (n < 0 || n >= rec.count)) {
                throw new Error(`Out-of-range index ${n} for --exclude ${spec} (valid: 0..${rec.count - 1}).`);
            }
        }
        else if (argMeta) {
            if (argMeta.min !== undefined && n < argMeta.min)
                throw new Error(`Out-of-range value ${n} for --exclude ${spec} (min is ${argMeta.min}).`);
            if (argMeta.max !== undefined && n > argMeta.max)
                throw new Error(`Out-of-range value ${n} for --exclude ${spec} (max is ${argMeta.max}).`);
        }
        return n;
    };
    const parseAtom = (spec, t, part) => {
        const trimmed = part.trim();
        const cm = trimmed.match(/^(records|actors)\.([A-Za-z_$][A-Za-z0-9_$]*)\[(\d+)\]\.([A-Za-z_$][A-Za-z0-9_$]*)=(.+)$/);
        if (cm) {
            const [, colKindRaw, grpName, idxStr, fName, rawVal] = cm;
            const colKind = colKindRaw;
            const grp = colKind === "records" ? flow.records.find((r) => r.name === grpName) : flow.actors.find((a) => a.name === grpName);
            if (!grp)
                throw new Error(`Unknown ${colKind} group "${grpName}" in --exclude ${spec}.`);
            const idx = Number(idxStr);
            if (idx < 0 || idx >= grp.count) {
                throw new Error(`Out-of-range index ${idx} for ${colKind}.${grpName} in --exclude ${spec} (valid: 0..${grp.count - 1}).`);
            }
            const field = grp.fields.find((f) => f.name === fName);
            if (!field) {
                throw new Error(`Unknown field "${fName}" on ${colKind}.${grpName} in --exclude ${spec} (available: ${grp.fields.map((f) => f.name).join(", ")}).`);
            }
            const parsedVal = parseFilterVal(spec, field.kind, rawVal, field.enumValues);
            return { kind: "collection", colKind, group: grpName, index: idx, fieldName: fName, rawVal: parsedVal, smtVal: enc.encodeValue(field.kind, parsedVal) };
        }
        const pm = trimmed.match(/^(?:(s)\.)?([A-Za-z_$][A-Za-z0-9_$]*)=(.+)$/);
        if (!pm) {
            throw new Error(`Invalid condition "${trimmed}" in --exclude "${spec}". Expected arg=val, s.field=val, or records.T[0].field=val (join multiple with &).`);
        }
        const [, scopePrefix, keyName, rawVal] = pm;
        const arg = scopePrefix === "s" ? undefined : t.args.find((a) => a.name === keyName);
        const stateField = arg ? undefined : fieldByName.get(keyName);
        if (!arg && !stateField) {
            const argAvail = t.args.map((a) => a.name).join(", ") || "none";
            const stateAvail = flow.fields.map((f) => `s.${f.name}`).join(", ") || "none";
            throw new Error(`Unknown ${scopePrefix === "s" ? "state field" : "arg/state field"} "${scopePrefix ? `s.${keyName}` : keyName}" on transition "${t.name}" in --exclude (args: ${argAvail}; state: ${stateAvail}).`);
        }
        const kind = arg ? arg.kind : stateField.kind;
        const allowedEnums = arg
            ? arg.enumValues
            : stateField.kind === "state"
                ? flow.states
                : stateField.enumValues;
        const parsedVal = parseFilterVal(spec, kind, rawVal, allowedEnums, arg);
        const smtVal = enc.encodeValue(kind, parsedVal);
        return arg
            ? { kind: "arg", argName: keyName, rawVal: parsedVal, smtVal }
            : { kind: "state", fieldName: keyName, rawVal: parsedVal, smtVal };
    };
    for (const rawSpec of excludeTransitions ?? []) {
        const spec = rawSpec.trim();
        if (!spec)
            continue;
        const m = spec.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\[(.+)\])?$/);
        if (!m) {
            throw new Error(`Invalid --exclude "${spec}". Expected transition, transition[arg=value], transition[s.field=value], transition[records.T[0].field=value], or conjunction transition[c1&c2].`);
        }
        const [, tName, body] = m;
        const t = transByName.get(tName);
        if (!t) {
            throw new Error(`Unknown transition "${tName}" in --exclude for "${flow.name}" (available: ${avail}).`);
        }
        if (body === undefined) {
            if (!whole.has(tName)) {
                whole.add(tName);
                labels.push(tName);
            }
            continue;
        }
        const parts = body.split("&");
        const atoms = parts.map((p) => parseAtom(spec, t, p));
        const list = clauses.get(tName) ?? [];
        list.push(atoms);
        clauses.set(tName, list);
        labels.push(spec);
    }
    return { whole, clauses, labels };
}
function transitionExprWithExclude(enc, inst, pre, aN, pNames, post, excludes) {
    if (excludes?.whole.has(inst.t.name))
        return "false";
    const base = enc.transitionExpr(inst, pre, aN, pNames, post);
    const cls = excludes?.clauses.get(inst.t.name) ?? [];
    if (cls.length === 0)
        return base;
    const guards = cls.map((atoms) => {
        const eqs = atoms.map((atom) => {
            if (atom.kind === "arg")
                return `(= ${aN[atom.argName]} ${atom.smtVal})`;
            if (atom.kind === "state")
                return `(= ${pre.s[atom.fieldName]} ${atom.smtVal})`;
            return `(= ${pre[atom.colKind][atom.group][atom.index][atom.fieldName]} ${atom.smtVal})`;
        });
        return `(not ${smtAnd(eqs)})`;
    });
    return smtAnd([base, ...guards]);
}
function buildUnrolledSystem(enc, depth, prefix, allowStutter, includeInit = true, assume, excludes) {
    const numActions = enc.actionInstances.length;
    const pNames = enc.paramNames(prefix);
    const snaps = [];
    const decls = [...enc.paramDecls(pNames)];
    const asserts = [...enc.paramAssertions(pNames), ...enc.paramAssumeAssertions(pNames, assume)];
    for (let k = 0; k <= depth; k++) {
        const sn = enc.snapshotNames(`${prefix}_${k}`);
        snaps.push(sn);
        decls.push(...enc.snapshotDecls(sn));
        asserts.push(...enc.domainAssertions(sn), ...enc.immutableAssertions(sn, pNames), ...enc.inferredBoundAssertions(sn));
    }
    if (includeInit)
        asserts.push(...enc.initialAssertions(snaps[0], pNames));
    const actNames = [];
    const argGrid = [];
    const valVars = [...Object.values(pNames), ...enc.snapshotVarList(snaps[0])];
    for (let k = 0; k < depth; k++) {
        const act = `${prefix}_act_${k}`;
        actNames.push(act);
        decls.push(`(declare-const ${act} Int)`);
        asserts.push(`(>= ${act} 0)`, allowStutter ? `(<= ${act} ${numActions})` : `(< ${act} ${numActions})`);
        valVars.push(act, ...enc.snapshotVarList(snaps[k + 1]));
        const stepArgs = [];
        for (let aIdx = 0; aIdx < numActions; aIdx++) {
            const inst = enc.actionInstances[aIdx];
            const aN = enc.argNames(inst.t, `${prefix}_arg_${k}_${aIdx}`);
            stepArgs.push(aN);
            decls.push(...enc.argDecls(inst.t, aN));
            valVars.push(...Object.values(aN));
            const tExpr = transitionExprWithExclude(enc, inst, snaps[k], aN, pNames, snaps[k + 1], excludes);
            asserts.push(`(=> (= ${act} ${aIdx}) ${tExpr})`);
        }
        argGrid.push(stepArgs);
        if (allowStutter) {
            const cur = enc.snapshotVarList(snaps[k]);
            const nxt = enc.snapshotVarList(snaps[k + 1]);
            asserts.push(`(=> (= ${act} ${numActions}) ${smtAnd(cur.map((v, i) => `(= ${nxt[i]} ${v})`))})`);
        }
    }
    return { pNames, snaps, decls, asserts, actNames, argGrid, valVars };
}
export async function verifyFlowSourceWithBackend(source, backend, filePath = "<inline>.flow.ts", options = {}) {
    const explicitMaxDepth = options.maxDepth;
    const kInduction = options.kInduction ?? 3;
    const checkReachability = options.checkReachability ?? true;
    const shouldReplay = options.replay ?? false;
    const emitSmtDir = options.emitSmtDir;
    const assume = options.assume;
    const excludeTransitions = options.excludeTransitions;
    const spacer = options.spacer ?? true;
    const spacerTimeoutMs = options.spacerTimeoutMs ?? 4000;
    if (emitSmtDir)
        fs.mkdirSync(emitSmtDir, { recursive: true });
    const reports = [];
    for (const flow of parseFlowsFromSource(source, filePath)) {
        const maxDepth = explicitMaxDepth ?? (flow.actors.length > 0 ? 8 : 6);
        reports.push(await verifySingleFlow(backend, flow, { maxDepth, kInduction, checkReachability, shouldReplay, emitSmtDir, assume, excludeTransitions, spacer, spacerTimeoutMs }));
    }
    return reports;
}
export async function verifyFlowSource(source, filePath = "<inline>.flow.ts", options = {}) {
    return verifyFlowSourceWithBackend(source, getSolverBackend(), filePath, options);
}
export async function verifyFlowFiles(filePaths, options = {}) {
    const explicitMaxDepth = options.maxDepth;
    const kInduction = options.kInduction ?? 3;
    const checkReachability = options.checkReachability ?? true;
    const shouldReplay = options.replay ?? true;
    const emitSmtDir = options.emitSmtDir;
    const assume = options.assume;
    const excludeTransitions = options.excludeTransitions;
    const spacer = options.spacer ?? true;
    const spacerTimeoutMs = options.spacerTimeoutMs ?? 4000;
    if (emitSmtDir)
        fs.mkdirSync(emitSmtDir, { recursive: true });
    const backend = getSolverBackend();
    const reports = [];
    for (const filePath of filePaths) {
        for (const flow of parseFlowsFromFile(filePath)) {
            const maxDepth = explicitMaxDepth ?? (flow.actors.length > 0 ? 8 : 6);
            reports.push(await verifySingleFlow(backend, flow, { maxDepth, kInduction, checkReachability, shouldReplay, emitSmtDir, assume, excludeTransitions, spacer, spacerTimeoutMs }));
        }
    }
    return reports;
}
async function verifySingleFlow(backend, flow, opts) {
    const { maxDepth, kInduction, checkReachability, shouldReplay, emitSmtDir, assume, excludeTransitions, spacer, spacerTimeoutMs } = opts;
    const flowStart = performance.now();
    const enc = createSmtEncoder(flow);
    const excludes = parseExcludes(flow, enc, excludeTransitions);
    const smtFiles = [];
    const pNames = enc.paramNames("v");
    const pre = enc.snapshotNames("pre");
    const post = enc.snapshotNames("post");
    const assumeAsserts = enc.paramAssumeAssertions(pNames, assume);
    const sharedPreamble = [
        ...enc.paramDecls(pNames),
        ...enc.snapshotDecls(pre),
        ...enc.snapshotDecls(post),
        ...[
            ...enc.paramAssertions(pNames),
            ...assumeAsserts,
            ...enc.domainAssertions(pre),
            ...enc.immutableAssertions(pre, pNames),
            ...enc.inferredBoundAssertions(pre),
            ...enc.domainAssertions(post),
            ...enc.immutableAssertions(post, pNames),
            ...enc.inferredBoundAssertions(post),
        ].map((a) => `(assert ${a})`),
    ];
    const allInvPre = enc.allInvariantsExpr(pre, pNames);
    const allInvPost = enc.allInvariantsExpr(post, pNames);
    const initAsserts = enc.initialAssertions(pre, pNames);
    const actionArgNames = enc.actionInstances.map((inst, i) => enc.argNames(inst.t, `a${i}`));
    const allArgDecls = enc.actionInstances.flatMap((inst, i) => enc.argDecls(inst.t, actionArgNames[i]));
    const actionTransExprs = enc.actionInstances.map((inst, i) => transitionExprWithExclude(enc, inst, pre, actionArgNames[i], pNames, post, excludes));
    // Batched proof: base + disjunctive induction (+ init satisfiability check when paramConstraints/assume present)
    const checkInitSat = Boolean(flow.paramConstraint || (assume && Object.keys(assume).length > 0));
    const batchQueries = [
        { assertions: [...initAsserts, `(not ${allInvPre})`] },
        { decls: allArgDecls, assertions: [allInvPre, smtOr(actionTransExprs), `(not ${allInvPost})`] },
        ...(checkInitSat ? [{ assertions: initAsserts }] : []),
    ];
    const [baseRes, indRes, initSatRes] = await backend.runBatch(sharedPreamble, batchQueries);
    if (initSatRes && initSatRes.status === "unsat") {
        throw new Error(`Unsatisfiable paramConstraints / --assume combination for "${flow.name}" (no valid initial state exists).`);
    }
    const batchMs = Math.round(performance.now() - flowStart);
    if (emitSmtDir) {
        const flowSlug = slug(flow.name);
        const baseDecls = [...enc.paramDecls(pNames), ...enc.snapshotDecls(pre)];
        const indDecls = [...baseDecls, ...enc.snapshotDecls(post)];
        const write = (inv, check, expected, decls, asserts) => {
            const fullPath = path.join(emitSmtDir, `${flowSlug}__${slug(inv)}__${slug(check)}.smt2`);
            fs.writeFileSync(fullPath, [`; invar-ts (${flow.name} / ${inv} / ${check} · expected: ${expected})`, `(set-logic QF_NIA)`, ...decls, ...asserts.map((a) => `(assert ${a})`), `(check-sat)`, ""].join("\n"), "utf8");
            smtFiles.push(fullPath);
        };
        for (const inv of flow.invariants) {
            write(inv.name, "base", baseRes.status === "unsat" ? "unsat" : "sat", baseDecls, [
                ...enc.paramAssertions(pNames), ...enc.domainAssertions(pre), ...initAsserts, `(not ${enc.invariantExpr(inv, pre, pNames)})`,
            ]);
            for (let i = 0; i < enc.actionInstances.length; i++) {
                const inst = enc.actionInstances[i];
                write(inv.name, inst.label ? `inductive_${inst.t.name}_${inst.label}` : `inductive_${inst.t.name}`, indRes.status === "unsat" ? "unsat" : "sat", [
                    ...indDecls, ...enc.argDecls(inst.t, actionArgNames[i]),
                ], [
                    ...enc.paramAssertions(pNames), ...enc.domainAssertions(pre), ...enc.immutableAssertions(pre, pNames), ...enc.domainAssertions(post), ...enc.immutableAssertions(post, pNames), allInvPre, actionTransExprs[i], `(not ${enc.invariantExpr(inv, post, pNames)})`,
                ]);
            }
        }
    }
    let results;
    const baseFailed = baseRes.status !== "unsat";
    const anyIndFailed = indRes.status !== "unsat";
    if (!baseFailed && !anyIndFailed) {
        const perMs = Math.max(1, Math.round(batchMs / Math.max(1, flow.invariants.length)));
        results = flow.invariants.map((inv) => ({ name: inv.name, source: inv.source, status: "proven", proofMethod: "1-induction", durationMs: perMs }));
    }
    else {
        const baseFail = new Map();
        if (baseFailed) {
            const baseQueries = flow.invariants.map((inv) => ({
                assertions: [...initAsserts, `(not ${enc.invariantExpr(inv, pre, pNames)})`],
                getValues: [...Object.values(pNames), ...enc.snapshotVarList(pre)],
            }));
            const baseDetail = await backend.runBatch(sharedPreamble, baseQueries);
            baseDetail.forEach((r, invIdx) => {
                if (r.status !== "unsat")
                    baseFail.set(invIdx, r.values ?? new Map());
            });
        }
        // Sound Houdini fixed-point 1-induction: iteratively drop any invariant that fails
        // base or 1-induction under the remaining candidate set, so a violated/unproven sibling
        // invariant can never vacuously prove another invariant.
        const candSet = new Set(flow.invariants.map((_, i) => i).filter((i) => !baseFail.has(i)));
        const indFail = new Map();
        const allValVars = [...Object.values(pNames), ...enc.snapshotVarList(pre), ...enc.snapshotVarList(post)];
        while (candSet.size > 0) {
            const candIdxs = Array.from(candSet);
            const candPre = smtAnd(candIdxs.map((i) => enc.invariantExpr(flow.invariants[i], pre, pNames)));
            const candPost = smtAnd(candIdxs.map((i) => enc.invariantExpr(flow.invariants[i], post, pNames)));
            const [closedRes] = await backend.runBatch(sharedPreamble, [
                { decls: allArgDecls, assertions: [candPre, smtOr(actionTransExprs), `(not ${candPost})`] },
            ]);
            if (closedRes.status === "unsat")
                break;
            const failedActions = (await backend.runBatch(sharedPreamble, enc.actionInstances.map((inst, i) => ({
                decls: enc.argDecls(inst.t, actionArgNames[i]),
                assertions: [candPre, actionTransExprs[i], `(not ${candPost})`],
            }))))
                .map((r, i) => (r.status !== "unsat" ? i : -1))
                .filter((i) => i >= 0);
            const detailQueries = [];
            const detailMeta = [];
            for (const aIdx of failedActions) {
                const inst = enc.actionInstances[aIdx];
                for (const invIdx of candIdxs) {
                    detailQueries.push({
                        decls: enc.argDecls(inst.t, actionArgNames[aIdx]),
                        assertions: [candPre, actionTransExprs[aIdx], `(not ${enc.invariantExpr(flow.invariants[invIdx], post, pNames)})`],
                        getValues: [...allValVars, ...Object.values(actionArgNames[aIdx])],
                    });
                    detailMeta.push({ invIdx, aIdx });
                }
            }
            const detailRes = await backend.runBatch(sharedPreamble, detailQueries);
            const dropped = new Set();
            detailRes.forEach((r, i) => {
                if (r.status === "unsat")
                    return;
                const m = detailMeta[i];
                dropped.add(m.invIdx);
                if (r.status === "sat" && !indFail.has(m.invIdx)) {
                    indFail.set(m.invIdx, { aIdx: m.aIdx, vals: r.values ?? new Map() });
                }
            });
            if (dropped.size === 0) {
                candSet.clear();
                break;
            }
            for (const invIdx of dropped)
                candSet.delete(invIdx);
        }
        let cachedCompiled;
        const maybeReplay = async (invName, trace) => {
            if (!shouldReplay)
                return undefined;
            if (cachedCompiled === undefined)
                cachedCompiled = await tryLoadFlow(flow.filePath, flow.name);
            if (!cachedCompiled)
                return { status: "skipped", reason: "Could not import flow module" };
            const res = replayTraceAgainstFlow(cachedCompiled, invName, trace);
            if (res.status === "confirmed")
                shrinkCounterexampleArgs(cachedCompiled, flow, invName, trace, excludes);
            return res;
        };
        const findCounterexample = async (inv) => {
            for (let depth = 1; depth <= maxDepth; depth++) {
                const u = buildUnrolledSystem(enc, depth, `b${depth}`, false, true, assume, excludes);
                const [res] = await backend.runBatch([], [{
                        decls: u.decls,
                        assertions: [...u.asserts, `(not ${enc.invariantExpr(inv, u.snaps[depth], u.pNames)})`],
                        getValues: u.valVars,
                    }]);
                if (res.status === "sat" && res.values) {
                    return {
                        params: enc.decodeValuesToParams(res.values, u.pNames),
                        initial: enc.decodeValuesToSnapshot(res.values, u.snaps[0]),
                        steps: Array.from({ length: depth }, (_, k) => {
                            const aIdx = parseSmtInt(res.values.get(u.actNames[k]) ?? "0");
                            const inst = enc.actionInstances[aIdx];
                            return {
                                action: inst.t.name,
                                actorLabel: inst.label || undefined,
                                args: enc.decodeValuesToArgs(res.values, inst.t, u.argGrid[k][aIdx]),
                                snapshot: enc.decodeValuesToSnapshot(res.values, u.snaps[k + 1]),
                            };
                        }),
                    };
                }
            }
            return null;
        };
        const knownProvenInvs = flow.invariants.filter((_, idx) => candSet.has(idx));
        const synthPreExprs = [];
        const synthPreSet = new Set();
        const synthLabelMap = new Map();
        const allKnownPreExprs = () => [
            ...knownProvenInvs.map((pi) => enc.invariantExpr(pi, pre, pNames)),
            ...synthPreExprs,
        ];
        const tryKInduction = async (inv) => {
            const limit = Math.min(kInduction, maxDepth);
            if (limit < 2)
                return null;
            const assumed = [...knownProvenInvs, inv];
            for (let k = 2; k <= limit; k++) {
                const u = buildUnrolledSystem(enc, k, `k${k}`, false, false, assume, excludes);
                const hyp = Array.from({ length: k }, (_, step) => assumed.map((a) => enc.invariantExpr(a, u.snaps[step], u.pNames))).flat();
                const [res] = await backend.runBatch([], [{
                        decls: u.decls,
                        assertions: [...u.asserts, ...hyp, `(not ${enc.invariantExpr(inv, u.snaps[k], u.pNames)})`],
                    }]);
                if (res.status === "unsat")
                    return k;
            }
            return null;
        };
        const minedPreds = mineStatePredicates(flow);
        const tryHoudiniSynthesis = async (inv, beforeVals, unprovenIdxs, mode = "witness") => {
            if (mode === "witness" && !beforeVals) {
                return {
                    proven: false, provenUserInvIdxs: [], lemmasByInv: new Map(), jointWithByInv: new Map(), activePreExprs: [], suggestions: [],
                    stats: { candidatesTried: 0, surviving: 0, rounds: 0 },
                };
            }
            const writtenState = new Set(flow.transitions.flatMap((t) => [
                ...Object.keys(t.apply.updates),
                ...(t.to !== undefined ? ["status"] : []),
            ]));
            const writtenActor = new Map();
            const writtenRec = new Map();
            for (const t of flow.transitions) {
                if (t.actorGroup && t.applyActor) {
                    if (!writtenActor.has(t.actorGroup))
                        writtenActor.set(t.actorGroup, new Set());
                    for (const k of Object.keys(t.applyActor.updates))
                        writtenActor.get(t.actorGroup).add(k);
                }
                for (const [rName, rSpec] of Object.entries(t.applyRecords ?? {})) {
                    if (!writtenRec.has(rName))
                        writtenRec.set(rName, new Set());
                    for (const k of Object.keys(rSpec.update.updates))
                        writtenRec.get(rName).add(k);
                }
            }
            const scalars = [];
            for (const f of flow.fields) {
                if (!writtenState.has(f.name))
                    continue;
                if (f.kind === "int" || f.kind === "bool" || f.kind === "enum" || (f.kind === "state" && flow.states.length > 1)) {
                    scalars.push({
                        label: `s.${f.name}`,
                        fieldName: f.name,
                        owner: "s",
                        kind: f.kind === "state" ? "enum" : f.kind,
                        preVar: pre.s[f.name],
                        postVar: post.s[f.name],
                        rawVal: beforeVals?.get(pre.s[f.name]),
                        ...(typeof f.initialLiteral === "string" ? { initEnumVal: f.initialLiteral } : {}),
                        ...(f.kind === "state" ? { enumValues: flow.states } : f.enumValues ? { enumValues: f.enumValues } : {}),
                    });
                }
            }
            for (const g of flow.actors) {
                const wa = writtenActor.get(g.name);
                if (!wa)
                    continue;
                for (let i = 0; i < g.count; i++) {
                    for (const f of g.fields) {
                        if (!wa.has(f.name))
                            continue;
                        if (f.kind === "int" || f.kind === "bool" || f.kind === "enum") {
                            const preVar = pre.actors[g.name][i][f.name];
                            scalars.push({
                                label: `actors.${g.name}[${i}].${f.name}`,
                                fieldName: f.name,
                                owner: `a:${g.name}:${i}`,
                                kind: f.kind,
                                preVar,
                                postVar: post.actors[g.name][i][f.name],
                                rawVal: beforeVals?.get(preVar),
                                ...(typeof f.initialLiteral === "string" ? { initEnumVal: f.initialLiteral } : {}),
                                ...(f.enumValues ? { enumValues: f.enumValues } : {}),
                            });
                        }
                    }
                }
            }
            for (const r of flow.records) {
                const wr = writtenRec.get(r.name);
                if (!wr)
                    continue;
                for (let i = 0; i < r.count; i++) {
                    for (const f of r.fields) {
                        if (!wr.has(f.name))
                            continue;
                        if (f.kind === "int" || f.kind === "bool" || f.kind === "enum") {
                            const preVar = pre.records[r.name][i][f.name];
                            scalars.push({
                                label: `records.${r.name}[${i}].${f.name}`,
                                fieldName: f.name,
                                owner: `r:${r.name}:${i}`,
                                kind: f.kind,
                                preVar,
                                postVar: post.records[r.name][i][f.name],
                                rawVal: beforeVals?.get(preVar),
                                ...(typeof f.initialLiteral === "string" ? { initEnumVal: f.initialLiteral } : {}),
                                ...(f.enumValues ? { enumValues: f.enumValues } : {}),
                            });
                        }
                    }
                }
            }
            const cands = [];
            const seenCand = new Set();
            const pushCand = (c) => {
                if (seenCand.has(c.preExpr))
                    return;
                seenCand.add(c.preExpr);
                cands.push(c);
            };
            const ints = scalars.filter((x) => x.kind === "int").slice(0, 14);
            const bools = scalars.filter((x) => x.kind === "bool").slice(0, 12);
            const enums = scalars.filter((x) => x.kind === "enum").slice(0, 10);
            const intParams = flow.params.filter((p) => p.kind === "int");
            const boolParams = flow.params.filter((p) => p.kind === "bool" && !(assume && p.name in assume));
            // Family M: Mined domain predicates from transition guards & apply updates (e.g. enum !== "live" || canAssign(...))
            let famCount = 0;
            const stateEnums = enums.filter((e) => e.owner === "s");
            const stateBools = bools.filter((b) => b.owner === "s");
            for (const mp of minedPreds) {
                if (famCount >= 48)
                    break;
                let mpPre;
                let mpPost;
                try {
                    const fakeInv = {
                        name: "_mined",
                        bindings: mp.bindings,
                        fnBody: { locals: [], returnExpr: mp.expr },
                        source: mp.label,
                    };
                    mpPre = enc.invariantExpr(fakeInv, pre, pNames);
                    mpPost = enc.invariantExpr(fakeInv, post, pNames);
                }
                catch {
                    continue;
                }
                pushCand({ label: mp.label, preExpr: mpPre, postExpr: mpPost });
                famCount++;
                for (const e of stateEnums) {
                    if (famCount >= 48 || mp.referencedStateFields.has(e.fieldName))
                        continue;
                    const syms = e.enumValues && e.enumValues.length <= 6
                        ? e.enumValues
                        : (() => {
                            const idx = parseSmtInt(e.rawVal ?? "-1");
                            const s0 = idx >= 0 ? enc.symbolTable[idx] : undefined;
                            return s0 !== undefined ? [s0] : [];
                        })();
                    for (const sym of syms) {
                        if (famCount >= 48)
                            break;
                        const sIdx = enc.symbolIndex.get(sym);
                        if (sIdx === undefined)
                            continue;
                        pushCand({
                            label: `${e.label} !== ${JSON.stringify(sym)} || ${mp.label}`,
                            preExpr: `(=> (= ${e.preVar} ${smtInt(sIdx)}) ${mpPre})`,
                            postExpr: `(=> (= ${e.postVar} ${smtInt(sIdx)}) ${mpPost})`,
                        });
                        famCount++;
                    }
                }
                for (const fl of stateBools) {
                    if (famCount >= 48 || mp.referencedStateFields.has(fl.fieldName))
                        continue;
                    pushCand({
                        label: `!${fl.label} || ${mp.label}`,
                        preExpr: `(=> ${fl.preVar} ${mpPre})`,
                        postExpr: `(=> ${fl.postVar} ${mpPost})`,
                    });
                    famCount++;
                    if (famCount < 48) {
                        pushCand({
                            label: `${fl.label} || ${mp.label}`,
                            preExpr: `(=> (not ${fl.preVar}) ${mpPre})`,
                            postExpr: `(=> (not ${fl.postVar}) ${mpPost})`,
                        });
                        famCount++;
                    }
                }
            }
            if (mode === "full") {
                // Full-grammar fallback: compact monotone Houdini over written booleans, bool-enum, bool-zero, and quantified table clauses
                famCount = 0;
                const emitFullQuantified = (prefix, name, fields, rowsPre, rowsPost, writtenSet) => {
                    if (!writtenSet || rowsPre.length === 0)
                        return;
                    const v = prefix === "records" ? "r" : "a";
                    const qBools = fields.filter((f) => f.kind === "bool").slice(0, 6);
                    const qInts = fields.filter((f) => f.kind === "int").slice(0, 4);
                    const qEnums = fields.filter((f) => f.kind === "enum").slice(0, 4);
                    const addQ = (bodyLabel, rowPreFn, rowPostFn) => {
                        if (famCount >= 72)
                            return;
                        pushCand({
                            label: `${prefix}.${name}.every((${v}) => ${bodyLabel})`,
                            preExpr: smtAnd(rowsPre.map(rowPreFn)),
                            postExpr: smtAnd(rowsPost.map(rowPostFn)),
                        });
                        famCount++;
                    };
                    for (const b1 of qBools) {
                        if (writtenSet.has(b1.name)) {
                            addQ(`!${v}.${b1.name}`, (row) => `(not ${row[b1.name]})`, (row) => `(not ${row[b1.name]})`);
                            addQ(`${v}.${b1.name}`, (row) => row[b1.name], (row) => row[b1.name]);
                        }
                        for (const b2 of qBools) {
                            if (b1 === b2 || (!writtenSet.has(b1.name) && !writtenSet.has(b2.name)))
                                continue;
                            addQ(`!${v}.${b1.name} || ${v}.${b2.name}`, (row) => `(=> ${row[b1.name]} ${row[b2.name]})`, (row) => `(=> ${row[b1.name]} ${row[b2.name]})`);
                            if (b1.name < b2.name) {
                                addQ(`!${v}.${b1.name} || !${v}.${b2.name}`, (row) => `(=> ${row[b1.name]} (not ${row[b2.name]}))`, (row) => `(=> ${row[b1.name]} (not ${row[b2.name]}))`);
                                addQ(`${v}.${b1.name} || ${v}.${b2.name}`, (row) => `(or ${row[b1.name]} ${row[b2.name]})`, (row) => `(or ${row[b1.name]} ${row[b2.name]})`);
                            }
                        }
                        for (const e of qEnums) {
                            if (!writtenSet.has(b1.name) && !writtenSet.has(e.name))
                                continue;
                            for (const sym of (e.enumValues ?? []).slice(0, 5)) {
                                const eIdx = enc.symbolIndex.get(sym);
                                if (eIdx === undefined)
                                    continue;
                                addQ(`!${v}.${b1.name} || ${v}.${e.name} !== ${JSON.stringify(sym)}`, (row) => `(=> ${row[b1.name]} (not (= ${row[e.name]} ${smtInt(eIdx)})))`, (row) => `(=> ${row[b1.name]} (not (= ${row[e.name]} ${smtInt(eIdx)})))`);
                                addQ(`${v}.${e.name} !== ${JSON.stringify(sym)} || ${v}.${b1.name}`, (row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) ${row[b1.name]})`, (row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) ${row[b1.name]})`);
                            }
                        }
                        for (const x of qInts) {
                            if (!writtenSet.has(b1.name) && !writtenSet.has(x.name))
                                continue;
                            addQ(`${v}.${b1.name} || ${v}.${x.name} === 0`, (row) => `(=> (not ${row[b1.name]}) (= ${row[x.name]} 0))`, (row) => `(=> (not ${row[b1.name]}) (= ${row[x.name]} 0))`);
                            addQ(`!${v}.${b1.name} || ${v}.${x.name} === 0`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} 0))`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} 0))`);
                            for (const ip of intParams.slice(0, 3)) {
                                addQ(`!${v}.${b1.name} || ${v}.${x.name} === p.${ip.name}`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} ${pNames[ip.name]}))`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} ${pNames[ip.name]}))`);
                                addQ(`!${v}.${b1.name} || ${v}.${x.name} <= p.${ip.name}`, (row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${pNames[ip.name]}))`, (row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${pNames[ip.name]}))`);
                            }
                            // Record-bool-guarded record-int vs global-int inequalities (e.g. !sess.alive || sess.issuedAt >= s.deactivationEpoch, < s.clock)
                            let rgFullCount = 0;
                            for (const sf of flow.fields) {
                                if (sf.kind !== "int" || (!writtenSet.has(b1.name) && !writtenSet.has(x.name) && !writtenState.has(sf.name)) || rgFullCount >= 18)
                                    continue;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} >= s.${sf.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (>= ${row[x.name]} ${pre.s[sf.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (>= ${row[x.name]} ${post.s[sf.name]}))`)),
                                });
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} < s.${sf.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (< ${row[x.name]} ${pre.s[sf.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (< ${row[x.name]} ${post.s[sf.name]}))`)),
                                });
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} <= s.${sf.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${pre.s[sf.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${post.s[sf.name]}))`)),
                                });
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} > s.${sf.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (> ${row[x.name]} ${pre.s[sf.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (> ${row[x.name]} ${post.s[sf.name]}))`)),
                                });
                                rgFullCount += 4;
                            }
                        }
                        // 3-literal mixed global-bool + record-bool Horn clauses: !s.g || !r.b1 || r.b2
                        let gbFullCount = 0;
                        for (const gb of stateBools.slice(0, 6)) {
                            for (const b2 of qBools) {
                                if (b2 === b1 || gbFullCount >= 18)
                                    continue;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => !${gb.label} || !${v}.${b1.name} || ${v}.${b2.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (and ${gb.preVar} ${row[b1.name]}) ${row[b2.name]})`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (and ${gb.postVar} ${row[b1.name]}) ${row[b2.name]})`)),
                                });
                                gbFullCount++;
                            }
                        }
                    }
                    for (const x of qInts) {
                        for (const y of qInts) {
                            if (x.name >= y.name || (!writtenSet.has(x.name) && !writtenSet.has(y.name)))
                                continue;
                            addQ(`${v}.${x.name} === ${v}.${y.name}`, (row) => `(= ${row[x.name]} ${row[y.name]})`, (row) => `(= ${row[x.name]} ${row[y.name]})`);
                        }
                    }
                    for (const e1 of qEnums) {
                        for (const e2 of qEnums) {
                            if (e1.name >= e2.name || (!writtenSet.has(e1.name) && !writtenSet.has(e2.name)))
                                continue;
                            addQ(`${v}.${e1.name} === ${v}.${e2.name}`, (row) => `(= ${row[e1.name]} ${row[e2.name]})`, (row) => `(= ${row[e1.name]} ${row[e2.name]})`);
                        }
                    }
                    const globalEnums = flow.fields.filter((sf) => writtenState.has(sf.name) && (sf.kind === "enum" || (sf.kind === "state" && flow.states.length > 1)));
                    for (const sf of globalEnums.slice(0, 3)) {
                        const gVals = sf.kind === "state" ? flow.states : (sf.enumValues ?? []);
                        for (const gSym of gVals.slice(0, 5)) {
                            const gIdx = enc.symbolIndex.get(gSym);
                            if (gIdx === undefined)
                                continue;
                            for (const b1 of qBools) {
                                if (famCount >= 112)
                                    break;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => s.${sf.name} !== ${JSON.stringify(gSym)} || ${v}.${b1.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${pre.s[sf.name]} ${smtInt(gIdx)}) ${row[b1.name]})`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${post.s[sf.name]} ${smtInt(gIdx)}) ${row[b1.name]})`)),
                                });
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => s.${sf.name} !== ${JSON.stringify(gSym)} || !${v}.${b1.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${pre.s[sf.name]} ${smtInt(gIdx)}) (not ${row[b1.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${post.s[sf.name]} ${smtInt(gIdx)}) (not ${row[b1.name]}))`)),
                                });
                                famCount += 2;
                            }
                        }
                    }
                    // Global counter equals boolean-filtered row/actor count: s.x === records.T.filter(r => r.b).length
                    for (const b1 of qBools) {
                        if (!writtenSet.has(b1.name))
                            continue;
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || !writtenState.has(sf.name) || famCount >= 146)
                                continue;
                            const cntTPre = `(+ ${rowsPre.map((row) => `(ite ${row[b1.name]} 1 0)`).join(" ")})`;
                            const cntTPost = `(+ ${rowsPost.map((row) => `(ite ${row[b1.name]} 1 0)`).join(" ")})`;
                            pushCand({
                                label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => ${v}.${b1.name}).length`,
                                preExpr: `(= ${pre.s[sf.name]} ${cntTPre})`,
                                postExpr: `(= ${post.s[sf.name]} ${cntTPost})`,
                            });
                            const cntFPre = `(+ ${rowsPre.map((row) => `(ite ${row[b1.name]} 0 1)`).join(" ")})`;
                            const cntFPost = `(+ ${rowsPost.map((row) => `(ite ${row[b1.name]} 0 1)`).join(" ")})`;
                            pushCand({
                                label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => !${v}.${b1.name}).length`,
                                preExpr: `(= ${pre.s[sf.name]} ${cntFPre})`,
                                postExpr: `(= ${post.s[sf.name]} ${cntFPost})`,
                            });
                            famCount += 2;
                        }
                    }
                    // Global counter equals non-sentinel int-filtered row count: s.x === records.T.filter(r => r.y >= 0).length (when y init is -1)
                    for (const qx of qInts) {
                        if (!writtenSet.has(qx.name) || qx.initialLiteral !== -1)
                            continue;
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || !writtenState.has(sf.name) || famCount >= 150)
                                continue;
                            const cntGePre = `(+ ${rowsPre.map((row) => `(ite (>= ${row[qx.name]} 0) 1 0)`).join(" ")})`;
                            const cntGePost = `(+ ${rowsPost.map((row) => `(ite (>= ${row[qx.name]} 0) 1 0)`).join(" ")})`;
                            pushCand({
                                label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => ${v}.${qx.name} >= 0).length`,
                                preExpr: `(= ${pre.s[sf.name]} ${cntGePre})`,
                                postExpr: `(= ${post.s[sf.name]} ${cntGePost})`,
                            });
                            famCount++;
                        }
                    }
                    for (const e of qEnums) {
                        if (!writtenSet.has(e.name))
                            continue;
                        const initSym0 = typeof e.initialLiteral === "string" ? e.initialLiteral : undefined;
                        const initIdx0 = initSym0 !== undefined ? enc.symbolIndex.get(initSym0) : undefined;
                        if (initSym0 !== undefined && initIdx0 !== undefined) {
                            pushCand({
                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(initSym0)})`,
                                preExpr: smtAnd(rowsPre.map((row) => `(= ${row[e.name]} ${smtInt(initIdx0)})`)),
                                postExpr: smtAnd(rowsPost.map((row) => `(= ${row[e.name]} ${smtInt(initIdx0)})`)),
                            });
                        }
                        // Global counter equals filtered row/actor count: s.x === actors.G.filter(a => a.e === sym).length
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || !writtenState.has(sf.name))
                                continue;
                            for (const sym of (e.enumValues ?? []).slice(0, 5)) {
                                const sIdx = enc.symbolIndex.get(sym);
                                if (sIdx === undefined || famCount >= 142)
                                    continue;
                                const countPre = `(+ ${rowsPre.map((row) => `(ite (= ${row[e.name]} ${smtInt(sIdx)}) 1 0)`).join(" ")})`;
                                const countPost = `(+ ${rowsPost.map((row) => `(ite (= ${row[e.name]} ${smtInt(sIdx)}) 1 0)`).join(" ")})`;
                                pushCand({
                                    label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => ${v}.${e.name} === ${JSON.stringify(sym)}).length`,
                                    preExpr: `(= ${pre.s[sf.name]} ${countPre})`,
                                    postExpr: `(= ${post.s[sf.name]} ${countPost})`,
                                });
                                famCount++;
                            }
                        }
                        // Per-row enum-to-counter-zero: r.e === sym || r.x === 0 and r.e !== sym || r.x === 0
                        for (const x of qInts) {
                            if (!writtenSet.has(x.name))
                                continue;
                            for (const sym of (e.enumValues ?? []).slice(0, 5)) {
                                const sIdx = enc.symbolIndex.get(sym);
                                if (sIdx === undefined || famCount >= 124)
                                    continue;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(sym)} || ${v}.${x.name} === 0)`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(sIdx)})) (= ${row[x.name]} 0))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(sIdx)})) (= ${row[x.name]} 0))`)),
                                });
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || ${v}.${x.name} === 0)`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(sIdx)}) (= ${row[x.name]} 0))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(sIdx)}) (= ${row[x.name]} 0))`)),
                                });
                                famCount += 2;
                            }
                        }
                        // Row/actor enum-to-global-index owner & global-bool (init-excluded + per-symbol)
                        const initSym = typeof e.initialLiteral === "string" ? e.initialLiteral : undefined;
                        const initIdx = initSym !== undefined ? enc.symbolIndex.get(initSym) : undefined;
                        if (initSym !== undefined && initIdx !== undefined) {
                            for (const sf of flow.fields) {
                                if (!writtenState.has(sf.name) || famCount >= 134)
                                    continue;
                                if (sf.kind === "int") {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}, i) => ${v}.${e.name} === ${JSON.stringify(initSym)} || s.${sf.name} === i)`,
                                        preExpr: smtAnd(rowsPre.map((row, i) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (= ${pre.s[sf.name]} ${smtInt(i)}))`)),
                                        postExpr: smtAnd(rowsPost.map((row, i) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (= ${post.s[sf.name]} ${smtInt(i)}))`)),
                                    });
                                    famCount++;
                                }
                                else if (sf.kind === "bool") {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(initSym)} || s.${sf.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) ${pre.s[sf.name]})`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) ${post.s[sf.name]})`)),
                                    });
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(initSym)} || !s.${sf.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (not ${pre.s[sf.name]}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (not ${post.s[sf.name]}))`)),
                                    });
                                    famCount += 2;
                                }
                            }
                        }
                        // Per-symbol enum-to-global-bool, per-symbol sentinel-lock ownership, and reverse lock-excludes-stage
                        let enumGlobalCount = 0;
                        const writtenStateBools = flow.fields.filter((sf) => sf.kind === "bool" && writtenState.has(sf.name)).slice(0, 6);
                        const writtenStateSentinels = flow.fields.filter((sf) => sf.kind === "int" && writtenState.has(sf.name) && sf.initialLiteral === -1).slice(0, 3);
                        for (const sym of (e.enumValues ?? []).slice(0, 6)) {
                            const eIdx = enc.symbolIndex.get(sym);
                            if (eIdx === undefined)
                                continue;
                            for (const sf of writtenStateSentinels) {
                                if (enumGlobalCount >= 64)
                                    break;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}, i) => s.${sf.name} !== i || ${v}.${e.name} !== ${JSON.stringify(sym)})`,
                                    preExpr: smtAnd(rowsPre.map((row, i) => `(=> (= ${pre.s[sf.name]} ${smtInt(i)}) (not (= ${row[e.name]} ${smtInt(eIdx)})))`)),
                                    postExpr: smtAnd(rowsPost.map((row, i) => `(=> (= ${post.s[sf.name]} ${smtInt(i)}) (not (= ${row[e.name]} ${smtInt(eIdx)})))`)),
                                });
                                enumGlobalCount++;
                            }
                            if (sym === initSym)
                                continue;
                            for (const sf of writtenStateSentinels) {
                                if (enumGlobalCount >= 64)
                                    break;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}, i) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} === i)`,
                                    preExpr: smtAnd(rowsPre.map((row, i) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${pre.s[sf.name]} ${smtInt(i)}))`)),
                                    postExpr: smtAnd(rowsPost.map((row, i) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${post.s[sf.name]} ${smtInt(i)}))`)),
                                });
                                enumGlobalCount++;
                            }
                            for (const sf of writtenStateBools) {
                                if (enumGlobalCount >= 64)
                                    break;
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) ${pre.s[sf.name]})`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) ${post.s[sf.name]})`)),
                                });
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || !s.${sf.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (not ${pre.s[sf.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (not ${post.s[sf.name]}))`)),
                                });
                                enumGlobalCount += 2;
                            }
                        }
                        // 2-term & 3-term affine conservation with filtered actor/record count: s.x (+ s.y) + filter(v => v.e === sym).length === p.k
                        let affineCount = 0;
                        const writtenStateInts = flow.fields.filter((sf) => sf.kind === "int" && writtenState.has(sf.name)).slice(0, 4);
                        if (writtenStateInts.length > 0 && intParams.length > 0) {
                            for (const sym of (e.enumValues ?? []).slice(0, 4)) {
                                if (sym === initSym)
                                    continue;
                                const eIdx = enc.symbolIndex.get(sym);
                                if (eIdx === undefined)
                                    continue;
                                const countPre = `(+ ${rowsPre.map((row) => `(ite (= ${row[e.name]} ${smtInt(eIdx)}) 1 0)`).join(" ")})`;
                                const countPost = `(+ ${rowsPost.map((row) => `(ite (= ${row[e.name]} ${smtInt(eIdx)}) 1 0)`).join(" ")})`;
                                const countLbl = `${prefix}.${name}.filter((${v}) => ${v}.${e.name} === ${JSON.stringify(sym)}).length`;
                                for (const ip of intParams.slice(0, 3)) {
                                    for (let i1 = 0; i1 < writtenStateInts.length && affineCount < 32; i1++) {
                                        const sf1 = writtenStateInts[i1];
                                        pushCand({
                                            label: `s.${sf1.name} + ${countLbl} === p.${ip.name}`,
                                            preExpr: `(= (+ ${pre.s[sf1.name]} ${countPre}) ${pNames[ip.name]})`,
                                            postExpr: `(= (+ ${post.s[sf1.name]} ${countPost}) ${pNames[ip.name]})`,
                                        });
                                        affineCount++;
                                        for (let i2 = i1 + 1; i2 < writtenStateInts.length && affineCount < 32; i2++) {
                                            const sf2 = writtenStateInts[i2];
                                            pushCand({
                                                label: `s.${sf1.name} + s.${sf2.name} + ${countLbl} === p.${ip.name}`,
                                                preExpr: `(= (+ ${pre.s[sf1.name]} ${pre.s[sf2.name]} ${countPre}) ${pNames[ip.name]})`,
                                                postExpr: `(= (+ ${post.s[sf1.name]} ${post.s[sf2.name]} ${countPost}) ${pNames[ip.name]})`,
                                            });
                                            affineCount++;
                                        }
                                    }
                                }
                            }
                        }
                        // Stage-gated 3-term linear sum bound & actor-snapshot equality:
                        // actors.G.every((a) => a.stage !== sym || s.used + a.size < p.limit) / <=
                        // actors.G.every((a) => a.stage !== sym || a.snap === s.total)
                        let stageSumCount = 0;
                        if (writtenStateInts.length > 0 && qInts.length > 0) {
                            for (const sym of (e.enumValues ?? []).slice(0, 4)) {
                                if (sym === initSym)
                                    continue;
                                const eIdx = enc.symbolIndex.get(sym);
                                if (eIdx === undefined)
                                    continue;
                                for (const x of qInts.slice(0, 3)) {
                                    if (!writtenSet.has(x.name))
                                        continue;
                                    for (const sf of writtenStateInts.slice(0, 3)) {
                                        if (stageSumCount < 48) {
                                            pushCand({
                                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || ${v}.${x.name} === s.${sf.name})`,
                                                preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${row[x.name]} ${pre.s[sf.name]}))`)),
                                                postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${row[x.name]} ${post.s[sf.name]}))`)),
                                            });
                                            stageSumCount++;
                                        }
                                        for (const ip of intParams.slice(0, 3)) {
                                            if (stageSumCount >= 48)
                                                break;
                                            pushCand({
                                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} + ${v}.${x.name} < p.${ip.name})`,
                                                preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (< (+ ${pre.s[sf.name]} ${row[x.name]}) ${pNames[ip.name]}))`)),
                                                postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (< (+ ${post.s[sf.name]} ${row[x.name]}) ${pNames[ip.name]}))`)),
                                            });
                                            pushCand({
                                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} + ${v}.${x.name} <= p.${ip.name})`,
                                                preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (<= (+ ${pre.s[sf.name]} ${row[x.name]}) ${pNames[ip.name]}))`)),
                                                postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (<= (+ ${post.s[sf.name]} ${row[x.name]}) ${pNames[ip.name]}))`)),
                                            });
                                            stageSumCount += 2;
                                        }
                                    }
                                }
                            }
                        }
                        // Dedicated mutex & stage-to-global-state budgets (not starved by famCount):
                        // 1. Non-initial enum mutex: actors.G.filter((a) => a.stage !== "idle").length <= 1
                        if (rowsPre.length >= 2 && initSym !== undefined && initIdx !== undefined) {
                            const nonInitPre = `(+ ${rowsPre.map((row) => `(ite (not (= ${row[e.name]} ${smtInt(initIdx)})) 1 0)`).join(" ")})`;
                            const nonInitPost = `(+ ${rowsPost.map((row) => `(ite (not (= ${row[e.name]} ${smtInt(initIdx)})) 1 0)`).join(" ")})`;
                            pushCand({
                                label: `${prefix}.${name}.filter((${v}) => ${v}.${e.name} !== ${JSON.stringify(initSym)}).length <= 1`,
                                preExpr: `(<= ${nonInitPre} 1)`,
                                postExpr: `(<= ${nonInitPost} 1)`,
                            });
                        }
                        let stageGlobalCount = 0;
                        for (const sym of (e.enumValues ?? []).slice(0, 6)) {
                            const eIdx = enc.symbolIndex.get(sym);
                            if (eIdx === undefined)
                                continue;
                            if (rowsPre.length >= 2 && sym !== initSym) {
                                const countPre = `(+ ${rowsPre.map((row) => `(ite (= ${row[e.name]} ${smtInt(eIdx)}) 1 0)`).join(" ")})`;
                                const countPost = `(+ ${rowsPost.map((row) => `(ite (= ${row[e.name]} ${smtInt(eIdx)}) 1 0)`).join(" ")})`;
                                pushCand({
                                    label: `${prefix}.${name}.filter((${v}) => ${v}.${e.name} === ${JSON.stringify(sym)}).length <= 1`,
                                    preExpr: `(<= ${countPre} 1)`,
                                    postExpr: `(<= ${countPost} 1)`,
                                });
                            }
                            if (sym !== initSym) {
                                for (const sf of writtenStateInts.slice(0, 3)) {
                                    if (stageGlobalCount >= 64)
                                        break;
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} === 0)`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${pre.s[sf.name]} 0))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${post.s[sf.name]} 0))`)),
                                    });
                                    stageGlobalCount++;
                                }
                            }
                            for (const sf of globalEnums.slice(0, 3)) {
                                const gVals = sf.kind === "state" ? flow.states : (sf.enumValues ?? []);
                                for (const gSym of gVals.slice(0, 5)) {
                                    const gIdx = enc.symbolIndex.get(gSym);
                                    if (gIdx === undefined || stageGlobalCount >= 64)
                                        continue;
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} === ${JSON.stringify(gSym)})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${pre.s[sf.name]} ${smtInt(gIdx)}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${post.s[sf.name]} ${smtInt(gIdx)}))`)),
                                    });
                                    if (sym !== initSym) {
                                        pushCand({
                                            label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} !== ${JSON.stringify(gSym)})`,
                                            preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (not (= ${pre.s[sf.name]} ${smtInt(gIdx)})))`)),
                                            postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (not (= ${post.s[sf.name]} ${smtInt(gIdx)})))`)),
                                        });
                                        stageGlobalCount++;
                                    }
                                    stageGlobalCount++;
                                }
                            }
                        }
                    }
                };
                for (const r of flow.records)
                    emitFullQuantified("records", r.name, r.fields, pre.records[r.name], post.records[r.name], writtenRec.get(r.name));
                for (const g of flow.actors)
                    emitFullQuantified("actors", g.name, g.fields, pre.actors[g.name], post.actors[g.name], writtenActor.get(g.name));
                // Full-grammar actor-to-record FK dereference: actors.G.every((a) => a.e !== symA || records.R[a.fk].eB === symB)
                if (flow.actors.length > 0 && flow.records.length > 0) {
                    let actorFkFull = 0;
                    const fkLookupAF = (fkVar, rowsB, fName) => {
                        let expr = rowsB[rowsB.length - 1][fName];
                        for (let idx = rowsB.length - 2; idx >= 0; idx--) {
                            expr = `(ite (= ${fkVar} ${idx}) ${rowsB[idx][fName]} ${expr})`;
                        }
                        return expr;
                    };
                    for (const gA of flow.actors) {
                        const rowsPreA = pre.actors[gA.name];
                        const rowsPostA = post.actors[gA.name];
                        const aWritten = writtenActor.get(gA.name) ?? new Set();
                        const aEnums = gA.fields.filter((f) => f.kind === "enum" && aWritten.has(f.name)).slice(0, 2);
                        const aFks = gA.fields.filter((f) => f.kind === "int").slice(0, 2);
                        for (const rB of flow.records) {
                            const rowsPreB = pre.records[rB.name];
                            const rowsPostB = post.records[rB.name];
                            const bWritten = writtenRec.get(rB.name) ?? new Set();
                            const bEnums = rB.fields.filter((f) => f.kind === "enum" && bWritten.has(f.name)).slice(0, 2);
                            const bBools = rB.fields.filter((f) => f.kind === "bool" && bWritten.has(f.name)).slice(0, 2);
                            const bInts = rB.fields.filter((f) => f.kind === "int" && bWritten.has(f.name)).slice(0, 2);
                            for (const fk of aFks) {
                                for (const eA of aEnums) {
                                    const initSymA = typeof eA.initialLiteral === "string" ? eA.initialLiteral : undefined;
                                    for (const symA of (eA.enumValues ?? []).slice(0, 5)) {
                                        if (symA === initSymA)
                                            continue;
                                        const eAIdx = enc.symbolIndex.get(symA);
                                        if (eAIdx === undefined)
                                            continue;
                                        // Sentinel FK in-range [0, rB.count) when actor is in active stage: actors.G.every((a) => a.stage !== sym || (a.fk >= 0 && a.fk < N))
                                        if (fk.initialLiteral === -1 && actorFkFull < 56) {
                                            pushCand({
                                                label: `actors.${gA.name}.every((a) => a.${eA.name} !== ${JSON.stringify(symA)} || (a.${fk.name} >= 0 && a.${fk.name} < ${rB.count}))`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (and (>= ${rw[fk.name]} 0) (< ${rw[fk.name]} ${smtInt(rB.count)})))`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (and (>= ${rw[fk.name]} 0) (< ${rw[fk.name]} ${smtInt(rB.count)})))`)),
                                            });
                                            actorFkFull++;
                                        }
                                        // Per-record actor-ownership conservation: records.R.every((r, i) => r.cnt + actors.G.filter(a => a.stage === sym && a.fk === i).length <= 1)
                                        for (const xB of bInts) {
                                            if (actorFkFull >= 56)
                                                break;
                                            const inFlightPre = (i) => `(+ ${rowsPreA.map((rw) => `(ite (and (= ${rw[eA.name]} ${smtInt(eAIdx)}) (= ${rw[fk.name]} ${smtInt(i)})) 1 0)`).join(" ")})`;
                                            const inFlightPost = (i) => `(+ ${rowsPostA.map((rw) => `(ite (and (= ${rw[eA.name]} ${smtInt(eAIdx)}) (= ${rw[fk.name]} ${smtInt(i)})) 1 0)`).join(" ")})`;
                                            pushCand({
                                                label: `records.${rB.name}.every((r, i) => r.${xB.name} + actors.${gA.name}.filter((a) => a.${eA.name} === ${JSON.stringify(symA)} && a.${fk.name} === i).length <= 1)`,
                                                preExpr: smtAnd(rowsPreB.map((rb, i) => `(<= (+ ${rb[xB.name]} ${inFlightPre(i)}) 1)`)),
                                                postExpr: smtAnd(rowsPostB.map((rb, i) => `(<= (+ ${rb[xB.name]} ${inFlightPost(i)}) 1)`)),
                                            });
                                            actorFkFull++;
                                        }
                                        for (const eB of bEnums) {
                                            for (const symB of (eB.enumValues ?? []).slice(0, 5)) {
                                                const sBIdx = enc.symbolIndex.get(symB);
                                                if (sBIdx === undefined || actorFkFull >= 56)
                                                    continue;
                                                pushCand({
                                                    label: `actors.${gA.name}.every((a) => a.${eA.name} !== ${JSON.stringify(symA)} || records.${rB.name}[a.${fk.name}].${eB.name} === ${JSON.stringify(symB)})`,
                                                    preExpr: smtAnd(rowsPreA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (= ${fkLookupAF(rw[fk.name], rowsPreB, eB.name)} ${smtInt(sBIdx)}))`)),
                                                    postExpr: smtAnd(rowsPostA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (= ${fkLookupAF(rw[fk.name], rowsPostB, eB.name)} ${smtInt(sBIdx)}))`)),
                                                });
                                                actorFkFull++;
                                            }
                                        }
                                        for (const bB of bBools) {
                                            if (actorFkFull >= 40)
                                                break;
                                            pushCand({
                                                label: `actors.${gA.name}.every((a) => a.${eA.name} !== ${JSON.stringify(symA)} || records.${rB.name}[a.${fk.name}].${bB.name})`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) ${fkLookupAF(rw[fk.name], rowsPreB, bB.name)})`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) ${fkLookupAF(rw[fk.name], rowsPostB, bB.name)})`)),
                                            });
                                            actorFkFull++;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // Cross-table & self-referential foreign-key quantified templates
                const fkLookup = (idxVar, bRows, bField) => {
                    let expr = bRows[bRows.length - 1][bField];
                    for (let j = bRows.length - 2; j >= 0; j--) {
                        expr = `(ite (= ${idxVar} ${smtInt(j)}) ${bRows[j][bField]} ${expr})`;
                    }
                    return expr;
                };
                let fkFullCount = 0;
                let boolFkCount = 0;
                let enumFkCount = 0;
                for (const rA of flow.records) {
                    const rowsPreA = pre.records[rA.name];
                    const rowsPostA = post.records[rA.name];
                    const aBools = rA.fields.filter((f) => f.kind === "bool").slice(0, 4);
                    const aInts = rA.fields.filter((f) => f.kind === "int").slice(0, 3);
                    const aEnums = rA.fields.filter((f) => f.kind === "enum").slice(0, 3);
                    const aEqFields = rA.fields.filter((f) => f.kind === "int" || f.kind === "enum").slice(0, 5);
                    // Sentinel FK non-negativity guarded by row bool or row enum: records.A.every((r) => !r.b || r.fk >= 0) / (r.eA !== symA || r.fk >= 0)
                    for (const fk of aInts) {
                        if (fk.initialLiteral !== -1)
                            continue;
                        for (const b1 of aBools) {
                            if (boolFkCount >= 48)
                                break;
                            pushCand({
                                label: `records.${rA.name}.every((r) => !r.${b1.name} || r.${fk.name} >= 0)`,
                                preExpr: smtAnd(rowsPreA.map((row) => `(=> ${row[b1.name]} (>= ${row[fk.name]} 0))`)),
                                postExpr: smtAnd(rowsPostA.map((row) => `(=> ${row[b1.name]} (>= ${row[fk.name]} 0))`)),
                            });
                            boolFkCount++;
                        }
                        for (const eA of aEnums) {
                            const initSymA = typeof eA.initialLiteral === "string" ? eA.initialLiteral : undefined;
                            for (const symA of (eA.enumValues ?? []).slice(0, 5)) {
                                if (symA === initSymA || enumFkCount >= 48)
                                    continue;
                                const eAIdx = enc.symbolIndex.get(symA);
                                if (eAIdx === undefined)
                                    continue;
                                pushCand({
                                    label: `records.${rA.name}.every((r) => r.${eA.name} !== ${JSON.stringify(symA)} || r.${fk.name} >= 0)`,
                                    preExpr: smtAnd(rowsPreA.map((row) => `(=> (= ${row[eA.name]} ${smtInt(eAIdx)}) (>= ${row[fk.name]} 0))`)),
                                    postExpr: smtAnd(rowsPostA.map((row) => `(=> (= ${row[eA.name]} ${smtInt(eAIdx)}) (>= ${row[fk.name]} 0))`)),
                                });
                                enumFkCount++;
                            }
                        }
                    }
                    for (const rB of flow.records) {
                        if (rB.count === 0)
                            continue;
                        const rowsPreB = pre.records[rB.name];
                        const rowsPostB = post.records[rB.name];
                        const bBools = rB.fields.filter((f) => f.kind === "bool").slice(0, 4);
                        const bEqFields = rB.fields.filter((f) => f.kind === "int" || f.kind === "enum").slice(0, 5);
                        for (const fk of aInts) {
                            for (const xA of aEqFields) {
                                if (xA === fk || fkFullCount >= 48)
                                    continue;
                                for (const xB of bEqFields) {
                                    if (xB.kind !== xA.kind || fkFullCount >= 48)
                                        continue;
                                    pushCand({
                                        label: `records.${rA.name}.every((r) => records.${rB.name}[r.${fk.name}].${xB.name} === r.${xA.name})`,
                                        preExpr: smtAnd(rowsPreA.map((row) => `(= ${fkLookup(row[fk.name], rowsPreB, xB.name)} ${row[xA.name]})`)),
                                        postExpr: smtAnd(rowsPostA.map((row) => `(= ${fkLookup(row[fk.name], rowsPostB, xB.name)} ${row[xA.name]})`)),
                                    });
                                    pushCand({
                                        label: `records.${rA.name}.every((r) => r.${fk.name} < 0 || records.${rB.name}[r.${fk.name}].${xB.name} === r.${xA.name})`,
                                        preExpr: smtAnd(rowsPreA.map((row) => `(=> (>= ${row[fk.name]} 0) (= ${fkLookup(row[fk.name], rowsPreB, xB.name)} ${row[xA.name]}))`)),
                                        postExpr: smtAnd(rowsPostA.map((row) => `(=> (>= ${row[fk.name]} 0) (= ${fkLookup(row[fk.name], rowsPostB, xB.name)} ${row[xA.name]}))`)),
                                    });
                                    fkFullCount += 2;
                                }
                            }
                            if (rA === rB)
                                continue;
                            // Unconditional / sentinel-guarded & bool-guarded cross-table FK liveness (dedicated budget so xA===xB cannot starve it)
                            for (const b2 of bBools) {
                                if (boolFkCount < 48) {
                                    pushCand({
                                        label: `records.${rA.name}.every((r) => r.${fk.name} < 0 || records.${rB.name}[r.${fk.name}].${b2.name})`,
                                        preExpr: smtAnd(rowsPreA.map((row) => `(=> (>= ${row[fk.name]} 0) ${fkLookup(row[fk.name], rowsPreB, b2.name)})`)),
                                        postExpr: smtAnd(rowsPostA.map((row) => `(=> (>= ${row[fk.name]} 0) ${fkLookup(row[fk.name], rowsPostB, b2.name)})`)),
                                    });
                                    boolFkCount++;
                                }
                            }
                            for (const b1 of aBools) {
                                for (const b2 of bBools) {
                                    if (boolFkCount >= 48)
                                        break;
                                    pushCand({
                                        label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${b2.name})`,
                                        preExpr: smtAnd(rowsPreA.map((row) => `(=> ${row[b1.name]} ${fkLookup(row[fk.name], rowsPreB, b2.name)})`)),
                                        postExpr: smtAnd(rowsPostA.map((row) => `(=> ${row[b1.name]} ${fkLookup(row[fk.name], rowsPostB, b2.name)})`)),
                                    });
                                    pushCand({
                                        label: `records.${rA.name}.every((r) => !r.${b1.name} || !records.${rB.name}[r.${fk.name}].${b2.name})`,
                                        preExpr: smtAnd(rowsPreA.map((row) => `(=> ${row[b1.name]} (not ${fkLookup(row[fk.name], rowsPreB, b2.name)}))`)),
                                        postExpr: smtAnd(rowsPostA.map((row) => `(=> ${row[b1.name]} (not ${fkLookup(row[fk.name], rowsPostB, b2.name)}))`)),
                                    });
                                    boolFkCount += 2;
                                }
                            }
                            // Enum-guarded cross-table FK liveness: records.A.every((r) => r.eA !== symA || (!)?records.B[r.fk].b2)
                            for (const eA of aEnums) {
                                const initSymA = typeof eA.initialLiteral === "string" ? eA.initialLiteral : undefined;
                                for (const symA of (eA.enumValues ?? []).slice(0, 5)) {
                                    if (symA === initSymA)
                                        continue;
                                    const eAIdx = enc.symbolIndex.get(symA);
                                    if (eAIdx === undefined)
                                        continue;
                                    for (const b2 of bBools) {
                                        if (enumFkCount >= 48)
                                            break;
                                        pushCand({
                                            label: `records.${rA.name}.every((r) => r.${eA.name} !== ${JSON.stringify(symA)} || records.${rB.name}[r.${fk.name}].${b2.name})`,
                                            preExpr: smtAnd(rowsPreA.map((row) => `(=> (= ${row[eA.name]} ${smtInt(eAIdx)}) ${fkLookup(row[fk.name], rowsPreB, b2.name)})`)),
                                            postExpr: smtAnd(rowsPostA.map((row) => `(=> (= ${row[eA.name]} ${smtInt(eAIdx)}) ${fkLookup(row[fk.name], rowsPostB, b2.name)})`)),
                                        });
                                        pushCand({
                                            label: `records.${rA.name}.every((r) => r.${eA.name} !== ${JSON.stringify(symA)} || !records.${rB.name}[r.${fk.name}].${b2.name})`,
                                            preExpr: smtAnd(rowsPreA.map((row) => `(=> (= ${row[eA.name]} ${smtInt(eAIdx)}) (not ${fkLookup(row[fk.name], rowsPreB, b2.name)}))`)),
                                            postExpr: smtAnd(rowsPostA.map((row) => `(=> (= ${row[eA.name]} ${smtInt(eAIdx)}) (not ${fkLookup(row[fk.name], rowsPostB, b2.name)}))`)),
                                        });
                                        enumFkCount += 2;
                                    }
                                }
                            }
                            // Bool-guarded cross-table FK enum constraint: records.A.every((r) => !r.b1 || records.B[r.fk].eB !== symB)
                            const bEnums = rB.fields.filter((f) => f.kind === "enum").slice(0, 2);
                            let fkEnumCount = 0;
                            for (const b1 of aBools) {
                                for (const eB of bEnums) {
                                    for (const symB of (eB.enumValues ?? []).slice(0, 5)) {
                                        const sBIdx = enc.symbolIndex.get(symB);
                                        if (sBIdx === undefined || fkEnumCount >= 48)
                                            continue;
                                        pushCand({
                                            label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${eB.name} !== ${JSON.stringify(symB)})`,
                                            preExpr: smtAnd(rowsPreA.map((row) => `(=> ${row[b1.name]} (not (= ${fkLookup(row[fk.name], rowsPreB, eB.name)} ${smtInt(sBIdx)})))`)),
                                            postExpr: smtAnd(rowsPostA.map((row) => `(=> ${row[b1.name]} (not (= ${fkLookup(row[fk.name], rowsPostB, eB.name)} ${smtInt(sBIdx)})))`)),
                                        });
                                        pushCand({
                                            label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${eB.name} === ${JSON.stringify(symB)})`,
                                            preExpr: smtAnd(rowsPreA.map((row) => `(=> ${row[b1.name]} (= ${fkLookup(row[fk.name], rowsPreB, eB.name)} ${smtInt(sBIdx)}))`)),
                                            postExpr: smtAnd(rowsPostA.map((row) => `(=> ${row[b1.name]} (= ${fkLookup(row[fk.name], rowsPostB, eB.name)} ${smtInt(sBIdx)}))`)),
                                        });
                                        fkEnumCount += 2;
                                    }
                                }
                            }
                        }
                    }
                }
                // Cross-record dynamic-pointer ownership equality: records.A.every((r, i) => !r.flag || records.B[s.ptr].owner === i)
                if (flow.records.length >= 2) {
                    let dynOwnerCount = 0;
                    const ptrStateInts = flow.fields.filter((sf) => sf.kind === "int" && writtenState.has(sf.name) && sf.initialLiteral !== -1).slice(0, 3);
                    for (const sPtr of ptrStateInts) {
                        for (const rB of flow.records) {
                            if (rB.count === 0)
                                continue;
                            const rowsPreB = pre.records[rB.name];
                            const rowsPostB = post.records[rB.name];
                            const bOwnerInts = rB.fields.filter((f) => f.kind === "int" && f.initialLiteral !== -1).slice(0, 2);
                            for (const fOwner of bOwnerInts) {
                                for (const rA of flow.records) {
                                    if (rA === rB || rA.count === 0)
                                        continue;
                                    const rowsPreA = pre.records[rA.name];
                                    const rowsPostA = post.records[rA.name];
                                    const aBools2 = rA.fields.filter((f) => f.kind === "bool").slice(0, 2);
                                    for (const b1 of aBools2) {
                                        if (dynOwnerCount >= 32)
                                            break;
                                        pushCand({
                                            label: `records.${rA.name}.every((r, i) => !r.${b1.name} || records.${rB.name}[s.${sPtr.name}].${fOwner.name} === i)`,
                                            preExpr: smtAnd(rowsPreA.map((row, i) => `(=> ${row[b1.name]} (= ${fkLookup(pre.s[sPtr.name], rowsPreB, fOwner.name)} ${smtInt(i)}))`)),
                                            postExpr: smtAnd(rowsPostA.map((row, i) => `(=> ${row[b1.name]} (= ${fkLookup(post.s[sPtr.name], rowsPostB, fOwner.name)} ${smtInt(i)}))`)),
                                        });
                                        dynOwnerCount++;
                                    }
                                }
                            }
                        }
                    }
                }
                let scalarFullCount = 0;
                const fBools = bools.slice(0, 16);
                const fEnums = enums.slice(0, 6);
                const fInts = ints.slice(0, 6);
                for (const a of fBools) {
                    if (scalarFullCount >= 240)
                        break;
                    pushCand({ label: `!${a.label}`, preExpr: `(not ${a.preVar})`, postExpr: `(not ${a.postVar})` });
                    pushCand({ label: a.label, preExpr: a.preVar, postExpr: a.postVar });
                    scalarFullCount += 2;
                    const orderedB = [...fBools.filter((b) => b.owner === a.owner), ...fBools.filter((b) => b.owner !== a.owner)];
                    for (const b of orderedB) {
                        if (a === b || scalarFullCount >= 210)
                            continue;
                        pushCand({ label: `!${a.label} || ${b.label}`, preExpr: `(=> ${a.preVar} ${b.preVar})`, postExpr: `(=> ${a.postVar} ${b.postVar})` });
                        scalarFullCount++;
                        if (a.label < b.label && scalarFullCount < 210) {
                            pushCand({ label: `!${a.label} || !${b.label}`, preExpr: `(=> ${a.preVar} (not ${b.preVar}))`, postExpr: `(=> ${a.postVar} (not ${b.postVar}))` });
                            pushCand({ label: `${a.label} || ${b.label}`, preExpr: `(or ${a.preVar} ${b.preVar})`, postExpr: `(or ${a.postVar} ${b.postVar})` });
                            scalarFullCount += 2;
                        }
                    }
                }
                for (const e of fEnums) {
                    const orderedB = [...fBools.filter((fl) => fl.owner === e.owner), ...fBools.filter((fl) => fl.owner !== e.owner)];
                    const orderedI = [...fInts.filter((x) => x.owner === e.owner), ...fInts.filter((x) => x.owner !== e.owner)];
                    for (const sym of (e.enumValues ?? []).slice(0, 6)) {
                        const sIdx = enc.symbolIndex.get(sym);
                        if (sIdx === undefined)
                            continue;
                        const eqPre = `(= ${e.preVar} ${smtInt(sIdx)})`;
                        const eqPost = `(= ${e.postVar} ${smtInt(sIdx)})`;
                        for (const fl of orderedB) {
                            if (scalarFullCount >= 270)
                                break;
                            pushCand({ label: `!${fl.label} || ${e.label} !== ${JSON.stringify(sym)}`, preExpr: `(=> ${fl.preVar} (not ${eqPre}))`, postExpr: `(=> ${fl.postVar} (not ${eqPost}))` });
                            pushCand({ label: `${fl.label} || ${e.label} !== ${JSON.stringify(sym)}`, preExpr: `(=> (not ${fl.preVar}) (not ${eqPre}))`, postExpr: `(=> (not ${fl.postVar}) (not ${eqPost}))` });
                            pushCand({ label: `${e.label} !== ${JSON.stringify(sym)} || ${fl.label}`, preExpr: `(=> ${eqPre} ${fl.preVar})`, postExpr: `(=> ${eqPost} ${fl.postVar})` });
                            scalarFullCount += 3;
                        }
                        for (const x of orderedI) {
                            if (scalarFullCount >= 310)
                                break;
                            pushCand({ label: `${e.label} !== ${JSON.stringify(sym)} || ${x.label} === 0`, preExpr: `(=> ${eqPre} (= ${x.preVar} 0))`, postExpr: `(=> ${eqPost} (= ${x.postVar} 0))` });
                            pushCand({ label: `${x.label} === 0 || ${e.label} === ${JSON.stringify(sym)}`, preExpr: `(=> (not (= ${x.preVar} 0)) ${eqPre})`, postExpr: `(=> (not (= ${x.postVar} 0)) ${eqPost})` });
                            scalarFullCount += 2;
                        }
                        for (const e2 of fEnums) {
                            if (e2 === e || e2.owner !== e.owner || scalarFullCount >= 330)
                                continue;
                            for (const sym2 of (e2.enumValues ?? []).slice(0, 5)) {
                                const s2Idx = enc.symbolIndex.get(sym2);
                                if (s2Idx === undefined || scalarFullCount >= 330)
                                    continue;
                                pushCand({
                                    label: `${e.label} !== ${JSON.stringify(sym)} || ${e2.label} === ${JSON.stringify(sym2)}`,
                                    preExpr: `(=> ${eqPre} (= ${e2.preVar} ${smtInt(s2Idx)}))`,
                                    postExpr: `(=> ${eqPost} (= ${e2.postVar} ${smtInt(s2Idx)}))`,
                                });
                                scalarFullCount++;
                            }
                        }
                    }
                }
                // Pairwise integer orderings (a <= b, and a < b on global state ints), unary zero-equality (a === 0), non-negativity (a >= 0), and 3-literal sentinel-lock progress
                for (const a of fInts) {
                    pushCand({ label: `${a.label} === 0`, preExpr: `(= ${a.preVar} 0)`, postExpr: `(= ${a.postVar} 0)` });
                    if (a.owner === "s") {
                        pushCand({ label: `${a.label} >= 0`, preExpr: `(>= ${a.preVar} 0)`, postExpr: `(>= ${a.postVar} 0)` });
                    }
                    for (const b of fInts) {
                        if (a === b || scalarFullCount >= 360)
                            continue;
                        pushCand({ label: `${a.label} <= ${b.label}`, preExpr: `(<= ${a.preVar} ${b.preVar})`, postExpr: `(<= ${a.postVar} ${b.postVar})` });
                        scalarFullCount++;
                        if (a.owner === "s" && b.owner === "s" && scalarFullCount < 372) {
                            pushCand({ label: `${a.label} < ${b.label}`, preExpr: `(< ${a.preVar} ${b.preVar})`, postExpr: `(< ${a.postVar} ${b.postVar})` });
                            scalarFullCount++;
                        }
                    }
                    for (let ii = 0; ii < fInts.length && scalarFullCount < 390; ii++) {
                        const b = fInts[ii];
                        if (b === a || b.owner !== a.owner)
                            continue;
                        for (let jj = ii + 1; jj < fInts.length && scalarFullCount < 390; jj++) {
                            const cc = fInts[jj];
                            if (cc === a || cc.owner !== a.owner)
                                continue;
                            pushCand({
                                label: `${a.label} === 0 || ${b.label} === ${cc.label}`,
                                preExpr: `(=> (not (= ${a.preVar} 0)) (= ${b.preVar} ${cc.preVar}))`,
                                postExpr: `(=> (not (= ${a.postVar} 0)) (= ${b.postVar} ${cc.postVar}))`,
                            });
                            scalarFullCount++;
                        }
                    }
                }
                // 3-literal sentinel-lock progress: !s.b1 || s.lockHolder !== -1 || s.b2
                {
                    let sentinelLockCount = 0;
                    const stateSentinels = flow.fields.filter((sf) => sf.kind === "int" && writtenState.has(sf.name) && sf.initialLiteral === -1).slice(0, 3);
                    const sBools6 = stateBools.slice(0, 6);
                    for (const sf of stateSentinels) {
                        for (const b1 of sBools6) {
                            for (const b2 of sBools6) {
                                if (b1 === b2 || sentinelLockCount >= 30)
                                    continue;
                                pushCand({
                                    label: `!${b1.label} || s.${sf.name} !== -1 || ${b2.label}`,
                                    preExpr: `(=> (and ${b1.preVar} (= ${pre.s[sf.name]} (- 1))) ${b2.preVar})`,
                                    postExpr: `(=> (and ${b1.postVar} (= ${post.s[sf.name]} (- 1))) ${b2.postVar})`,
                                });
                                sentinelLockCount++;
                            }
                        }
                    }
                    // Bool-guarded scalar integer orderings on global state: !s.b || s.a <= s.b (e.g., multi-credential epoch checks)
                    let boolIntFullCount = 0;
                    const sInts6 = ints.filter((x) => x.owner === "s").slice(0, 6);
                    for (const fl of sBools6) {
                        for (const a of sInts6) {
                            for (const b of sInts6) {
                                if (a === b || boolIntFullCount >= 96)
                                    continue;
                                pushCand({
                                    label: `!${fl.label} || ${a.label} <= ${b.label}`,
                                    preExpr: `(=> ${fl.preVar} (<= ${a.preVar} ${b.preVar}))`,
                                    postExpr: `(=> ${fl.postVar} (<= ${a.postVar} ${b.postVar}))`,
                                });
                                boolIntFullCount++;
                            }
                        }
                    }
                }
                if (intParams.length >= 2) {
                    for (const x of fInts) {
                        for (const fl of fBools) {
                            if (x.owner !== fl.owner || scalarFullCount >= 252)
                                continue;
                            for (const pa of intParams.slice(0, 4)) {
                                for (const pc of intParams.slice(0, 4)) {
                                    if (pa === pc || scalarFullCount >= 252)
                                        continue;
                                    pushCand({
                                        label: `${x.label} === (${fl.label} ? p.${pa.name} - p.${pc.name} : p.${pa.name})`,
                                        preExpr: `(= ${x.preVar} (ite ${fl.preVar} (- ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                        postExpr: `(= ${x.postVar} (ite ${fl.postVar} (- ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                    });
                                    pushCand({
                                        label: `${x.label} === (${fl.label} ? p.${pa.name} + p.${pc.name} : p.${pa.name})`,
                                        preExpr: `(= ${x.preVar} (ite ${fl.preVar} (+ ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                        postExpr: `(= ${x.postVar} (ite ${fl.postVar} (+ ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                    });
                                    scalarFullCount += 2;
                                }
                            }
                        }
                    }
                }
                for (const fl of fBools) {
                    for (const bp of boolParams) {
                        if (scalarFullCount >= 285)
                            break;
                        pushCand({ label: `!${fl.label} || p.${bp.name}`, preExpr: `(=> ${fl.preVar} ${pNames[bp.name]})`, postExpr: `(=> ${fl.postVar} ${pNames[bp.name]})` });
                        pushCand({ label: `!${fl.label} || !p.${bp.name}`, preExpr: `(=> ${fl.preVar} (not ${pNames[bp.name]}))`, postExpr: `(=> ${fl.postVar} (not ${pNames[bp.name]}))` });
                        pushCand({ label: `${fl.label} || p.${bp.name}`, preExpr: `(=> (not ${fl.preVar}) ${pNames[bp.name]})`, postExpr: `(=> (not ${fl.postVar}) ${pNames[bp.name]})` });
                        scalarFullCount += 3;
                        for (const fl2 of fBools) {
                            if (fl2 === fl || fl2.owner !== fl.owner || scalarFullCount >= 285)
                                continue;
                            pushCand({
                                label: `!p.${bp.name} || !${fl.label} || ${fl2.label}`,
                                preExpr: `(=> (and ${pNames[bp.name]} ${fl.preVar}) ${fl2.preVar})`,
                                postExpr: `(=> (and ${pNames[bp.name]} ${fl.postVar}) ${fl2.postVar})`,
                            });
                            pushCand({
                                label: `p.${bp.name} || !${fl.label} || ${fl2.label}`,
                                preExpr: `(=> (and (not ${pNames[bp.name]}) ${fl.preVar}) ${fl2.preVar})`,
                                postExpr: `(=> (and (not ${pNames[bp.name]}) ${fl.postVar}) ${fl2.postVar})`,
                            });
                            scalarFullCount += 2;
                        }
                    }
                    for (const x of fInts) {
                        if (scalarFullCount >= 310)
                            break;
                        pushCand({ label: `${fl.label} || ${x.label} === 0`, preExpr: `(=> (not ${fl.preVar}) (= ${x.preVar} 0))`, postExpr: `(=> (not ${fl.postVar}) (= ${x.postVar} 0))` });
                        pushCand({ label: `!${fl.label} || ${x.label} === 0`, preExpr: `(=> ${fl.preVar} (= ${x.preVar} 0))`, postExpr: `(=> ${fl.postVar} (= ${x.postVar} 0))` });
                        pushCand({ label: `${fl.label} || ${x.label} >= 1`, preExpr: `(=> (not ${fl.preVar}) (>= ${x.preVar} 1))`, postExpr: `(=> (not ${fl.postVar}) (>= ${x.postVar} 1))` });
                        pushCand({ label: `!${fl.label} || ${x.label} >= 1`, preExpr: `(=> ${fl.preVar} (>= ${x.preVar} 1))`, postExpr: `(=> ${fl.postVar} (>= ${x.postVar} 1))` });
                        scalarFullCount += 4;
                    }
                }
            }
            else {
                const witnessVals = beforeVals;
                // Family 0: Universally quantified per-table / per-actor templates (records.T.every(...) / actors.G.every(...))
                famCount = 0;
                const emitQuantifiedForGroup = (prefix, name, fields, rowsPre, rowsPost, writtenSet) => {
                    if (!writtenSet || rowsPre.length === 0)
                        return;
                    const v = prefix === "records" ? "r" : "a";
                    const qBools = fields.filter((f) => f.kind === "bool");
                    const qInts = fields.filter((f) => f.kind === "int");
                    const qEnums = fields.filter((f) => f.kind === "enum");
                    const addQ = (bodyLabel, rowPreFn, rowPostFn) => {
                        if (famCount >= 64)
                            return;
                        pushCand({
                            label: `${prefix}.${name}.every((${v}) => ${bodyLabel})`,
                            preExpr: smtAnd(rowsPre.map(rowPreFn)),
                            postExpr: smtAnd(rowsPost.map(rowPostFn)),
                        });
                        famCount++;
                    };
                    for (const b1 of qBools) {
                        if (writtenSet.has(b1.name)) {
                            addQ(`!${v}.${b1.name}`, (row) => `(not ${row[b1.name]})`, (row) => `(not ${row[b1.name]})`);
                            addQ(`${v}.${b1.name}`, (row) => row[b1.name], (row) => row[b1.name]);
                        }
                        for (const b2 of qBools) {
                            if (b1 === b2 || (!writtenSet.has(b1.name) && !writtenSet.has(b2.name)))
                                continue;
                            const hasTF = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && witnessVals.get(row[b2.name]) === "false");
                            if (hasTF) {
                                addQ(`!${v}.${b1.name} || ${v}.${b2.name}`, (row) => `(=> ${row[b1.name]} ${row[b2.name]})`, (row) => `(=> ${row[b1.name]} ${row[b2.name]})`);
                                for (const e of qEnums) {
                                    const syms = new Set();
                                    for (const row of rowsPre) {
                                        if (witnessVals.get(row[b1.name]) === "true" && witnessVals.get(row[b2.name]) === "false") {
                                            const eIdx = parseSmtInt(witnessVals.get(row[e.name]) ?? "-1");
                                            if (eIdx >= 0)
                                                syms.add(eIdx);
                                        }
                                    }
                                    for (const eIdx of syms) {
                                        const sym = enc.symbolTable[eIdx];
                                        if (sym !== undefined) {
                                            addQ(`${v}.${e.name} !== ${JSON.stringify(sym)} || !${v}.${b1.name} || ${v}.${b2.name}`, (row) => `(=> (and (= ${row[e.name]} ${smtInt(eIdx)}) ${row[b1.name]}) ${row[b2.name]})`, (row) => `(=> (and (= ${row[e.name]} ${smtInt(eIdx)}) ${row[b1.name]}) ${row[b2.name]})`);
                                        }
                                    }
                                }
                            }
                            if (b1.name < b2.name) {
                                const hasTT = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && witnessVals.get(row[b2.name]) === "true");
                                if (hasTT)
                                    addQ(`!${v}.${b1.name} || !${v}.${b2.name}`, (row) => `(=> ${row[b1.name]} (not ${row[b2.name]}))`, (row) => `(=> ${row[b1.name]} (not ${row[b2.name]}))`);
                            }
                        }
                        for (const x of qInts) {
                            if (!writtenSet.has(b1.name) && !writtenSet.has(x.name))
                                continue;
                            const hasFNz = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "false" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") !== 0);
                            if (hasFNz)
                                addQ(`${v}.${b1.name} || ${v}.${x.name} === 0`, (row) => `(=> (not ${row[b1.name]}) (= ${row[x.name]} 0))`, (row) => `(=> (not ${row[b1.name]}) (= ${row[x.name]} 0))`);
                            const hasTNz = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") !== 0);
                            if (hasTNz)
                                addQ(`!${v}.${b1.name} || ${v}.${x.name} === 0`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} 0))`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} 0))`);
                            const hasFLe0 = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "false" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") < 1);
                            if (hasFLe0)
                                addQ(`${v}.${b1.name} || ${v}.${x.name} >= 1`, (row) => `(=> (not ${row[b1.name]}) (>= ${row[x.name]} 1))`, (row) => `(=> (not ${row[b1.name]}) (>= ${row[x.name]} 1))`);
                            const hasTLe0 = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") < 1);
                            if (hasTLe0)
                                addQ(`!${v}.${b1.name} || ${v}.${x.name} >= 1`, (row) => `(=> ${row[b1.name]} (>= ${row[x.name]} 1))`, (row) => `(=> ${row[b1.name]} (>= ${row[x.name]} 1))`);
                            for (const y of qInts) {
                                if (x.name >= y.name)
                                    continue;
                                const hasTNeq = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") !== parseSmtInt(witnessVals.get(row[y.name]) ?? "0"));
                                if (hasTNeq) {
                                    addQ(`!${v}.${b1.name} || ${v}.${x.name} === ${v}.${y.name}`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} ${row[y.name]}))`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} ${row[y.name]}))`);
                                }
                            }
                            for (const ip of intParams.slice(0, 3)) {
                                const pv = parseSmtInt(witnessVals.get(pNames[ip.name]) ?? "0");
                                if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") !== pv)) {
                                    addQ(`!${v}.${b1.name} || ${v}.${x.name} === p.${ip.name}`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} ${pNames[ip.name]}))`, (row) => `(=> ${row[b1.name]} (= ${row[x.name]} ${pNames[ip.name]}))`);
                                }
                                if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") > pv)) {
                                    addQ(`!${v}.${b1.name} || ${v}.${x.name} <= p.${ip.name}`, (row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${pNames[ip.name]}))`, (row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${pNames[ip.name]}))`);
                                }
                            }
                            // Record-bool-guarded record-int vs global-int inequalities (witness-directed)
                            let rgWitCount = 0;
                            for (const sf of flow.fields) {
                                if (sf.kind !== "int" || (!writtenSet.has(b1.name) && !writtenSet.has(x.name) && !writtenState.has(sf.name)) || rgWitCount >= 32)
                                    continue;
                                const sv = parseSmtInt(witnessVals.get(pre.s[sf.name]) ?? "0");
                                if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") < sv)) {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} >= s.${sf.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (>= ${row[x.name]} ${pre.s[sf.name]}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (>= ${row[x.name]} ${post.s[sf.name]}))`)),
                                    });
                                    rgWitCount++;
                                }
                                if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") >= sv)) {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} < s.${sf.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (< ${row[x.name]} ${pre.s[sf.name]}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (< ${row[x.name]} ${post.s[sf.name]}))`)),
                                    });
                                    rgWitCount++;
                                }
                                if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") > sv)) {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} <= s.${sf.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${pre.s[sf.name]}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (<= ${row[x.name]} ${post.s[sf.name]}))`)),
                                    });
                                    rgWitCount++;
                                }
                                if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[x.name]) ?? "0") <= sv)) {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => !${v}.${b1.name} || ${v}.${x.name} > s.${sf.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> ${row[b1.name]} (> ${row[x.name]} ${pre.s[sf.name]}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> ${row[b1.name]} (> ${row[x.name]} ${post.s[sf.name]}))`)),
                                    });
                                    rgWitCount++;
                                }
                            }
                        }
                        // 3-literal mixed global-bool + record-bool Horn clauses (witness-directed)
                        let gbWitCount = 0;
                        for (const gb of stateBools.slice(0, 6)) {
                            for (const b2 of qBools) {
                                if (b2 === b1 || gbWitCount >= 24)
                                    continue;
                                const hasTF = rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && witnessVals.get(row[b2.name]) === "false");
                                if (hasTF && gb.rawVal === "true") {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => !${gb.label} || !${v}.${b1.name} || ${v}.${b2.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (and ${gb.preVar} ${row[b1.name]}) ${row[b2.name]})`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (and ${gb.postVar} ${row[b1.name]}) ${row[b2.name]})`)),
                                    });
                                    gbWitCount++;
                                }
                                else if (hasTF && gb.rawVal === "false") {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => ${gb.label} || !${v}.${b1.name} || ${v}.${b2.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (and (not ${gb.preVar}) ${row[b1.name]}) ${row[b2.name]})`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (and (not ${gb.postVar}) ${row[b1.name]}) ${row[b2.name]})`)),
                                    });
                                    gbWitCount++;
                                }
                                if (b1.name < b2.name && gb.rawVal === "true" && rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true" && witnessVals.get(row[b2.name]) === "true")) {
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => !${gb.label} || !${v}.${b1.name} || !${v}.${b2.name})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (and ${gb.preVar} ${row[b1.name]}) (not ${row[b2.name]}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (and ${gb.postVar} ${row[b1.name]}) (not ${row[b2.name]}))`)),
                                    });
                                    gbWitCount++;
                                }
                            }
                        }
                        for (const e of qEnums) {
                            if (!writtenSet.has(b1.name) && !writtenSet.has(e.name))
                                continue;
                            const seenTrueSyms = new Set();
                            const seenFalseSyms = new Set();
                            for (const row of rowsPre) {
                                const bv = witnessVals.get(row[b1.name]);
                                const eIdx = parseSmtInt(witnessVals.get(row[e.name]) ?? "-1");
                                if (bv === "true" && eIdx >= 0)
                                    seenTrueSyms.add(eIdx);
                                if (bv === "false" && eIdx >= 0)
                                    seenFalseSyms.add(eIdx);
                            }
                            for (const eIdx of seenTrueSyms) {
                                const sym = enc.symbolTable[eIdx];
                                if (sym !== undefined) {
                                    addQ(`!${v}.${b1.name} || ${v}.${e.name} !== ${JSON.stringify(sym)}`, (row) => `(=> ${row[b1.name]} (not (= ${row[e.name]} ${smtInt(eIdx)})))`, (row) => `(=> ${row[b1.name]} (not (= ${row[e.name]} ${smtInt(eIdx)})))`);
                                    for (const e2 of qEnums) {
                                        if (e2.name <= e.name)
                                            continue;
                                        const seenPairs = new Set();
                                        for (const row of rowsPre) {
                                            if (witnessVals.get(row[b1.name]) === "true" && parseSmtInt(witnessVals.get(row[e.name]) ?? "-1") === eIdx) {
                                                const e2Idx = parseSmtInt(witnessVals.get(row[e2.name]) ?? "-1");
                                                if (e2Idx >= 0)
                                                    seenPairs.add(e2Idx);
                                            }
                                        }
                                        for (const e2Idx of seenPairs) {
                                            const sym2 = enc.symbolTable[e2Idx];
                                            if (sym2 !== undefined) {
                                                addQ(`!${v}.${b1.name} || ${v}.${e.name} !== ${JSON.stringify(sym)} || ${v}.${e2.name} !== ${JSON.stringify(sym2)}`, (row) => `(=> (and ${row[b1.name]} (= ${row[e.name]} ${smtInt(eIdx)})) (not (= ${row[e2.name]} ${smtInt(e2Idx)})))`, (row) => `(=> (and ${row[b1.name]} (= ${row[e.name]} ${smtInt(eIdx)})) (not (= ${row[e2.name]} ${smtInt(e2Idx)})))`);
                                            }
                                        }
                                    }
                                }
                            }
                            for (const eIdx of seenFalseSyms) {
                                const sym = enc.symbolTable[eIdx];
                                if (sym !== undefined) {
                                    addQ(`${v}.${e.name} !== ${JSON.stringify(sym)} || ${v}.${b1.name}`, (row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) ${row[b1.name]})`, (row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) ${row[b1.name]})`);
                                }
                            }
                        }
                    }
                    for (const x of qInts) {
                        for (const y of qInts) {
                            if (x === y || (!writtenSet.has(x.name) && !writtenSet.has(y.name)))
                                continue;
                            if (x.name < y.name && rowsPre.some((row) => parseSmtInt(witnessVals.get(row[x.name]) ?? "0") !== parseSmtInt(witnessVals.get(row[y.name]) ?? "0"))) {
                                addQ(`${v}.${x.name} === ${v}.${y.name}`, (row) => `(= ${row[x.name]} ${row[y.name]})`, (row) => `(= ${row[x.name]} ${row[y.name]})`);
                            }
                            if (rowsPre.some((row) => parseSmtInt(witnessVals.get(row[x.name]) ?? "0") > parseSmtInt(witnessVals.get(row[y.name]) ?? "0"))) {
                                addQ(`${v}.${x.name} <= ${v}.${y.name}`, (row) => `(<= ${row[x.name]} ${row[y.name]})`, (row) => `(<= ${row[x.name]} ${row[y.name]})`);
                            }
                        }
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || (!writtenSet.has(x.name) && !writtenState.has(sf.name)))
                                continue;
                            const sv = parseSmtInt(witnessVals.get(pre.s[sf.name]) ?? "0");
                            if (rowsPre.some((row) => parseSmtInt(witnessVals.get(row[x.name]) ?? "0") > sv)) {
                                addQ(`${v}.${x.name} <= s.${sf.name}`, (row) => `(<= ${row[x.name]} ${pre.s[sf.name]})`, (row) => `(<= ${row[x.name]} ${post.s[sf.name]})`);
                            }
                        }
                    }
                    // Same-row quantified enum equality (r.e1 === r.e2)
                    for (const e1 of qEnums) {
                        for (const e2 of qEnums) {
                            if (e1.name >= e2.name || (!writtenSet.has(e1.name) && !writtenSet.has(e2.name)))
                                continue;
                            if (rowsPre.some((row) => parseSmtInt(witnessVals.get(row[e1.name]) ?? "-1") !== parseSmtInt(witnessVals.get(row[e2.name]) ?? "-2"))) {
                                addQ(`${v}.${e1.name} === ${v}.${e2.name}`, (row) => `(= ${row[e1.name]} ${row[e2.name]})`, (row) => `(= ${row[e1.name]} ${row[e2.name]})`);
                            }
                        }
                    }
                    // Enum cardinality (<= 1) and mixed quantified-to-global enum implication
                    const globalEnumsW = flow.fields.filter((sf) => writtenState.has(sf.name) && (sf.kind === "enum" || (sf.kind === "state" && flow.states.length > 1)));
                    for (const sf of globalEnumsW.slice(0, 3)) {
                        const wVal = parseSmtInt(witnessVals.get(pre.s[sf.name]) ?? "-1");
                        const gSym = wVal >= 0 ? enc.symbolTable[wVal] : undefined;
                        if (gSym === undefined)
                            continue;
                        for (const b1 of qBools) {
                            if (famCount >= 92)
                                break;
                            if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "false")) {
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => s.${sf.name} !== ${JSON.stringify(gSym)} || ${v}.${b1.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${pre.s[sf.name]} ${smtInt(wVal)}) ${row[b1.name]})`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${post.s[sf.name]} ${smtInt(wVal)}) ${row[b1.name]})`)),
                                });
                                famCount++;
                            }
                            if (rowsPre.some((row) => witnessVals.get(row[b1.name]) === "true")) {
                                pushCand({
                                    label: `${prefix}.${name}.every((${v}) => s.${sf.name} !== ${JSON.stringify(gSym)} || !${v}.${b1.name})`,
                                    preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${pre.s[sf.name]} ${smtInt(wVal)}) (not ${row[b1.name]}))`)),
                                    postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${post.s[sf.name]} ${smtInt(wVal)}) (not ${row[b1.name]}))`)),
                                });
                                famCount++;
                            }
                        }
                    }
                    // Global counter equals boolean-filtered row/actor count: s.x === records.T.filter(r => r.b).length
                    for (const b1 of qBools) {
                        if (!writtenSet.has(b1.name))
                            continue;
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || !writtenState.has(sf.name) || famCount >= 146)
                                continue;
                            const cntTPre = `(+ ${rowsPre.map((row) => `(ite ${row[b1.name]} 1 0)`).join(" ")})`;
                            const cntTPost = `(+ ${rowsPost.map((row) => `(ite ${row[b1.name]} 1 0)`).join(" ")})`;
                            pushCand({
                                label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => ${v}.${b1.name}).length`,
                                preExpr: `(= ${pre.s[sf.name]} ${cntTPre})`,
                                postExpr: `(= ${post.s[sf.name]} ${cntTPost})`,
                            });
                            const cntFPre = `(+ ${rowsPre.map((row) => `(ite ${row[b1.name]} 0 1)`).join(" ")})`;
                            const cntFPost = `(+ ${rowsPost.map((row) => `(ite ${row[b1.name]} 0 1)`).join(" ")})`;
                            pushCand({
                                label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => !${v}.${b1.name}).length`,
                                preExpr: `(= ${pre.s[sf.name]} ${cntFPre})`,
                                postExpr: `(= ${post.s[sf.name]} ${cntFPost})`,
                            });
                            famCount += 2;
                        }
                    }
                    // Global counter equals non-sentinel int-filtered row count: s.x === records.T.filter(r => r.y >= 0).length (when y init is -1)
                    for (const qx of qInts) {
                        if (!writtenSet.has(qx.name) || qx.initialLiteral !== -1)
                            continue;
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || !writtenState.has(sf.name) || famCount >= 150)
                                continue;
                            const cntGePre = `(+ ${rowsPre.map((row) => `(ite (>= ${row[qx.name]} 0) 1 0)`).join(" ")})`;
                            const cntGePost = `(+ ${rowsPost.map((row) => `(ite (>= ${row[qx.name]} 0) 1 0)`).join(" ")})`;
                            pushCand({
                                label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => ${v}.${qx.name} >= 0).length`,
                                preExpr: `(= ${pre.s[sf.name]} ${cntGePre})`,
                                postExpr: `(= ${post.s[sf.name]} ${cntGePost})`,
                            });
                            famCount++;
                        }
                    }
                    for (const e of qEnums) {
                        if (!writtenSet.has(e.name))
                            continue;
                        const initSym0 = typeof e.initialLiteral === "string" ? e.initialLiteral : undefined;
                        const initIdx0 = initSym0 !== undefined ? enc.symbolIndex.get(initSym0) : undefined;
                        if (initSym0 !== undefined && initIdx0 !== undefined) {
                            pushCand({
                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(initSym0)})`,
                                preExpr: smtAnd(rowsPre.map((row) => `(= ${row[e.name]} ${smtInt(initIdx0)})`)),
                                postExpr: smtAnd(rowsPost.map((row) => `(= ${row[e.name]} ${smtInt(initIdx0)})`)),
                            });
                        }
                        // Global counter equals filtered row/actor count: s.x === actors.G.filter(a => a.e === sym).length
                        for (const sf of flow.fields) {
                            if (sf.kind !== "int" || !writtenState.has(sf.name))
                                continue;
                            for (const sym of (e.enumValues ?? []).slice(0, 5)) {
                                const sIdx = enc.symbolIndex.get(sym);
                                if (sIdx === undefined || famCount >= 142)
                                    continue;
                                const countPre = `(+ ${rowsPre.map((row) => `(ite (= ${row[e.name]} ${smtInt(sIdx)}) 1 0)`).join(" ")})`;
                                const countPost = `(+ ${rowsPost.map((row) => `(ite (= ${row[e.name]} ${smtInt(sIdx)}) 1 0)`).join(" ")})`;
                                pushCand({
                                    label: `s.${sf.name} === ${prefix}.${name}.filter((${v}) => ${v}.${e.name} === ${JSON.stringify(sym)}).length`,
                                    preExpr: `(= ${pre.s[sf.name]} ${countPre})`,
                                    postExpr: `(= ${post.s[sf.name]} ${countPost})`,
                                });
                                famCount++;
                            }
                        }
                        // Per-row enum-to-counter-zero: r.e === sym || r.x === 0 and r.e !== sym || r.x === 0
                        for (const x of qInts) {
                            if (!writtenSet.has(x.name))
                                continue;
                            const nonZeroRows = rowsPre.filter((row) => parseSmtInt(witnessVals.get(row[x.name]) ?? "0") !== 0);
                            if (nonZeroRows.length === 0)
                                continue;
                            const nzEnumIdxs = new Set(nonZeroRows.map((row) => parseSmtInt(witnessVals.get(row[e.name]) ?? "-1")));
                            for (const sym of (e.enumValues ?? []).slice(0, 5)) {
                                const sIdx = enc.symbolIndex.get(sym);
                                if (sIdx === undefined || famCount >= 104)
                                    continue;
                                if (nzEnumIdxs.has(sIdx)) {
                                    addQ(`${v}.${e.name} !== ${JSON.stringify(sym)} || ${v}.${x.name} === 0`, (row) => `(=> (= ${row[e.name]} ${smtInt(sIdx)}) (= ${row[x.name]} 0))`, (row) => `(=> (= ${row[e.name]} ${smtInt(sIdx)}) (= ${row[x.name]} 0))`);
                                }
                                else {
                                    addQ(`${v}.${e.name} === ${JSON.stringify(sym)} || ${v}.${x.name} === 0`, (row) => `(=> (not (= ${row[e.name]} ${smtInt(sIdx)})) (= ${row[x.name]} 0))`, (row) => `(=> (not (= ${row[e.name]} ${smtInt(sIdx)})) (= ${row[x.name]} 0))`);
                                }
                            }
                        }
                        // Row/actor enum-to-global-index owner & global-bool: e === initVal || s.g === i, e === initVal || s.b
                        const initSym = typeof e.initialLiteral === "string" ? e.initialLiteral : undefined;
                        const initIdx = initSym !== undefined ? enc.symbolIndex.get(initSym) : undefined;
                        if (initSym !== undefined && initIdx !== undefined) {
                            const nonInitRows = [];
                            rowsPre.forEach((row, i) => {
                                if (parseSmtInt(witnessVals.get(row[e.name]) ?? "-1") !== initIdx)
                                    nonInitRows.push(i);
                            });
                            if (nonInitRows.length > 0) {
                                for (const sf of flow.fields) {
                                    if (!writtenState.has(sf.name) || famCount >= 112)
                                        continue;
                                    if (sf.kind === "int") {
                                        const sv = parseSmtInt(witnessVals.get(pre.s[sf.name]) ?? "-999");
                                        if (nonInitRows.some((i) => sv !== i)) {
                                            pushCand({
                                                label: `${prefix}.${name}.every((${v}, i) => ${v}.${e.name} === ${JSON.stringify(initSym)} || s.${sf.name} === i)`,
                                                preExpr: smtAnd(rowsPre.map((row, i) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (= ${pre.s[sf.name]} ${smtInt(i)}))`)),
                                                postExpr: smtAnd(rowsPost.map((row, i) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (= ${post.s[sf.name]} ${smtInt(i)}))`)),
                                            });
                                            famCount++;
                                        }
                                    }
                                    else if (sf.kind === "bool") {
                                        const sbv = witnessVals.get(pre.s[sf.name]);
                                        if (sbv === "false") {
                                            pushCand({
                                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(initSym)} || s.${sf.name})`,
                                                preExpr: smtAnd(rowsPre.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) ${pre.s[sf.name]})`)),
                                                postExpr: smtAnd(rowsPost.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) ${post.s[sf.name]})`)),
                                            });
                                            famCount++;
                                        }
                                        else if (sbv === "true") {
                                            pushCand({
                                                label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} === ${JSON.stringify(initSym)} || !s.${sf.name})`,
                                                preExpr: smtAnd(rowsPre.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (not ${pre.s[sf.name]}))`)),
                                                postExpr: smtAnd(rowsPost.map((row) => `(=> (not (= ${row[e.name]} ${smtInt(initIdx)})) (not ${post.s[sf.name]}))`)),
                                            });
                                            famCount++;
                                        }
                                    }
                                }
                            }
                        }
                        const symCounts = new Map();
                        for (const row of rowsPre) {
                            const eIdx = parseSmtInt(witnessVals.get(row[e.name]) ?? "-1");
                            if (eIdx >= 0)
                                symCounts.set(eIdx, (symCounts.get(eIdx) ?? 0) + 1);
                        }
                        for (const [eIdx, cnt] of symCounts.entries()) {
                            const sym = enc.symbolTable[eIdx];
                            if (sym === undefined)
                                continue;
                            if (rowsPre.length >= 2 && cnt > 1 && famCount < 76) {
                                const countPre = `(+ ${rowsPre.map((row) => `(ite (= ${row[e.name]} ${smtInt(eIdx)}) 1 0)`).join(" ")})`;
                                const countPost = `(+ ${rowsPost.map((row) => `(ite (= ${row[e.name]} ${smtInt(eIdx)}) 1 0)`).join(" ")})`;
                                pushCand({
                                    label: `${prefix}.${name}.filter((${v}) => ${v}.${e.name} === ${JSON.stringify(sym)}).length <= 1`,
                                    preExpr: `(<= ${countPre} 1)`,
                                    postExpr: `(<= ${countPost} 1)`,
                                });
                                famCount++;
                            }
                            for (const sf of globalEnumsW.slice(0, 3)) {
                                const gVals = sf.kind === "state" ? flow.states : (sf.enumValues ?? []);
                                const wVal = parseSmtInt(witnessVals.get(pre.s[sf.name]) ?? "-1");
                                for (const gSym of gVals.slice(0, 5)) {
                                    const gIdx = enc.symbolIndex.get(gSym);
                                    if (gIdx === undefined || gIdx === wVal || famCount >= 88)
                                        continue;
                                    pushCand({
                                        label: `${prefix}.${name}.every((${v}) => ${v}.${e.name} !== ${JSON.stringify(sym)} || s.${sf.name} === ${JSON.stringify(gSym)})`,
                                        preExpr: smtAnd(rowsPre.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${pre.s[sf.name]} ${smtInt(gIdx)}))`)),
                                        postExpr: smtAnd(rowsPost.map((row) => `(=> (= ${row[e.name]} ${smtInt(eIdx)}) (= ${post.s[sf.name]} ${smtInt(gIdx)}))`)),
                                    });
                                    famCount++;
                                }
                            }
                        }
                    }
                };
                for (const r of flow.records) {
                    emitQuantifiedForGroup("records", r.name, r.fields, pre.records[r.name], post.records[r.name], writtenRec.get(r.name));
                }
                for (const g of flow.actors) {
                    emitQuantifiedForGroup("actors", g.name, g.fields, pre.actors[g.name], post.actors[g.name], writtenActor.get(g.name));
                }
                // Cross-table & self-referential foreign-key quantified templates (witness-directed)
                const fkLookupW = (idxVar, bRows, bField) => {
                    let expr = bRows[bRows.length - 1][bField];
                    for (let j = bRows.length - 2; j >= 0; j--) {
                        expr = `(ite (= ${idxVar} ${smtInt(j)}) ${bRows[j][bField]} ${expr})`;
                    }
                    return expr;
                };
                let fkWitnessCount = 0;
                for (const rA of flow.records) {
                    const rowsPreA = pre.records[rA.name];
                    const rowsPostA = post.records[rA.name];
                    const aBools = rA.fields.filter((f) => f.kind === "bool");
                    const aInts = rA.fields.filter((f) => f.kind === "int");
                    const aEnums = rA.fields.filter((f) => f.kind === "enum");
                    const aEqFields = rA.fields.filter((f) => f.kind === "int" || f.kind === "enum");
                    for (const rB of flow.records) {
                        if (rB.count === 0)
                            continue;
                        const rowsPreB = pre.records[rB.name];
                        const rowsPostB = post.records[rB.name];
                        const bBools = rB.fields.filter((f) => f.kind === "bool");
                        const bInts = rB.fields.filter((f) => f.kind === "int");
                        const bEnums = rB.fields.filter((f) => f.kind === "enum");
                        const bEqFields = rB.fields.filter((f) => f.kind === "int" || f.kind === "enum");
                        for (const fk of aInts) {
                            // Unconditional & nullable-sentinel FK equality (int or enum, incl. self-referential rA === rB)
                            for (const row of rowsPreA) {
                                if (fkWitnessCount >= 72)
                                    break;
                                const j = parseSmtInt(witnessVals.get(row[fk.name]) ?? "-1");
                                if (j < 0 || j >= rB.count)
                                    continue;
                                for (const xA of aEqFields) {
                                    if (xA === fk || fkWitnessCount >= 72)
                                        continue;
                                    const xAv = parseSmtInt(witnessVals.get(row[xA.name]) ?? "0");
                                    for (const xB of bEqFields) {
                                        if (xB.kind !== xA.kind || fkWitnessCount >= 72)
                                            continue;
                                        const xBv = parseSmtInt(witnessVals.get(rowsPreB[j][xB.name]) ?? "0");
                                        if (xAv !== xBv) {
                                            pushCand({
                                                label: `records.${rA.name}.every((r) => records.${rB.name}[r.${fk.name}].${xB.name} === r.${xA.name})`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(= ${fkLookupW(rw[fk.name], rowsPreB, xB.name)} ${rw[xA.name]})`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(= ${fkLookupW(rw[fk.name], rowsPostB, xB.name)} ${rw[xA.name]})`)),
                                            });
                                            pushCand({
                                                label: `records.${rA.name}.every((r) => r.${fk.name} < 0 || records.${rB.name}[r.${fk.name}].${xB.name} === r.${xA.name})`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(=> (>= ${rw[fk.name]} 0) (= ${fkLookupW(rw[fk.name], rowsPreB, xB.name)} ${rw[xA.name]}))`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(=> (>= ${rw[fk.name]} 0) (= ${fkLookupW(rw[fk.name], rowsPostB, xB.name)} ${rw[xA.name]}))`)),
                                            });
                                            fkWitnessCount += 2;
                                        }
                                    }
                                }
                            }
                            if (rA === rB)
                                continue;
                            for (const b1 of aBools) {
                                for (const row of rowsPreA) {
                                    if (fkWitnessCount >= 56)
                                        break;
                                    if (witnessVals.get(row[b1.name]) !== "true")
                                        continue;
                                    const j = parseSmtInt(witnessVals.get(row[fk.name]) ?? "-1");
                                    if (j < 0 || j >= rB.count)
                                        continue;
                                    if (fk.initialLiteral === -1) {
                                        pushCand({
                                            label: `records.${rA.name}.every((r) => !r.${b1.name} || r.${fk.name} >= 0)`,
                                            preExpr: smtAnd(rowsPreA.map((rw) => `(=> ${rw[b1.name]} (>= ${rw[fk.name]} 0))`)),
                                            postExpr: smtAnd(rowsPostA.map((rw) => `(=> ${rw[b1.name]} (>= ${rw[fk.name]} 0))`)),
                                        });
                                        fkWitnessCount++;
                                    }
                                    for (const b2 of bBools) {
                                        if (fkWitnessCount >= 56)
                                            break;
                                        const bv = witnessVals.get(rowsPreB[j][b2.name]);
                                        if (bv === "false") {
                                            pushCand({
                                                label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${b2.name})`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(=> ${rw[b1.name]} ${fkLookupW(rw[fk.name], rowsPreB, b2.name)})`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(=> ${rw[b1.name]} ${fkLookupW(rw[fk.name], rowsPostB, b2.name)})`)),
                                            });
                                            fkWitnessCount++;
                                            for (const e1 of aEnums) {
                                                if (fkWitnessCount >= 56)
                                                    break;
                                                const e1Idx = parseSmtInt(witnessVals.get(row[e1.name]) ?? "-1");
                                                const sym1 = e1Idx >= 0 ? enc.symbolTable[e1Idx] : undefined;
                                                if (sym1 !== undefined) {
                                                    pushCand({
                                                        label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${b2.name} || r.${e1.name} !== ${JSON.stringify(sym1)})`,
                                                        preExpr: smtAnd(rowsPreA.map((rw) => `(=> (and ${rw[b1.name]} (not ${fkLookupW(rw[fk.name], rowsPreB, b2.name)})) (not (= ${rw[e1.name]} ${smtInt(e1Idx)})))`)),
                                                        postExpr: smtAnd(rowsPostA.map((rw) => `(=> (and ${rw[b1.name]} (not ${fkLookupW(rw[fk.name], rowsPostB, b2.name)})) (not (= ${rw[e1.name]} ${smtInt(e1Idx)})))`)),
                                                    });
                                                    fkWitnessCount++;
                                                }
                                            }
                                        }
                                        else if (bv === "true") {
                                            pushCand({
                                                label: `records.${rA.name}.every((r) => !r.${b1.name} || !records.${rB.name}[r.${fk.name}].${b2.name})`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(=> ${rw[b1.name]} (not ${fkLookupW(rw[fk.name], rowsPreB, b2.name)}))`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(=> ${rw[b1.name]} (not ${fkLookupW(rw[fk.name], rowsPostB, b2.name)}))`)),
                                            });
                                            fkWitnessCount++;
                                            for (const e1 of aEnums) {
                                                if (fkWitnessCount >= 56)
                                                    break;
                                                const e1Idx = parseSmtInt(witnessVals.get(row[e1.name]) ?? "-1");
                                                const sym1 = e1Idx >= 0 ? enc.symbolTable[e1Idx] : undefined;
                                                if (sym1 !== undefined) {
                                                    pushCand({
                                                        label: `records.${rA.name}.every((r) => !r.${b1.name} || !records.${rB.name}[r.${fk.name}].${b2.name} || r.${e1.name} !== ${JSON.stringify(sym1)})`,
                                                        preExpr: smtAnd(rowsPreA.map((rw) => `(=> (and ${rw[b1.name]} ${fkLookupW(rw[fk.name], rowsPreB, b2.name)}) (not (= ${rw[e1.name]} ${smtInt(e1Idx)})))`)),
                                                        postExpr: smtAnd(rowsPostA.map((rw) => `(=> (and ${rw[b1.name]} ${fkLookupW(rw[fk.name], rowsPostB, b2.name)}) (not (= ${rw[e1.name]} ${smtInt(e1Idx)})))`)),
                                                    });
                                                    fkWitnessCount++;
                                                }
                                            }
                                        }
                                    }
                                    // Cross-table FK int equality: !r.b1 || records.B[r.fk].x === r.y
                                    for (const xA of aInts) {
                                        if (xA === fk || fkWitnessCount >= 56)
                                            continue;
                                        const xAv = parseSmtInt(witnessVals.get(row[xA.name]) ?? "0");
                                        for (const xB of bInts) {
                                            if (fkWitnessCount >= 56)
                                                break;
                                            const xBv = parseSmtInt(witnessVals.get(rowsPreB[j][xB.name]) ?? "0");
                                            if (xAv !== xBv) {
                                                pushCand({
                                                    label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${xB.name} === r.${xA.name})`,
                                                    preExpr: smtAnd(rowsPreA.map((rw) => `(=> ${rw[b1.name]} (= ${fkLookupW(rw[fk.name], rowsPreB, xB.name)} ${rw[xA.name]}))`)),
                                                    postExpr: smtAnd(rowsPostA.map((rw) => `(=> ${rw[b1.name]} (= ${fkLookupW(rw[fk.name], rowsPostB, xB.name)} ${rw[xA.name]}))`)),
                                                });
                                                fkWitnessCount++;
                                            }
                                        }
                                    }
                                    for (const e2 of bEnums) {
                                        if (fkWitnessCount >= 56)
                                            break;
                                        const eIdx = parseSmtInt(witnessVals.get(rowsPreB[j][e2.name]) ?? "-1");
                                        const sym = eIdx >= 0 ? enc.symbolTable[eIdx] : undefined;
                                        if (sym !== undefined) {
                                            pushCand({
                                                label: `records.${rA.name}.every((r) => !r.${b1.name} || records.${rB.name}[r.${fk.name}].${e2.name} !== ${JSON.stringify(sym)})`,
                                                preExpr: smtAnd(rowsPreA.map((rw) => `(=> ${rw[b1.name]} (not (= ${fkLookupW(rw[fk.name], rowsPreB, e2.name)} ${smtInt(eIdx)})))`)),
                                                postExpr: smtAnd(rowsPostA.map((rw) => `(=> ${rw[b1.name]} (not (= ${fkLookupW(rw[fk.name], rowsPostB, e2.name)} ${smtInt(eIdx)})))`)),
                                            });
                                            fkWitnessCount++;
                                            // 3-literal cross-table FK enum guard: !r.b1 || r.e1 !== sym1 || records.B[r.fk].e2 !== sym2
                                            for (const e1 of aEnums) {
                                                if (fkWitnessCount >= 56)
                                                    break;
                                                const e1Idx = parseSmtInt(witnessVals.get(row[e1.name]) ?? "-1");
                                                const sym1 = e1Idx >= 0 ? enc.symbolTable[e1Idx] : undefined;
                                                if (sym1 !== undefined) {
                                                    pushCand({
                                                        label: `records.${rA.name}.every((r) => !r.${b1.name} || r.${e1.name} !== ${JSON.stringify(sym1)} || records.${rB.name}[r.${fk.name}].${e2.name} !== ${JSON.stringify(sym)})`,
                                                        preExpr: smtAnd(rowsPreA.map((rw) => `(=> (and ${rw[b1.name]} (= ${rw[e1.name]} ${smtInt(e1Idx)})) (not (= ${fkLookupW(rw[fk.name], rowsPreB, e2.name)} ${smtInt(eIdx)})))`)),
                                                        postExpr: smtAnd(rowsPostA.map((rw) => `(=> (and ${rw[b1.name]} (= ${rw[e1.name]} ${smtInt(e1Idx)})) (not (= ${fkLookupW(rw[fk.name], rowsPostB, e2.name)} ${smtInt(eIdx)})))`)),
                                                    });
                                                    fkWitnessCount++;
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // Actor-to-record foreign-key dereference: actors.G.every((a) => a.e !== sym || records.R[a.fk].e2 === sym2)
                if (flow.actors.length > 0 && flow.records.length > 0) {
                    let actorFkCount = 0;
                    const fkLookupA = (fkVar, rowsB, fName) => {
                        let expr = rowsB[rowsB.length - 1][fName];
                        for (let idx = rowsB.length - 2; idx >= 0; idx--) {
                            expr = `(ite (= ${fkVar} ${idx}) ${rowsB[idx][fName]} ${expr})`;
                        }
                        return expr;
                    };
                    for (const gA of flow.actors) {
                        const rowsPreA = pre.actors[gA.name];
                        const rowsPostA = post.actors[gA.name];
                        const aWritten = writtenActor.get(gA.name) ?? new Set();
                        const aEnums = gA.fields.filter((f) => f.kind === "enum" && aWritten.has(f.name)).slice(0, 2);
                        const aBools = gA.fields.filter((f) => f.kind === "bool" && aWritten.has(f.name)).slice(0, 2);
                        const aFks = gA.fields.filter((f) => f.kind === "int").slice(0, 2);
                        for (const rB of flow.records) {
                            const rowsPreB = pre.records[rB.name];
                            const rowsPostB = post.records[rB.name];
                            const bWritten = writtenRec.get(rB.name) ?? new Set();
                            const bEnums = rB.fields.filter((f) => f.kind === "enum" && bWritten.has(f.name)).slice(0, 2);
                            const bBools = rB.fields.filter((f) => f.kind === "bool" && bWritten.has(f.name)).slice(0, 2);
                            for (const fk of aFks) {
                                const allInRange = rowsPreA.every((row) => {
                                    const iv = parseSmtInt(witnessVals.get(row[fk.name]) ?? "-1");
                                    return iv >= 0 && iv < rB.count;
                                });
                                if (!allInRange)
                                    continue;
                                for (const eA of aEnums) {
                                    for (const row of rowsPreA) {
                                        const eAIdx = parseSmtInt(witnessVals.get(row[eA.name]) ?? "-1");
                                        const symA = eAIdx >= 0 ? enc.symbolTable[eAIdx] : undefined;
                                        const fkVal = parseSmtInt(witnessVals.get(row[fk.name]) ?? "-1");
                                        if (symA === undefined || fkVal < 0 || fkVal >= rB.count)
                                            continue;
                                        const targetRow = rowsPreB[fkVal];
                                        for (const eB of bEnums) {
                                            const targetIdx = parseSmtInt(witnessVals.get(targetRow[eB.name]) ?? "-1");
                                            for (const symB of (eB.enumValues ?? []).slice(0, 5)) {
                                                const sBIdx = enc.symbolIndex.get(symB);
                                                if (sBIdx === undefined || sBIdx === targetIdx || actorFkCount >= 32)
                                                    continue;
                                                pushCand({
                                                    label: `actors.${gA.name}.every((a) => a.${eA.name} !== ${JSON.stringify(symA)} || records.${rB.name}[a.${fk.name}].${eB.name} === ${JSON.stringify(symB)})`,
                                                    preExpr: smtAnd(rowsPreA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (= ${fkLookupA(rw[fk.name], rowsPreB, eB.name)} ${smtInt(sBIdx)}))`)),
                                                    postExpr: smtAnd(rowsPostA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (= ${fkLookupA(rw[fk.name], rowsPostB, eB.name)} ${smtInt(sBIdx)}))`)),
                                                });
                                                actorFkCount++;
                                            }
                                        }
                                        for (const bB of bBools) {
                                            if (actorFkCount >= 32)
                                                break;
                                            const tv = witnessVals.get(targetRow[bB.name]);
                                            if (tv === "false") {
                                                pushCand({
                                                    label: `actors.${gA.name}.every((a) => a.${eA.name} !== ${JSON.stringify(symA)} || records.${rB.name}[a.${fk.name}].${bB.name})`,
                                                    preExpr: smtAnd(rowsPreA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) ${fkLookupA(rw[fk.name], rowsPreB, bB.name)})`)),
                                                    postExpr: smtAnd(rowsPostA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) ${fkLookupA(rw[fk.name], rowsPostB, bB.name)})`)),
                                                });
                                                actorFkCount++;
                                            }
                                            else if (tv === "true") {
                                                pushCand({
                                                    label: `actors.${gA.name}.every((a) => a.${eA.name} !== ${JSON.stringify(symA)} || !records.${rB.name}[a.${fk.name}].${bB.name})`,
                                                    preExpr: smtAnd(rowsPreA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (not ${fkLookupA(rw[fk.name], rowsPreB, bB.name)}))`)),
                                                    postExpr: smtAnd(rowsPostA.map((rw) => `(=> (= ${rw[eA.name]} ${smtInt(eAIdx)}) (not ${fkLookupA(rw[fk.name], rowsPostB, bB.name)}))`)),
                                                });
                                                actorFkCount++;
                                            }
                                        }
                                    }
                                }
                                for (const bA of aBools) {
                                    for (const row of rowsPreA) {
                                        if (witnessVals.get(row[bA.name]) !== "true" || actorFkCount >= 32)
                                            continue;
                                        const fkVal = parseSmtInt(witnessVals.get(row[fk.name]) ?? "-1");
                                        if (fkVal < 0 || fkVal >= rB.count)
                                            continue;
                                        const targetRow = rowsPreB[fkVal];
                                        for (const eB of bEnums) {
                                            const targetIdx = parseSmtInt(witnessVals.get(targetRow[eB.name]) ?? "-1");
                                            for (const symB of (eB.enumValues ?? []).slice(0, 5)) {
                                                const sBIdx = enc.symbolIndex.get(symB);
                                                if (sBIdx === undefined || sBIdx === targetIdx || actorFkCount >= 32)
                                                    continue;
                                                pushCand({
                                                    label: `actors.${gA.name}.every((a) => !a.${bA.name} || records.${rB.name}[a.${fk.name}].${eB.name} === ${JSON.stringify(symB)})`,
                                                    preExpr: smtAnd(rowsPreA.map((rw) => `(=> ${rw[bA.name]} (= ${fkLookupA(rw[fk.name], rowsPreB, eB.name)} ${smtInt(sBIdx)}))`)),
                                                    postExpr: smtAnd(rowsPostA.map((rw) => `(=> ${rw[bA.name]} (= ${fkLookupA(rw[fk.name], rowsPostB, eB.name)} ${smtInt(sBIdx)}))`)),
                                                });
                                                actorFkCount++;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                // Family 1: Non-negativity / positivity / zero-equality bounds
                famCount = 0;
                for (const a of ints) {
                    const av = parseSmtInt(a.rawVal ?? "0");
                    if (av !== 0 && famCount < 24) {
                        pushCand({ label: `${a.label} === 0`, preExpr: `(= ${a.preVar} 0)`, postExpr: `(= ${a.postVar} 0)` });
                        famCount++;
                    }
                    if (av < 0 && famCount < 24) {
                        pushCand({ label: `${a.label} >= 0`, preExpr: `(>= ${a.preVar} 0)`, postExpr: `(>= ${a.postVar} 0)` });
                        famCount++;
                    }
                    if (av < 1 && famCount < 24) {
                        pushCand({ label: `${a.label} >= 1`, preExpr: `(>= ${a.preVar} 1)`, postExpr: `(>= ${a.postVar} 1)` });
                        famCount++;
                    }
                }
                // Family 2: Pairwise integer comparisons (a <= b, a < b)
                famCount = 0;
                for (const a of ints) {
                    const av = parseSmtInt(a.rawVal ?? "0");
                    for (const b of ints) {
                        if (a === b || famCount >= 36)
                            continue;
                        const bv = parseSmtInt(b.rawVal ?? "0");
                        if (av >= bv) {
                            pushCand({ label: `${a.label} <= ${b.label}`, preExpr: `(<= ${a.preVar} ${b.preVar})`, postExpr: `(<= ${a.postVar} ${b.postVar})` });
                            famCount++;
                            if (famCount < 36) {
                                pushCand({ label: `${a.label} < ${b.label}`, preExpr: `(< ${a.preVar} ${b.preVar})`, postExpr: `(< ${a.postVar} ${b.postVar})` });
                                famCount++;
                            }
                        }
                    }
                    // Zero-guarded integer equality: a === 0 || b === c (e.g. windowSubmissions === 0 || dbWindow === currentWindow)
                    if (av !== 0) {
                        for (let ii = 0; ii < ints.length && famCount < 48; ii++) {
                            const b = ints[ii];
                            if (b === a || b.owner !== a.owner)
                                continue;
                            const bv = parseSmtInt(b.rawVal ?? "0");
                            for (let jj = ii + 1; jj < ints.length && famCount < 48; jj++) {
                                const cc = ints[jj];
                                if (cc === a || cc.owner !== a.owner)
                                    continue;
                                const cv = parseSmtInt(cc.rawVal ?? "0");
                                if (bv !== cv) {
                                    pushCand({
                                        label: `${a.label} === 0 || ${b.label} === ${cc.label}`,
                                        preExpr: `(=> (not (= ${a.preVar} 0)) (= ${b.preVar} ${cc.preVar}))`,
                                        postExpr: `(=> (not (= ${a.postVar} 0)) (= ${b.postVar} ${cc.postVar}))`,
                                    });
                                    famCount++;
                                }
                            }
                        }
                    }
                }
                // Family 3: Param comparisons (a <= p.k, a < p.k) and bool-switched linear param offsets
                famCount = 0;
                for (const a of ints) {
                    const av = parseSmtInt(a.rawVal ?? "0");
                    for (const p of intParams) {
                        if (famCount >= 24)
                            break;
                        const pv = parseSmtInt(witnessVals.get(pNames[p.name]) ?? "0");
                        if (av >= pv) {
                            pushCand({ label: `${a.label} <= p.${p.name}`, preExpr: `(<= ${a.preVar} ${pNames[p.name]})`, postExpr: `(<= ${a.postVar} ${pNames[p.name]})` });
                            famCount++;
                            pushCand({ label: `${a.label} < p.${p.name}`, preExpr: `(< ${a.preVar} ${pNames[p.name]})`, postExpr: `(< ${a.postVar} ${pNames[p.name]})` });
                            famCount++;
                        }
                    }
                }
                if (intParams.length >= 2) {
                    let linCount = 0;
                    for (const x of ints) {
                        const xv = parseSmtInt(x.rawVal ?? "0");
                        for (const fl of bools) {
                            if (x.owner !== fl.owner || linCount >= 24)
                                continue;
                            const flv = fl.rawVal === "true";
                            for (const pa of intParams.slice(0, 4)) {
                                const pav = parseSmtInt(witnessVals.get(pNames[pa.name]) ?? "0");
                                for (const pc of intParams.slice(0, 4)) {
                                    if (pa === pc || linCount >= 24)
                                        continue;
                                    const pcv = parseSmtInt(witnessVals.get(pNames[pc.name]) ?? "0");
                                    if (xv !== (flv ? pav - pcv : pav)) {
                                        pushCand({
                                            label: `${x.label} === (${fl.label} ? p.${pa.name} - p.${pc.name} : p.${pa.name})`,
                                            preExpr: `(= ${x.preVar} (ite ${fl.preVar} (- ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                            postExpr: `(= ${x.postVar} (ite ${fl.postVar} (- ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                        });
                                        linCount++;
                                    }
                                    if (xv !== (flv ? pav + pcv : pav) && linCount < 24) {
                                        pushCand({
                                            label: `${x.label} === (${fl.label} ? p.${pa.name} + p.${pc.name} : p.${pa.name})`,
                                            preExpr: `(= ${x.preVar} (ite ${fl.preVar} (+ ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                            postExpr: `(= ${x.postVar} (ite ${fl.postVar} (+ ${pNames[pa.name]} ${pNames[pc.name]}) ${pNames[pa.name]}))`,
                                        });
                                        linCount++;
                                    }
                                }
                            }
                        }
                    }
                }
                // Family 4: Pairwise sum bounds (a + b <= p.k, a + b <= c)
                famCount = 0;
                const sumInts = ints.slice(0, 8);
                for (let ii = 0; ii < sumInts.length && famCount < 24; ii++) {
                    const a = sumInts[ii];
                    const av = parseSmtInt(a.rawVal ?? "0");
                    for (let jj = ii + 1; jj < sumInts.length && famCount < 24; jj++) {
                        const b = sumInts[jj];
                        const bv = parseSmtInt(b.rawVal ?? "0");
                        for (const p of intParams) {
                            if (famCount >= 24)
                                break;
                            const pv = parseSmtInt(witnessVals.get(pNames[p.name]) ?? "0");
                            if (av + bv > pv) {
                                pushCand({
                                    label: `${a.label} + ${b.label} <= p.${p.name}`,
                                    preExpr: `(<= (+ ${a.preVar} ${b.preVar}) ${pNames[p.name]})`,
                                    postExpr: `(<= (+ ${a.postVar} ${b.postVar}) ${pNames[p.name]})`,
                                });
                                famCount++;
                            }
                        }
                        for (const cc of sumInts) {
                            if (cc === a || cc === b || famCount >= 32)
                                continue;
                            const cv = parseSmtInt(cc.rawVal ?? "0");
                            if (av + bv > cv) {
                                pushCand({
                                    label: `${a.label} + ${b.label} <= ${cc.label}`,
                                    preExpr: `(<= (+ ${a.preVar} ${b.preVar}) ${cc.preVar})`,
                                    postExpr: `(<= (+ ${a.postVar} ${b.postVar}) ${cc.postVar})`,
                                });
                                famCount++;
                            }
                            if (cv > av + bv && famCount < 32) {
                                pushCand({
                                    label: `${cc.label} <= ${a.label} + ${b.label}`,
                                    preExpr: `(<= ${cc.preVar} (+ ${a.preVar} ${b.preVar}))`,
                                    postExpr: `(<= ${cc.postVar} (+ ${a.postVar} ${b.postVar}))`,
                                });
                                famCount++;
                            }
                        }
                    }
                }
                // Family 5: Unary booleans (!b, b), boolean disjunctions/implications (!b1 || b2, !b1 || !b2, b1 || b2), and bool-implies-zero
                famCount = 0;
                for (const a of bools) {
                    if (a.rawVal === "true") {
                        pushCand({ label: `!${a.label}`, preExpr: `(not ${a.preVar})`, postExpr: `(not ${a.postVar})` });
                    }
                    else if (a.rawVal === "false") {
                        pushCand({ label: a.label, preExpr: a.preVar, postExpr: a.postVar });
                    }
                    const orderedBools = [...bools.filter((b) => b.owner === a.owner), ...bools.filter((b) => b.owner !== a.owner)];
                    if (a.rawVal === "true") {
                        for (const b of orderedBools) {
                            if (a === b || famCount >= 96)
                                continue;
                            if (b.rawVal === "false") {
                                pushCand({ label: `!${a.label} || ${b.label}`, preExpr: `(=> ${a.preVar} ${b.preVar})`, postExpr: `(=> ${a.postVar} ${b.postVar})` });
                                famCount++;
                            }
                            else if (b.rawVal === "true" && a.label < b.label) {
                                pushCand({ label: `!${a.label} || !${b.label}`, preExpr: `(=> ${a.preVar} (not ${b.preVar}))`, postExpr: `(=> ${a.postVar} (not ${b.postVar}))` });
                                famCount++;
                            }
                        }
                    }
                    else if (a.rawVal === "false") {
                        for (const b of orderedBools) {
                            if (a === b || famCount >= 96)
                                continue;
                            if (b.rawVal === "false" && a.label < b.label) {
                                pushCand({ label: `${a.label} || ${b.label}`, preExpr: `(or ${a.preVar} ${b.preVar})`, postExpr: `(or ${a.postVar} ${b.postVar})` });
                                famCount++;
                            }
                        }
                    }
                }
                famCount = 0;
                for (const fl of bools) {
                    for (const bp of boolParams) {
                        if (famCount >= 28)
                            break;
                        const bpv = witnessVals.get(pNames[bp.name]);
                        if (fl.rawVal === "true" && bpv === "false") {
                            pushCand({ label: `!${fl.label} || p.${bp.name}`, preExpr: `(=> ${fl.preVar} ${pNames[bp.name]})`, postExpr: `(=> ${fl.postVar} ${pNames[bp.name]})` });
                            famCount++;
                        }
                        else if (fl.rawVal === "true" && bpv === "true") {
                            pushCand({ label: `!${fl.label} || !p.${bp.name}`, preExpr: `(=> ${fl.preVar} (not ${pNames[bp.name]}))`, postExpr: `(=> ${fl.postVar} (not ${pNames[bp.name]}))` });
                            famCount++;
                        }
                        else if (fl.rawVal === "false" && bpv === "false") {
                            pushCand({ label: `${fl.label} || p.${bp.name}`, preExpr: `(=> (not ${fl.preVar}) ${pNames[bp.name]})`, postExpr: `(=> (not ${fl.postVar}) ${pNames[bp.name]})` });
                            famCount++;
                        }
                        if (fl.rawVal === "true") {
                            for (const fl2 of bools) {
                                if (fl2 === fl || fl2.owner !== fl.owner || famCount >= 28)
                                    continue;
                                if (fl2.rawVal === "false" && bpv === "true") {
                                    pushCand({
                                        label: `!p.${bp.name} || !${fl.label} || ${fl2.label}`,
                                        preExpr: `(=> (and ${pNames[bp.name]} ${fl.preVar}) ${fl2.preVar})`,
                                        postExpr: `(=> (and ${pNames[bp.name]} ${fl.postVar}) ${fl2.postVar})`,
                                    });
                                    famCount++;
                                }
                                else if (fl2.rawVal === "false" && bpv === "false") {
                                    pushCand({
                                        label: `p.${bp.name} || !${fl.label} || ${fl2.label}`,
                                        preExpr: `(=> (and (not ${pNames[bp.name]}) ${fl.preVar}) ${fl2.preVar})`,
                                        postExpr: `(=> (and (not ${pNames[bp.name]}) ${fl.postVar}) ${fl2.postVar})`,
                                    });
                                    famCount++;
                                }
                                else if (fl2.rawVal === "true" && bpv === "true" && fl.label < fl2.label) {
                                    pushCand({
                                        label: `!p.${bp.name} || !${fl.label} || !${fl2.label}`,
                                        preExpr: `(=> (and ${pNames[bp.name]} ${fl.preVar}) (not ${fl2.preVar}))`,
                                        postExpr: `(=> (and ${pNames[bp.name]} ${fl.postVar}) (not ${fl2.postVar}))`,
                                    });
                                    famCount++;
                                }
                            }
                        }
                    }
                    for (const x of ints) {
                        if (famCount >= 40)
                            break;
                        const xv = parseSmtInt(x.rawVal ?? "0");
                        if (xv !== 0) {
                            if (fl.rawVal === "false") {
                                pushCand({ label: `${fl.label} || ${x.label} === 0`, preExpr: `(=> (not ${fl.preVar}) (= ${x.preVar} 0))`, postExpr: `(=> (not ${fl.postVar}) (= ${x.postVar} 0))` });
                                famCount++;
                            }
                            else if (fl.rawVal === "true") {
                                pushCand({ label: `!${fl.label} || ${x.label} === 0`, preExpr: `(=> ${fl.preVar} (= ${x.preVar} 0))`, postExpr: `(=> ${fl.postVar} (= ${x.postVar} 0))` });
                                famCount++;
                            }
                        }
                        else {
                            if (fl.rawVal === "false") {
                                pushCand({ label: `${fl.label} || ${x.label} >= 1`, preExpr: `(=> (not ${fl.preVar}) (>= ${x.preVar} 1))`, postExpr: `(=> (not ${fl.postVar}) (>= ${x.postVar} 1))` });
                                famCount++;
                            }
                            else if (fl.rawVal === "true") {
                                pushCand({ label: `!${fl.label} || ${x.label} >= 1`, preExpr: `(=> ${fl.preVar} (>= ${x.preVar} 1))`, postExpr: `(=> ${fl.postVar} (>= ${x.postVar} 1))` });
                                famCount++;
                            }
                        }
                    }
                }
                // Family 6: Bool-guarded integer comparisons (!fl || a <= b, !fl || a < b, fl || a < b)
                // Prioritize <= (weaker / more often inductive) across all bools before strict < so multi-credential epoch models don't starve later bools.
                famCount = 0;
                for (const fl of bools) {
                    if (fl.rawVal !== "true")
                        continue;
                    for (const a of ints) {
                        const av = parseSmtInt(a.rawVal ?? "0");
                        for (const b of ints) {
                            if (a === b || famCount >= 64)
                                continue;
                            const bv = parseSmtInt(b.rawVal ?? "0");
                            if (av > bv) {
                                pushCand({ label: `!${fl.label} || ${a.label} <= ${b.label}`, preExpr: `(=> ${fl.preVar} (<= ${a.preVar} ${b.preVar}))`, postExpr: `(=> ${fl.postVar} (<= ${a.postVar} ${b.postVar}))` });
                                famCount++;
                            }
                        }
                    }
                }
                for (const fl of bools) {
                    for (const a of ints) {
                        const av = parseSmtInt(a.rawVal ?? "0");
                        for (const b of ints) {
                            if (a === b || famCount >= 96)
                                continue;
                            const bv = parseSmtInt(b.rawVal ?? "0");
                            if (fl.rawVal === "true" && av >= bv) {
                                pushCand({ label: `!${fl.label} || ${a.label} < ${b.label}`, preExpr: `(=> ${fl.preVar} (< ${a.preVar} ${b.preVar}))`, postExpr: `(=> ${fl.postVar} (< ${a.postVar} ${b.postVar}))` });
                                famCount++;
                            }
                            else if (fl.rawVal === "false" && av >= bv) {
                                pushCand({ label: `${fl.label} || ${a.label} < ${b.label}`, preExpr: `(=> (not ${fl.preVar}) (< ${a.preVar} ${b.preVar}))`, postExpr: `(=> (not ${fl.postVar}) (< ${a.postVar} ${b.postVar}))` });
                                famCount++;
                            }
                        }
                    }
                }
                // Family 7: Enum & state-guarded templates (e !== val, e === initVal, !b || e !== val, b || e !== val, e !== val || a < b, e !== val || b)
                famCount = 0;
                for (const e of enums) {
                    const idx = parseSmtInt(e.rawVal ?? "0");
                    const sym = enc.symbolTable[idx];
                    if (sym === undefined)
                        continue;
                    const eqPre = `(= ${e.preVar} ${smtInt(idx)})`;
                    const eqPost = `(= ${e.postVar} ${smtInt(idx)})`;
                    pushCand({ label: `${e.label} !== ${JSON.stringify(sym)}`, preExpr: `(not ${eqPre})`, postExpr: `(not ${eqPost})` });
                    if (e.initEnumVal !== undefined && e.initEnumVal !== sym) {
                        const initIdx = enc.symbolTable.indexOf(e.initEnumVal);
                        if (initIdx >= 0) {
                            pushCand({
                                label: `${e.label} === ${JSON.stringify(e.initEnumVal)}`,
                                preExpr: `(= ${e.preVar} ${smtInt(initIdx)})`,
                                postExpr: `(= ${e.postVar} ${smtInt(initIdx)})`,
                            });
                        }
                    }
                    const orderedBoolsForEnum = [...bools.filter((fl) => fl.owner === e.owner), ...bools.filter((fl) => fl.owner !== e.owner)];
                    for (const fl of orderedBoolsForEnum) {
                        if (famCount >= 40)
                            break;
                        if (fl.rawVal === "true") {
                            pushCand({ label: `!${fl.label} || ${e.label} !== ${JSON.stringify(sym)}`, preExpr: `(=> ${fl.preVar} (not ${eqPre}))`, postExpr: `(=> ${fl.postVar} (not ${eqPost}))` });
                            famCount++;
                        }
                        else if (fl.rawVal === "false") {
                            pushCand({ label: `${e.label} !== ${JSON.stringify(sym)} || ${fl.label}`, preExpr: `(=> ${eqPre} ${fl.preVar})`, postExpr: `(=> ${eqPost} ${fl.postVar})` });
                            famCount++;
                            if (famCount < 40) {
                                pushCand({ label: `${fl.label} || ${e.label} !== ${JSON.stringify(sym)}`, preExpr: `(=> (not ${fl.preVar}) (not ${eqPre}))`, postExpr: `(=> (not ${fl.postVar}) (not ${eqPost}))` });
                                famCount++;
                            }
                        }
                    }
                    for (const a of ints) {
                        const av = parseSmtInt(a.rawVal ?? "0");
                        if (av !== 0 && famCount < 54) {
                            pushCand({
                                label: `${e.label} !== ${JSON.stringify(sym)} || ${a.label} === 0`,
                                preExpr: `(=> ${eqPre} (= ${a.preVar} 0))`,
                                postExpr: `(=> ${eqPost} (= ${a.postVar} 0))`,
                            });
                            famCount++;
                        }
                        for (const b of ints) {
                            if (a === b || famCount >= 54)
                                continue;
                            const bv = parseSmtInt(b.rawVal ?? "0");
                            if (av >= bv) {
                                pushCand({
                                    label: `${e.label} !== ${JSON.stringify(sym)} || ${a.label} < ${b.label}`,
                                    preExpr: `(=> ${eqPre} (< ${a.preVar} ${b.preVar}))`,
                                    postExpr: `(=> ${eqPost} (< ${a.postVar} ${b.postVar}))`,
                                });
                                famCount++;
                                if (av > bv && famCount < 54) {
                                    pushCand({
                                        label: `${e.label} !== ${JSON.stringify(sym)} || ${a.label} <= ${b.label}`,
                                        preExpr: `(=> ${eqPre} (<= ${a.preVar} ${b.preVar}))`,
                                        postExpr: `(=> ${eqPost} (<= ${a.postVar} ${b.postVar}))`,
                                    });
                                    famCount++;
                                }
                            }
                        }
                    }
                    for (const e2 of enums) {
                        if (e2 === e || famCount >= 72)
                            continue;
                        const idx2 = parseSmtInt(e2.rawVal ?? "0");
                        const sym2W = enc.symbolTable[idx2];
                        if (e2.owner === e.owner && sym2W !== undefined) {
                            pushCand({
                                label: `${e.label} !== ${JSON.stringify(sym)} || ${e2.label} !== ${JSON.stringify(sym2W)}`,
                                preExpr: `(=> ${eqPre} (not (= ${e2.preVar} ${smtInt(idx2)})))`,
                                postExpr: `(=> ${eqPost} (not (= ${e2.postVar} ${smtInt(idx2)})))`,
                            });
                            famCount++;
                            for (const sym2 of (e2.enumValues ?? []).slice(0, 5)) {
                                const s2Idx = enc.symbolIndex.get(sym2);
                                if (s2Idx === undefined || s2Idx === idx2 || famCount >= 72)
                                    continue;
                                pushCand({
                                    label: `${e.label} !== ${JSON.stringify(sym)} || ${e2.label} === ${JSON.stringify(sym2)}`,
                                    preExpr: `(=> ${eqPre} (= ${e2.preVar} ${smtInt(s2Idx)}))`,
                                    postExpr: `(=> ${eqPost} (= ${e2.postVar} ${smtInt(s2Idx)}))`,
                                });
                                famCount++;
                            }
                        }
                        if (idx === idx2)
                            continue;
                        for (const fl of bools) {
                            if (fl.rawVal !== "true" || famCount >= 72)
                                continue;
                            pushCand({
                                label: `!${fl.label} || ${e.label} === ${e2.label}`,
                                preExpr: `(=> ${fl.preVar} (= ${e.preVar} ${e2.preVar}))`,
                                postExpr: `(=> ${fl.postVar} (= ${e.postVar} ${e2.postVar}))`,
                            });
                            famCount++;
                        }
                    }
                }
            }
            if (cands.length === 0) {
                return {
                    proven: false, provenUserInvIdxs: [], lemmasByInv: new Map(), jointWithByInv: new Map(), activePreExprs: [], suggestions: [],
                    stats: { candidatesTried: 0, surviving: 0, rounds: 0 },
                };
            }
            const synthStart = performance.now();
            // Step 1: filter to candidates that hold at init
            const baseChecks = await backend.runBatch(sharedPreamble, cands.map((c) => ({ assertions: [...initAsserts, `(not ${c.preExpr})`] })));
            let active = cands.filter((_, idx) => baseChecks[idx].status === "unsat");
            if (active.length === 0) {
                return {
                    proven: false, provenUserInvIdxs: [], lemmasByInv: new Map(), jointWithByInv: new Map(), activePreExprs: [], suggestions: [],
                    stats: { candidatesTried: cands.length, surviving: 0, rounds: 0 },
                };
            }
            // Step 2: Mutual-induction Houdini fixed-point over (knownProven ∪ activeUserInvs ∪ active)
            // Including base-passing unproven user invariants allows mutually inductive (inv, helper) pairs to converge together.
            const provenPreExprs = allKnownPreExprs();
            let activeUserInvs = unprovenIdxs.map((idx) => ({
                idx,
                inv: flow.invariants[idx],
                preExpr: enc.invariantExpr(flow.invariants[idx], pre, pNames),
                postExpr: enc.invariantExpr(flow.invariants[idx], post, pNames),
            }));
            let houdiniConverged = false;
            let rounds = 0;
            const houdiniBudgetMs = backend.kind === "wasm-z3" ? 15000 : 3000;
            const maxRounds = Math.min(active.length + activeUserInvs.length + 1, 10);
            for (let round = 0; round < maxRounds && (active.length > 0 || activeUserInvs.length > 0); round++) {
                if (performance.now() - synthStart > houdiniBudgetMs)
                    break;
                rounds++;
                const hypPre = smtAnd([
                    ...provenPreExprs,
                    ...activeUserInvs.map((u) => u.preExpr),
                    ...active.map((c) => c.preExpr),
                ]);
                const stepQueries = [
                    ...activeUserInvs.map((u) => ({
                        decls: allArgDecls,
                        assertions: [hypPre, smtOr(actionTransExprs), `(not ${u.postExpr})`],
                    })),
                    ...active.map((c) => ({
                        decls: allArgDecls,
                        assertions: [hypPre, smtOr(actionTransExprs), `(not ${c.postExpr})`],
                    })),
                ];
                const stepChecks = await backend.runBatch(sharedPreamble, stepQueries);
                const uLen = activeUserInvs.length;
                const nextUserInvs = activeUserInvs.filter((_, idx) => stepChecks[idx].status === "unsat");
                const nextActive = active.filter((_, idx) => stepChecks[uLen + idx].status === "unsat");
                if (nextUserInvs.length === activeUserInvs.length && nextActive.length === active.length) {
                    houdiniConverged = true;
                    break;
                }
                activeUserInvs = nextUserInvs;
                active = nextActive;
            }
            if (!houdiniConverged || (active.length === 0 && activeUserInvs.length === 0)) {
                // Soundness: never suggest unverified base-only candidates that might be false in reachable states.
                return {
                    proven: false, provenUserInvIdxs: [], lemmasByInv: new Map(), jointWithByInv: new Map(), activePreExprs: [], suggestions: [],
                    stats: { candidatesTried: cands.length, surviving: 0, rounds },
                };
            }
            // Every surviving member of (activeUserInvs ∪ active) is now soundly proven for all reachable states!
            const provenUserInvIdxs = activeUserInvs.map((u) => u.idx);
            const lemmasByInv = new Map();
            const jointWithByInv = new Map();
            if (provenUserInvIdxs.length > 0) {
                const knownInvPreExprs = knownProvenInvs.map((pi) => enc.invariantExpr(pi, pre, pNames));
                const baseInvPreExprs = [
                    ...knownInvPreExprs,
                    ...activeUserInvs.map((u) => u.preExpr),
                ];
                const poolMap = new Map();
                for (const pe of synthPreExprs) {
                    const lbl = synthLabelMap.get(pe);
                    if (lbl)
                        poolMap.set(pe, { label: lbl, preExpr: pe });
                }
                for (const c of active)
                    poolMap.set(c.preExpr, { label: c.label, preExpr: c.preExpr });
                const isQuant = (lbl) => lbl.includes(".every(");
                const effLen = (lbl) => lbl.length - (lbl.includes(" === ") ? 4 : 0);
                const sortedPool = Array.from(poolMap.values()).sort((a, b) => {
                    const qa = isQuant(a.label) ? 0 : 1;
                    const qb = isQuant(b.label) ? 0 : 1;
                    if (qa !== qb)
                        return qa - qb;
                    return effLen(a.label) - effLen(b.label);
                });
                const minimalByInv = new Map();
                for (const u of activeUserInvs) {
                    const minimal = [...sortedPool];
                    for (let k = minimal.length - 1; k >= 0; k--) {
                        const without = minimal.filter((_, j) => j !== k);
                        const [r] = await backend.runBatch(sharedPreamble, [{
                                decls: allArgDecls,
                                assertions: [smtAnd([...baseInvPreExprs, ...without.map((c) => c.preExpr)]), smtOr(actionTransExprs), `(not ${u.postExpr})`],
                            }]);
                        if (r.status === "unsat")
                            minimal.splice(k, 1);
                    }
                    minimalByInv.set(u.idx, minimal);
                    lemmasByInv.set(u.idx, minimal.map((c) => c.label));
                }
                if (activeUserInvs.length > 1) {
                    const soloQueries = activeUserInvs.map((u) => {
                        const minPre = (minimalByInv.get(u.idx) ?? []).map((c) => c.preExpr);
                        return {
                            decls: allArgDecls,
                            assertions: [smtAnd([...knownInvPreExprs, u.preExpr, ...minPre]), smtOr(actionTransExprs), `(not ${u.postExpr})`],
                        };
                    });
                    const soloRes = await backend.runBatch(sharedPreamble, soloQueries);
                    activeUserInvs.forEach((u, idx) => {
                        if (soloRes[idx]?.status !== "unsat") {
                            jointWithByInv.set(u.idx, activeUserInvs.filter((o) => o.idx !== u.idx).map((o) => o.inv.name));
                        }
                    });
                }
            }
            const invIdxInFlow = flow.invariants.indexOf(inv);
            const targetProven = provenUserInvIdxs.includes(invIdxInFlow);
            if (targetProven) {
                return {
                    proven: true,
                    provenUserInvIdxs,
                    lemmasByInv,
                    jointWithByInv,
                    activePreExprs: active.map((c) => ({ label: c.label, preExpr: c.preExpr })),
                    suggestions: [],
                    stats: { candidatesTried: cands.length, surviving: active.length, rounds },
                };
            }
            const existingSources = new Set(knownProvenInvs.map((pi) => pi.source.replace(/\s+/g, "")));
            const ghostFlagPrefixes = new Set(flow.invariants
                .map((ui) => ui.source.replace(/\s+/g, ""))
                .filter((src) => /^!s\.[A-Za-z0-9_]+$/.test(src))
                .map((src) => src.slice(1)));
            const rankSuggestion = (lbl) => {
                const compact = lbl.replace(/\s+/g, "");
                let score = 0;
                // Deprioritize tautological clauses that merely negate another invariant's ghost flag (e.g. !s.violationFlag || ...)
                for (const gf of ghostFlagPrefixes) {
                    if (compact.includes(`!${gf}||`) || compact.includes(`||!${gf}`)) {
                        score += 1000;
                        break;
                    }
                }
                if (lbl.includes(".every("))
                    score -= 40;
                if (lbl.includes(" >= ") || lbl.includes(" <= ") || lbl.includes(" < ") || lbl.includes(" > ") || lbl.includes(" === "))
                    score -= 15;
                return score + lbl.length * 0.1;
            };
            const novelSuggestions = active
                .filter((c) => !existingSources.has(c.label.replace(/\s+/g, "")))
                .sort((a, b) => rankSuggestion(a.label) - rankSuggestion(b.label))
                .slice(0, 3)
                .map((c) => c.label);
            return {
                proven: false,
                provenUserInvIdxs,
                lemmasByInv,
                jointWithByInv,
                activePreExprs: active.map((c) => ({ label: c.label, preExpr: c.preExpr })),
                suggestions: novelSuggestions,
                stats: { candidatesTried: cands.length, surviving: active.length, rounds },
            };
        };
        const resultByIdx = new Map();
        const unresolved = [];
        for (let i = 0; i < flow.invariants.length; i++) {
            const inv = flow.invariants[i];
            const t0 = performance.now();
            if (baseFail.has(i)) {
                const vals = baseFail.get(i);
                const trace = { params: enc.decodeValuesToParams(vals, pNames), initial: enc.decodeValuesToSnapshot(vals, pre), steps: [] };
                resultByIdx.set(i, {
                    name: inv.name, source: inv.source, status: "violated", durationMs: Math.round(performance.now() - t0),
                    trace, replay: await maybeReplay(inv.name, trace),
                    repairHint: `Initial state violates "${inv.name}" (${inv.source}). Fix initial() or param bounds.`,
                });
            }
            else if (candSet.has(i)) {
                resultByIdx.set(i, { name: inv.name, source: inv.source, status: "proven", proofMethod: "1-induction", durationMs: Math.max(1, Math.round(batchMs / Math.max(1, flow.invariants.length))) });
            }
            else {
                const trace = await findCounterexample(inv);
                if (trace) {
                    const last = trace.steps[trace.steps.length - 1];
                    resultByIdx.set(i, {
                        name: inv.name, source: inv.source, status: "violated", durationMs: Math.round(performance.now() - t0),
                        trace, replay: await maybeReplay(inv.name, trace),
                        repairHint: `Violated in ${trace.steps.length} step(s); final action "${last.action}"${last.actorLabel ? ` (${last.actorLabel})` : ""} breaks "${inv.name}". Tighten guard or fix apply().`,
                    });
                }
                else {
                    unresolved.push(i);
                }
            }
        }
        // Outer fixpoint over unresolved invariants: newly proven k-induction / Houdini invariants
        // and converged auto-lemmas are shared with sibling invariants regardless of declaration order.
        const latestSug = new Map();
        const latestStats = new Map();
        const addStats = (idx, s) => {
            const prev = latestStats.get(idx);
            latestStats.set(idx, {
                candidatesTried: (prev?.candidatesTried ?? 0) + s.candidatesTried,
                surviving: Math.max(prev?.surviving ?? 0, s.surviving, synthPreExprs.length),
                rounds: (prev?.rounds ?? 0) + s.rounds,
            });
        };
        const elapsedByIdx = new Map();
        let pending = [...unresolved];
        let triedFullGrammar = false;
        const maxOuter = Math.max(3, unresolved.length + 3);
        for (let outer = 0; outer < maxOuter && pending.length > 0; outer++) {
            let madeProgress = false;
            const nextPending = [];
            for (const i of pending) {
                if (resultByIdx.has(i))
                    continue;
                const inv = flow.invariants[i];
                const t0 = performance.now();
                // Fast check: did newly proven siblings / auto-lemmas make inv 1-inductive already?
                if (knownProvenInvs.length > candSet.size || synthPreExprs.length > 0) {
                    const invPre = enc.invariantExpr(inv, pre, pNames);
                    const invPost = enc.invariantExpr(inv, post, pNames);
                    const siblingExprs = knownProvenInvs.map((pi) => enc.invariantExpr(pi, pre, pNames));
                    const knownExprs = allKnownPreExprs();
                    const recheckQueries = [
                        ...(knownProvenInvs.length > candSet.size
                            ? [{ decls: allArgDecls, assertions: [smtAnd([...siblingExprs, invPre]), smtOr(actionTransExprs), `(not ${invPost})`] }]
                            : []),
                        ...(synthPreExprs.length > 0
                            ? [{ decls: allArgDecls, assertions: [smtAnd([...knownExprs, invPre]), smtOr(actionTransExprs), `(not ${invPost})`] }]
                            : []),
                    ];
                    const recheckResults = await backend.runBatch(sharedPreamble, recheckQueries);
                    const siblingsAloneClosed = knownProvenInvs.length > candSet.size && recheckResults[0]?.status === "unsat";
                    const withSynthClosed = synthPreExprs.length > 0 && recheckResults[recheckResults.length - 1]?.status === "unsat";
                    if (siblingsAloneClosed) {
                        knownProvenInvs.push(inv);
                        resultByIdx.set(i, {
                            name: inv.name, source: inv.source, status: "proven",
                            proofMethod: "1-induction",
                            durationMs: Math.round(performance.now() - t0),
                        });
                        madeProgress = true;
                        continue;
                    }
                    if (withSynthClosed) {
                        knownProvenInvs.push(inv);
                        const pool = synthPreExprs
                            .map((e) => ({ preExpr: e, label: synthLabelMap.get(e) }))
                            .filter((x) => Boolean(x.label));
                        const isQuantLbl = (lbl) => lbl.includes(".every(");
                        const effLenLbl = (lbl) => lbl.length - (lbl.includes(" === ") ? 4 : 0);
                        pool.sort((a, b) => {
                            const qa = isQuantLbl(a.label) ? 0 : 1;
                            const qb = isQuantLbl(b.label) ? 0 : 1;
                            if (qa !== qb)
                                return qa - qb;
                            return effLenLbl(a.label) - effLenLbl(b.label);
                        });
                        const minimal = [...pool];
                        for (let k = minimal.length - 1; k >= 0; k--) {
                            const without = minimal.filter((_, j) => j !== k);
                            const [r] = await backend.runBatch(sharedPreamble, [{
                                    decls: allArgDecls,
                                    assertions: [smtAnd([...siblingExprs, invPre, ...without.map((c) => c.preExpr)]), smtOr(actionTransExprs), `(not ${invPost})`],
                                }]);
                            if (r.status === "unsat")
                                minimal.splice(k, 1);
                        }
                        const usedLabels = minimal.map((c) => c.label);
                        resultByIdx.set(i, {
                            name: inv.name, source: inv.source, status: "proven",
                            proofMethod: "houdini-synthesis",
                            ...(usedLabels.length > 0 ? { autoLemmas: usedLabels } : {}),
                            durationMs: Math.round(performance.now() - t0),
                        });
                        madeProgress = true;
                        continue;
                    }
                    // Refresh spurious witness under expanded hypotheses so Houdini targets the remaining gap
                    const freshQueries = enc.actionInstances.map((inst, aIdx) => ({
                        decls: enc.argDecls(inst.t, actionArgNames[aIdx]),
                        assertions: [smtAnd([...knownExprs, invPre]), actionTransExprs[aIdx], `(not ${invPost})`],
                        getValues: [...allValVars, ...Object.values(actionArgNames[aIdx])],
                    }));
                    const freshRes = await backend.runBatch(sharedPreamble, freshQueries);
                    const hitIdx = freshRes.findIndex((r) => r.status === "sat" && r.values);
                    if (hitIdx >= 0) {
                        indFail.set(i, { aIdx: hitIdx, vals: freshRes[hitIdx].values });
                    }
                }
                const provedAtK = outer === 0 ? await tryKInduction(inv) : null;
                if (provedAtK !== null) {
                    knownProvenInvs.push(inv);
                    resultByIdx.set(i, {
                        name: inv.name, source: inv.source, status: "proven", proofMethod: "k-induction",
                        kInductionDepth: provedAtK, durationMs: Math.round(performance.now() - t0),
                    });
                    madeProgress = true;
                    continue;
                }
                const f = indFail.get(i);
                const activePendingIdxs = pending.filter((idx) => !resultByIdx.has(idx));
                const synth = await tryHoudiniSynthesis(inv, f?.vals, activePendingIdxs, "witness");
                let addedSynthLemma = false;
                for (const item of synth.activePreExprs) {
                    if (!synthPreSet.has(item.preExpr)) {
                        synthPreSet.add(item.preExpr);
                        synthPreExprs.push(item.preExpr);
                        synthLabelMap.set(item.preExpr, item.label);
                        addedSynthLemma = true;
                    }
                }
                const synthMs = Math.round(performance.now() - t0);
                for (const uIdx of synth.provenUserInvIdxs) {
                    if (!resultByIdx.has(uIdx)) {
                        const uInv = flow.invariants[uIdx];
                        knownProvenInvs.push(uInv);
                        const uLemmas = synth.lemmasByInv.get(uIdx) ?? [];
                        const uJoint = synth.jointWithByInv.get(uIdx) ?? [];
                        resultByIdx.set(uIdx, {
                            name: uInv.name, source: uInv.source, status: "proven", proofMethod: "houdini-synthesis",
                            ...(uLemmas.length > 0 ? { autoLemmas: uLemmas } : {}),
                            ...(uJoint.length > 0 ? { provedJointlyWith: uJoint } : {}),
                            durationMs: synthMs,
                        });
                        madeProgress = true;
                    }
                }
                if (!resultByIdx.has(i)) {
                    elapsedByIdx.set(i, (elapsedByIdx.get(i) ?? 0) + synthMs);
                    if (addedSynthLemma)
                        madeProgress = true;
                    if (synth.suggestions.length > 0)
                        latestSug.set(i, synth.suggestions);
                    addStats(i, synth.stats);
                    nextPending.push(i);
                }
            }
            pending = nextPending.filter((idx) => !resultByIdx.has(idx));
            // If witness-directed CEGAR stalled with unresolved invariants, run ONE compact full-grammar mutual-induction Houdini pass.
            if (!madeProgress && pending.length > 0 && !triedFullGrammar) {
                triedFullGrammar = true;
                const tFull = performance.now();
                const leadIdx = pending[0];
                const synth = await tryHoudiniSynthesis(flow.invariants[leadIdx], indFail.get(leadIdx)?.vals, pending, "full");
                const fullMs = Math.round(performance.now() - tFull);
                let addedSynth = false;
                for (const item of synth.activePreExprs) {
                    if (!synthPreSet.has(item.preExpr)) {
                        synthPreSet.add(item.preExpr);
                        synthPreExprs.push(item.preExpr);
                        synthLabelMap.set(item.preExpr, item.label);
                        addedSynth = true;
                    }
                }
                for (const uIdx of synth.provenUserInvIdxs) {
                    if (!resultByIdx.has(uIdx)) {
                        const uInv = flow.invariants[uIdx];
                        knownProvenInvs.push(uInv);
                        const uLemmas = synth.lemmasByInv.get(uIdx) ?? [];
                        const uJoint = synth.jointWithByInv.get(uIdx) ?? [];
                        resultByIdx.set(uIdx, {
                            name: uInv.name, source: uInv.source, status: "proven", proofMethod: "houdini-synthesis",
                            ...(uLemmas.length > 0 ? { autoLemmas: uLemmas } : {}),
                            ...(uJoint.length > 0 ? { provedJointlyWith: uJoint } : {}),
                            durationMs: fullMs,
                        });
                        madeProgress = true;
                    }
                }
                pending = pending.filter((idx) => !resultByIdx.has(idx));
                for (const idx of pending) {
                    elapsedByIdx.set(idx, (elapsedByIdx.get(idx) ?? 0) + fullMs);
                    if (synth.suggestions.length > 0)
                        latestSug.set(idx, synth.suggestions);
                    addStats(idx, synth.stats);
                }
                if (addedSynth)
                    madeProgress = true;
            }
            if (!madeProgress)
                break;
        }
        // Z3 Spacer (CHC / PDR / IC3) fallback: automatically synthesizes arbitrary boolean + linear
        // inductive invariants when template-based Houdini stalls, or detects deep violations beyond maxDepth.
        const spacerViolationDetected = new Set();
        if (spacer && backend.runHornQuery && pending.length > 0) {
            const pTyped = enc.paramTypedDecls(pNames);
            const preTyped = enc.snapshotTypedDecls(pre);
            const postTyped = enc.snapshotTypedDecls(post);
            const invSorts = [...pTyped, ...preTyped].map(([, sort]) => sort);
            const invAppPre = invSorts.length > 0 ? `(Inv ${[...pTyped, ...preTyped].map(([v]) => v).join(" ")})` : "Inv";
            const invAppPost = invSorts.length > 0 ? `(Inv ${[...pTyped, ...postTyped].map(([v]) => v).join(" ")})` : "Inv";
            const fmtBinders = (decls) => decls.map(([v, s]) => `(${v} ${s})`).join(" ");
            const wrapForall = (decls, body) => decls.length > 0 ? `(forall (${fmtBinders(decls)}) ${body})` : body;
            const buildHornBase = () => {
                const lines = [`(declare-fun Inv (${invSorts.join(" ")}) Bool)`];
                const initCond = smtAnd([
                    ...enc.paramAssertions(pNames),
                    ...assumeAsserts,
                    ...enc.domainAssertions(pre),
                    ...enc.immutableAssertions(pre, pNames),
                    ...enc.inferredBoundAssertions(pre),
                    ...enc.initialAssertions(pre, pNames),
                ]);
                lines.push(`(assert ${wrapForall([...pTyped, ...preTyped], `(=> ${initCond} ${invAppPre})`)})`);
                const provenPreConds = knownProvenInvs.map((ki) => enc.invariantExpr(ki, pre, pNames));
                for (let aIdx = 0; aIdx < enc.actionInstances.length; aIdx++) {
                    const inst = enc.actionInstances[aIdx];
                    if (excludes.whole.has(inst.t.name))
                        continue;
                    const aN = actionArgNames[aIdx];
                    const aTyped = enc.argTypedDecls(inst.t, aN);
                    const transCond = smtAnd([
                        invAppPre,
                        ...enc.paramAssertions(pNames),
                        ...assumeAsserts,
                        ...enc.domainAssertions(pre),
                        ...enc.immutableAssertions(pre, pNames),
                        ...enc.inferredBoundAssertions(pre),
                        ...provenPreConds,
                        ...enc.argAssertions(inst.t, aN),
                        ...enc.domainAssertions(post),
                        ...enc.immutableAssertions(post, pNames),
                        ...enc.inferredBoundAssertions(post),
                        actionTransExprs[aIdx],
                    ]);
                    lines.push(`(assert ${wrapForall([...pTyped, ...preTyped, ...aTyped, ...postTyped], `(=> ${transCond} ${invAppPost})`)})`);
                }
                return lines;
            };
            const runSpacerFor = async (targetIdxs) => {
                const base = buildHornBase();
                const targetConj = smtAnd(targetIdxs.map((idx) => enc.invariantExpr(flow.invariants[idx], pre, pNames)));
                const queryCond = smtAnd([
                    invAppPre,
                    ...enc.paramAssertions(pNames),
                    ...assumeAsserts,
                    ...enc.domainAssertions(pre),
                    ...enc.immutableAssertions(pre, pNames),
                    ...enc.inferredBoundAssertions(pre),
                    `(not ${targetConj})`,
                ]);
                base.push(`(assert ${wrapForall([...pTyped, ...preTyped], `(=> ${queryCond} false)`)})`);
                return backend.runHornQuery(base.join("\n"), spacerTimeoutMs);
            };
            // Try joint proof of all remaining pending invariants first (fast single Spacer call when all hold)
            if (pending.length > 1) {
                const tJoint = performance.now();
                const jointStatus = await runSpacerFor(pending);
                const jointMs = Math.round(performance.now() - tJoint);
                if (jointStatus === "sat") {
                    for (const idx of pending) {
                        const uInv = flow.invariants[idx];
                        knownProvenInvs.push(uInv);
                        resultByIdx.set(idx, {
                            name: uInv.name,
                            source: uInv.source,
                            status: "proven",
                            proofMethod: "spacer-pdr",
                            durationMs: (elapsedByIdx.get(idx) ?? 0) + jointMs,
                        });
                    }
                    pending = [];
                }
            }
            // Per-invariant fallback when joint query returned unknown/unsat or only 1 pending invariant remains
            const stillPending = [];
            for (const idx of pending) {
                const uInv = flow.invariants[idx];
                const tSp = performance.now();
                const spStatus = await runSpacerFor([idx]);
                const spMs = Math.round(performance.now() - tSp);
                if (spStatus === "sat") {
                    knownProvenInvs.push(uInv);
                    resultByIdx.set(idx, {
                        name: uInv.name,
                        source: uInv.source,
                        status: "proven",
                        proofMethod: "spacer-pdr",
                        durationMs: (elapsedByIdx.get(idx) ?? 0) + spMs,
                    });
                }
                else if (spStatus === "unsat") {
                    // Spacer proved a real counterexample exists beyond maxDepth! Try extended BMC to extract + JS-replay it.
                    const deepDepth = Math.min(maxDepth + 12, 24);
                    let deepTrace = null;
                    for (let d = maxDepth + 1; d <= deepDepth; d++) {
                        const sys = buildUnrolledSystem(enc, d, `deep_${idx}_${d}`, false, true, assume, excludes);
                        const [res] = await backend.runBatch([...sys.decls, ...sys.asserts.map((a) => `(assert ${a})`)], [{ assertions: [`(not ${enc.invariantExpr(uInv, sys.snaps[d], sys.pNames)})`], getValues: sys.valVars }]);
                        if (res.status === "sat" && res.values) {
                            const vals = res.values;
                            const params = enc.decodeValuesToParams(vals, sys.pNames);
                            const initial = enc.decodeValuesToSnapshot(vals, sys.snaps[0]);
                            const steps = [];
                            for (let k = 0; k < d; k++) {
                                const aIdx = parseSmtInt(vals.get(sys.actNames[k]) ?? "0");
                                const inst = enc.actionInstances[aIdx];
                                steps.push({
                                    action: inst.t.name,
                                    actorLabel: inst.label || undefined,
                                    args: enc.decodeValuesToArgs(vals, inst.t, sys.argGrid[k][aIdx]),
                                    snapshot: enc.decodeValuesToSnapshot(vals, sys.snaps[k + 1]),
                                });
                            }
                            deepTrace = { params, initial, steps };
                            break;
                        }
                    }
                    if (deepTrace) {
                        const replay = await maybeReplay(uInv.name, deepTrace);
                        resultByIdx.set(idx, {
                            name: uInv.name,
                            source: uInv.source,
                            status: "violated",
                            durationMs: (elapsedByIdx.get(idx) ?? 0) + spMs,
                            trace: deepTrace,
                            ...(replay ? { replay } : {}),
                        });
                    }
                    else {
                        spacerViolationDetected.add(idx);
                        elapsedByIdx.set(idx, (elapsedByIdx.get(idx) ?? 0) + spMs);
                        stillPending.push(idx);
                    }
                }
                else {
                    elapsedByIdx.set(idx, (elapsedByIdx.get(idx) ?? 0) + spMs);
                    stillPending.push(idx);
                }
            }
            pending = stillPending;
        }
        for (const i of pending) {
            const inv = flow.invariants[i];
            const f = indFail.get(i);
            const inst = f ? enc.actionInstances[f.aIdx] : undefined;
            const suggestions = latestSug.get(i) ?? [];
            const hStats = latestStats.get(i);
            const sugTxt = suggestions.length > 0 ? ` Candidate helper(s): ${suggestions.join(", ")}.` : "";
            const deepWarn = spacerViolationDetected.has(i)
                ? ` Z3 Spacer proved a violation is reachable beyond depth ${Math.min(maxDepth + 12, 24)} — raise --max-depth to extract the full trace.`
                : "";
            resultByIdx.set(i, {
                name: inv.name, source: inv.source, status: "not_inductive", durationMs: elapsedByIdx.get(i) ?? 0,
                ...(suggestions.length > 0 ? { suggestedLemmas: suggestions } : {}),
                ...(hStats && hStats.candidatesTried > 0 ? { houdiniStats: hStats } : {}),
                ...(f && inst
                    ? {
                        inductiveWitness: {
                            action: inst.t.name, actorLabel: inst.label || undefined,
                            args: enc.decodeValuesToArgs(f.vals, inst.t, actionArgNames[f.aIdx]),
                            params: enc.decodeValuesToParams(f.vals, pNames),
                            before: enc.decodeValuesToSnapshot(f.vals, pre),
                            after: enc.decodeValuesToSnapshot(f.vals, post),
                        },
                    }
                    : {}),
                repairHint: inst
                    ? `No counterexample within ${maxDepth} steps, and k-induction (k<=${Math.min(kInduction, maxDepth)}) did not close.${deepWarn} Add a helper invariant ruling out the spurious before-state of "${inst.t.name}" or raise --k-induction.${sugTxt}`
                    : `No counterexample within ${maxDepth} steps, and k-induction (k<=${Math.min(kInduction, maxDepth)}) did not close.${deepWarn}${sugTxt}`,
            });
        }
        results = flow.invariants.map((_, i) => resultByIdx.get(i));
    }
    // Flag invariants made vacuously true solely by --assume (e.g. `!p.withHelper || ...` with `--assume withHelper=false`).
    if (assume && Object.keys(assume).length > 0) {
        const provenIdxs = results.map((r, i) => (r.status === "proven" ? i : -1)).filter((i) => i >= 0);
        if (provenIdxs.length > 0) {
            const baseDomainPreamble = [
                ...enc.paramDecls(pNames),
                ...enc.snapshotDecls(pre),
                ...[...enc.paramAssertions(pNames), ...enc.domainAssertions(pre)].map((a) => `(assert ${a})`),
            ];
            const withAssumeQueries = provenIdxs.map((idx) => ({
                assertions: [...assumeAsserts, `(not ${enc.invariantExpr(flow.invariants[idx], pre, pNames)})`],
            }));
            const withoutAssumeQueries = provenIdxs.map((idx) => ({
                assertions: [`(not ${enc.invariantExpr(flow.invariants[idx], pre, pNames)})`],
            }));
            const vacRes = await backend.runBatch(baseDomainPreamble, [...withAssumeQueries, ...withoutAssumeQueries]);
            const half = provenIdxs.length;
            provenIdxs.forEach((invIdx, j) => {
                if (vacRes[j].status === "unsat" && vacRes[half + j].status === "sat") {
                    results[invIdx].vacuousByAssume = true;
                }
            });
        }
    }
    // Two-tier anti-vacuity reachability: ~0.08ms BFS first, Z3 stutter fallback only for unreached
    const hasAnyExclude = excludes.labels.length > 0;
    const reachability = flow.transitions.map((t) => ({
        transition: t.name,
        reachable: false,
        ...(excludes.whole.has(t.name) ? { disabledByExclude: true } : {}),
    }));
    if (checkReachability && flow.transitions.length > 0) {
        const activeActionInstances = hasAnyExclude
            ? enc.actionInstances.filter((inst) => !excludes.whole.has(inst.t.name) &&
                !excludes.clauses.has(inst.t.name))
            : enc.actionInstances;
        const fast = findFastReachableTransitions(flow, activeActionInstances, maxDepth, 128, assume);
        const unreached = [];
        flow.transitions.forEach((t, i) => {
            if (excludes.whole.has(t.name))
                return;
            const steps = fast.get(t.name);
            if (steps !== undefined)
                reachability[i] = { transition: t.name, reachable: true, minSteps: steps };
            else
                unreached.push(i);
        });
        if (unreached.length > 0) {
            const u = buildUnrolledSystem(enc, maxDepth, "r", true, true, assume, excludes);
            const preamble = [...u.decls, ...u.asserts.map((a) => `(assert ${a})`)];
            const queries = unreached.map((tIdx) => {
                const name = flow.transitions[tIdx].name;
                const idxs = enc.actionInstances.map((inst, i) => (inst.t.name === name ? i : -1)).filter((i) => i >= 0);
                return { assertions: [smtOr(u.actNames.flatMap((av) => idxs.map((idx) => `(= ${av} ${idx})`)))] };
            });
            const rRes = await backend.runBatch(preamble, queries);
            const stillUnreached = [];
            unreached.forEach((tIdx, i) => {
                if (rRes[i].status === "sat")
                    reachability[tIdx] = { transition: flow.transitions[tIdx].name, reachable: true };
                else
                    stillUnreached.push(tIdx);
            });
            // When --assume pins params or --exclude removes transitions/args, distinguish genuinely dead transitions
            // from ones made unreachable solely by the assumption or exclusion.
            // Check --exclude first (keeping --assume pinned) so partial exclusions under --assume are not misattributed to --assume.
            let remainingUnreached = stillUnreached;
            if (hasAnyExclude && remainingUnreached.length > 0) {
                const uUnexcl = buildUnrolledSystem(enc, maxDepth, "re", true, true, assume);
                const uPreamble = [...uUnexcl.decls, ...uUnexcl.asserts.map((a) => `(assert ${a})`)];
                const uQueries = remainingUnreached.map((tIdx) => {
                    const name = flow.transitions[tIdx].name;
                    const idxs = enc.actionInstances.map((inst, i) => (inst.t.name === name ? i : -1)).filter((i) => i >= 0);
                    return { assertions: [smtOr(uUnexcl.actNames.flatMap((av) => idxs.map((idx) => `(= ${av} ${idx})`)))] };
                });
                const uRes = await backend.runBatch(uPreamble, uQueries);
                const nextRemaining = [];
                remainingUnreached.forEach((tIdx, i) => {
                    if (uRes[i].status === "sat") {
                        reachability[tIdx] = { transition: flow.transitions[tIdx].name, reachable: false, unreachableDueToExclude: true };
                    }
                    else {
                        nextRemaining.push(tIdx);
                    }
                });
                remainingUnreached = nextRemaining;
            }
            if (assume && Object.keys(assume).length > 0 && remainingUnreached.length > 0) {
                const uUnassumed = buildUnrolledSystem(enc, maxDepth, "ru", true, true, undefined, excludes);
                const uPreamble = [...uUnassumed.decls, ...uUnassumed.asserts.map((a) => `(assert ${a})`)];
                const uQueries = remainingUnreached.map((tIdx) => {
                    const name = flow.transitions[tIdx].name;
                    const idxs = enc.actionInstances.map((inst, i) => (inst.t.name === name ? i : -1)).filter((i) => i >= 0);
                    return { assertions: [smtOr(uUnassumed.actNames.flatMap((av) => idxs.map((idx) => `(= ${av} ${idx})`)))] };
                });
                const uRes = await backend.runBatch(uPreamble, uQueries);
                const nextRemaining = [];
                remainingUnreached.forEach((tIdx, i) => {
                    if (uRes[i].status === "sat") {
                        reachability[tIdx] = { transition: flow.transitions[tIdx].name, reachable: false, disabledByAssume: true };
                    }
                    else {
                        nextRemaining.push(tIdx);
                    }
                });
                remainingUnreached = nextRemaining;
            }
            if (hasAnyExclude && assume && Object.keys(assume).length > 0 && remainingUnreached.length > 0) {
                const uUnboth = buildUnrolledSystem(enc, maxDepth, "rb", true, true);
                const uPreamble = [...uUnboth.decls, ...uUnboth.asserts.map((a) => `(assert ${a})`)];
                const uQueries = remainingUnreached.map((tIdx) => {
                    const name = flow.transitions[tIdx].name;
                    const idxs = enc.actionInstances.map((inst, i) => (inst.t.name === name ? i : -1)).filter((i) => i >= 0);
                    return { assertions: [smtOr(uUnboth.actNames.flatMap((av) => idxs.map((idx) => `(= ${av} ${idx})`)))] };
                });
                const uRes = await backend.runBatch(uPreamble, uQueries);
                remainingUnreached.forEach((tIdx, i) => {
                    if (uRes[i].status === "sat") {
                        reachability[tIdx] = { transition: flow.transitions[tIdx].name, reachable: false, unreachableDueToExclude: true };
                    }
                });
            }
        }
    }
    return {
        flowName: flow.name, ...(flow.exportName ? { exportName: flow.exportName } : {}), filePath: flow.filePath, solver: backend.kind, maxDepth,
        stateCount: flow.states.length, paramCount: flow.params.length, derivedCount: flow.derived.length,
        actorSummary: flow.actors.map((a) => `${a.name}×${a.count}`),
        recordSummary: flow.records.map((r) => `${r.name}×${r.count}`),
        transitionCount: flow.transitions.length,
        ...(assume && Object.keys(assume).length > 0 ? { assumedParams: assume } : {}),
        ...(hasAnyExclude ? { excludedTransitions: excludes.labels } : {}),
        results, reachability, ...(emitSmtDir ? { smtFiles } : {}),
        totalDurationMs: Math.round(performance.now() - flowStart),
    };
}
export async function evaluateCasesInZ3(filePath, cases) {
    const flow = parseFlowsFromFile(filePath)[0];
    if (!flow)
        throw new Error(`No defineFlow found in ${filePath}`);
    const enc = createSmtEncoder(flow);
    const backend = getSolverBackend();
    const pNames = enc.paramNames("ev");
    const pre = enc.snapshotNames("ev_pre");
    const post = enc.snapshotNames("ev_post");
    const invVars = Object.fromEntries(flow.invariants.map((inv) => [inv.name, `ev_inv_${inv.name}`]));
    const preamble = [
        ...enc.paramDecls(pNames), ...enc.snapshotDecls(pre), ...enc.snapshotDecls(post),
        ...flow.invariants.map((inv) => `(declare-const ${invVars[inv.name]} Bool)`),
    ];
    const invBinds = flow.invariants.map((inv) => `(= ${invVars[inv.name]} ${enc.invariantExpr(inv, pre, pNames)})`);
    const invVarList = Object.values(invVars);
    const postVarList = enc.snapshotVarList(post);
    const queries = [];
    for (const c of cases) {
        const inst = enc.actionInstances.find((a) => a.t.name === c.action && (a.actorIndex === undefined ? c.actorIndex === undefined : a.actorIndex === (c.actorIndex ?? 0)));
        if (!inst)
            throw new Error(`Unknown action "${c.action}"`);
        const aNames = enc.argNames(inst.t, "eva");
        const pins = [
            ...flow.params.map((p) => `(= ${pNames[p.name]} ${enc.encodeValue(p.kind, c.params[p.name])})`),
            ...flow.fields.map((f) => `(= ${pre.s[f.name]} ${enc.encodeValue(f.kind, c.snapshot.s[f.name])})`),
            ...flow.actors.flatMap((g) => pre.actors[g.name].flatMap((av, i) => g.fields.map((f) => `(= ${av[f.name]} ${enc.encodeValue(f.kind, c.snapshot.actors[g.name][i][f.name])})`))),
            ...flow.records.flatMap((r) => pre.records[r.name].flatMap((rv, i) => r.fields.map((f) => `(= ${rv[f.name]} ${enc.encodeValue(f.kind, c.snapshot.records[r.name][i][f.name])})`))),
        ];
        const argPins = inst.t.args.map((a) => `(= ${aNames[a.name]} ${enc.encodeValue(a.kind, c.args[a.name])})`);
        queries.push({ decls: enc.argDecls(inst.t, aNames), assertions: [...pins, ...argPins, enc.transitionExpr(inst, pre, aNames, pNames, post)], getValues: postVarList }, { assertions: [...pins, ...invBinds], getValues: invVarList });
    }
    const batch = await backend.runBatch(preamble, queries);
    return cases.map((_, idx) => {
        const tRes = batch[idx * 2];
        const iRes = batch[idx * 2 + 1];
        return {
            enabled: tRes.status === "sat",
            nextSnapshot: tRes.status === "sat" && tRes.values ? enc.decodeValuesToSnapshot(tRes.values, post) : undefined,
            invariants: Object.fromEntries(flow.invariants.map((inv) => [inv.name, iRes.values?.get(invVars[inv.name]) === "true"])),
        };
    });
}
export async function diffFlowSources(base, head) {
    const start = performance.now();
    const bFlow = parseFlowsFromSource(base.source, base.label)[0];
    const hFlow = parseFlowsFromSource(head.source, head.label)[0];
    if (!bFlow || !hFlow)
        throw new Error("Both base and head sources must contain a defineFlow(...)");
    const baseEnc = createSmtEncoder(bFlow);
    const headEnc = createSmtEncoder(hFlow);
    const pNames = baseEnc.paramNames("d");
    const snap = baseEnc.snapshotNames("d");
    const preamble = [
        ...baseEnc.paramDecls(pNames), ...baseEnc.snapshotDecls(snap),
        ...[...baseEnc.paramAssertions(pNames), ...baseEnc.domainAssertions(snap)].map((a) => `(assert ${a})`),
    ];
    const valVars = [...Object.values(pNames), ...baseEnc.snapshotVarList(snap)];
    const baseMap = new Map(bFlow.invariants.map((i) => [i.name, i]));
    const headMap = new Map(hFlow.invariants.map((i) => [i.name, i]));
    const entries = [];
    const shared = [];
    const queries = [];
    for (const name of new Set([...baseMap.keys(), ...headMap.keys()])) {
        const bInv = baseMap.get(name), hInv = headMap.get(name);
        if (bInv && !hInv)
            entries.push({ name, status: "removed", baseSource: bInv.source });
        else if (!bInv && hInv)
            entries.push({ name, status: "added", headSource: hInv.source });
        else if (bInv && hInv) {
            shared.push(name);
            const bE = baseEnc.invariantExpr(bInv, snap, pNames);
            const hE = headEnc.invariantExpr(hInv, snap, pNames);
            queries.push({ assertions: [hE, `(not ${bE})`], getValues: valVars }, { assertions: [bE, `(not ${hE})`] });
        }
    }
    const batch = await getSolverBackend().runBatch(preamble, queries);
    shared.forEach((name, i) => {
        const weak = batch[i * 2], strong = batch[i * 2 + 1];
        const weakens = weak.status === "sat", tightens = strong.status === "sat";
        const status = !weakens && !tightens ? "equivalent" : !weakens ? "strengthened" : !tightens ? "weakened" : "incomparable";
        entries.push({
            name, status, baseSource: baseMap.get(name).source, headSource: headMap.get(name).source,
            weakeningWitness: weakens && weak.values
                ? { params: baseEnc.decodeValuesToParams(weak.values, pNames), snapshot: baseEnc.decodeValuesToSnapshot(weak.values, snap) }
                : undefined,
        });
    });
    return { flowName: hFlow.name, baseLabel: base.label, headLabel: head.label, entries, durationMs: Math.round(performance.now() - start) };
}
export const diffFlowFiles = (baseFile, headFile) => diffFlowSources({ source: fs.readFileSync(baseFile, "utf8"), label: baseFile }, { source: fs.readFileSync(headFile, "utf8"), label: headFile });
//# sourceMappingURL=verifier.js.map