export function defineFlow(config) {
    const transitions = typeof config.transitions === "function" ? config.transitions({ on: (def) => def }) : config.transitions;
    function derive(inst) {
        const out = {};
        if (config.derived) {
            const ctx = { s: inst.s, p: inst.p, actors: inst.actors, records: (inst.records ?? {}) };
            for (const [k, fn] of Object.entries(config.derived))
                out[k] = fn(ctx);
        }
        return out;
    }
    function checkInvariants(inst) {
        const d = derive(inst);
        const violated = Object.entries(config.invariants)
            .filter(([, fn]) => !fn({ s: inst.s, p: inst.p, d, actors: inst.actors, records: (inst.records ?? {}) }))
            .map(([name]) => name);
        return violated.length === 0 ? { ok: true } : { ok: false, violated };
    }
    function createInitial(p) {
        for (const [k, spec] of Object.entries(config.params ?? {})) {
            const val = p[k];
            if (spec.enum) {
                if (typeof val !== "string" || !spec.enum.includes(val)) {
                    throw new Error(`[${config.name}] Invalid enum param "${k}"=${JSON.stringify(val)}`);
                }
            }
            else if (spec.type === "bool") {
                if (typeof val !== "boolean")
                    throw new Error(`[${config.name}] Param "${k}" must be boolean`);
            }
            else if (typeof val !== "number" || !Number.isInteger(val) || (spec.min !== undefined && val < spec.min) || (spec.max !== undefined && val > spec.max)) {
                throw new Error(`[${config.name}] Invalid param "${k}"=${val}`);
            }
        }
        if (config.paramConstraints && !config.paramConstraints(p)) {
            throw new Error(`[${config.name}] Params violate paramConstraints`);
        }
        const rawS = typeof config.initial === "function" ? { ...config.initial(p) } : { ...config.initial };
        const s = (rawS.status === undefined && config.states.length === 1
            ? { status: config.states[0], ...rawS }
            : rawS);
        const actors = Object.fromEntries(Object.entries(config.actors ?? {}).map(([k, def]) => [
            k,
            Array.from({ length: def.count }, (_, idx) => typeof def.initial === "function" ? { ...def.initial(idx, p) } : { ...def.initial }),
        ]));
        const records = Object.fromEntries(Object.entries(config.records ?? {}).map(([k, def]) => [
            k,
            Array.from({ length: def.count }, (_, idx) => typeof def.initial === "function" ? { ...def.initial(idx, p) } : { ...def.initial }),
        ]));
        return { s, p, actors, records };
    }
    function validateArgs(inst, t, args) {
        if (!t.args)
            return null;
        const recs = (inst.records ?? {});
        for (const [aName, spec] of Object.entries(t.args)) {
            const val = args?.[aName];
            if (Array.isArray(spec)) {
                if (typeof val !== "string" || !spec.includes(val))
                    return `Invalid enum arg "${aName}"=${JSON.stringify(val)}`;
            }
            else if (spec === "bool") {
                if (typeof val !== "boolean")
                    return `Arg "${aName}" must be boolean`;
            }
            else if (spec === "int") {
                if (typeof val !== "number" || !Number.isInteger(val))
                    return `Arg "${aName}" must be integer`;
            }
            else if (typeof spec === "object" && spec !== null) {
                const sSpec = spec;
                if (sSpec.type === "bool") {
                    if (typeof val !== "boolean")
                        return `Arg "${aName}" must be boolean`;
                }
                else if (sSpec.type === "enum") {
                    if (typeof val !== "string" || !sSpec.enum.includes(val))
                        return `Invalid enum arg "${aName}"=${JSON.stringify(val)}`;
                }
                else if (sSpec.type === "index") {
                    const table = recs[sSpec.record];
                    if (typeof val !== "number" || !Number.isInteger(val) || !table || val < 0 || val >= table.length) {
                        return `Arg "${aName}"=${val} out of bounds for record "${sSpec.record}"`;
                    }
                }
                else if (sSpec.type === "int") {
                    if (typeof val !== "number" ||
                        !Number.isInteger(val) ||
                        (sSpec.min !== undefined && val < sSpec.min) ||
                        (sSpec.max !== undefined && val > sSpec.max)) {
                        return `Arg "${aName}"=${val} out of bounds`;
                    }
                }
            }
        }
        return null;
    }
    function buildCtx(inst, t, opts) {
        const list = t.actor ? inst.actors[t.actor] : undefined;
        const idx = opts?.actorIndex ?? 0;
        if (list && (idx < 0 || idx >= list.length))
            throw new Error(`[${config.name}] Invalid actorIndex ${idx}`);
        return {
            s: inst.s,
            args: opts?.args ?? {},
            p: inst.p,
            d: derive(inst),
            actors: inst.actors,
            records: (inst.records ?? {}),
            actor: (list ? list[idx] : undefined),
            actorIndex: (list ? idx : undefined),
            others: (list ? list.filter((_, i) => i !== idx) : []),
        };
    }
    function resolveRecordTargets(inst, t, ctx) {
        if (!t.applyRecords)
            return [];
        const recs = (inst.records ?? {});
        const out = [];
        for (const [k, spec] of Object.entries(t.applyRecords)) {
            if (!spec)
                continue;
            const list = recs[k];
            if (!list)
                return `Unknown record table "${k}"`;
            if (spec.all) {
                out.push({ key: k, mode: "all", spec });
            }
            else if (spec.where) {
                out.push({ key: k, mode: "where", spec });
            }
            else if (spec.at) {
                const idx = spec.at(ctx);
                if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= list.length) {
                    return `Record update index ${idx} out of bounds for "${k}"`;
                }
                out.push({ key: k, mode: "at", idx, spec });
            }
            else {
                return `Record update for "${k}" must specify at, where, or all: true`;
            }
        }
        return out;
    }
    const fromMatches = (from, status) => {
        const resolved = status ?? (config.states.length === 1 ? config.states[0] : undefined);
        if (resolved === undefined)
            return false;
        return typeof from === "string" ? from === resolved : from.includes(resolved);
    };
    function applyRaw(inst, action, opts) {
        const t = transitions[action];
        if (!t || !fromMatches(t.from, inst.s.status))
            throw new Error(`[${config.name}] Transition "${String(action)}" not allowed from "${inst.s.status}"`);
        const argErr = validateArgs(inst, t, opts?.args);
        if (argErr)
            throw new Error(`[${config.name}] ${argErr}`);
        const ctx = buildCtx(inst, t, opts);
        if (t.guard && !t.guard(ctx))
            throw new Error(`[${config.name}] Guard rejected "${String(action)}"`);
        const recordTargets = resolveRecordTargets(inst, t, ctx);
        if (typeof recordTargets === "string")
            throw new Error(`[${config.name}] ${recordTargets}`);
        const applied = t.apply ? t.apply(ctx) : inst.s;
        const nextActors = { ...inst.actors };
        if (t.actor && t.applyActor) {
            const key = t.actor;
            const idx = opts?.actorIndex ?? 0;
            const updated = t.applyActor(ctx);
            nextActors[key] = inst.actors[key].map((item, i) => (i === idx ? { ...updated } : item));
        }
        const recs = (inst.records ?? {});
        const nextRecords = { ...recs };
        for (const target of recordTargets) {
            const { key, mode, idx, spec } = target;
            if (mode === "all") {
                nextRecords[key] = recs[key].map((item, rowIdx) => ({ ...spec.update({ ...ctx, record: item, index: rowIdx }) }));
            }
            else if (mode === "where") {
                nextRecords[key] = recs[key].map((item, rowIdx) => spec.where({ ...ctx, record: item, index: rowIdx })
                    ? { ...spec.update({ ...ctx, record: item, index: rowIdx }) }
                    : item);
            }
            else {
                const updated = spec.update({ ...ctx, record: recs[key][idx], index: idx });
                nextRecords[key] = recs[key].map((item, i) => (i === idx ? { ...updated } : item));
            }
        }
        return { s: { ...applied, status: t.to ?? applied.status }, p: inst.p, actors: nextActors, records: nextRecords };
    }
    return {
        name: config.name,
        ...(config.source ? { source: config.source } : {}),
        states: config.states,
        ...(config.params ? { params: config.params } : {}),
        ...(config.actors ? { actors: config.actors } : {}),
        ...(config.records ? { records: config.records } : {}),
        transitions,
        initUnchecked: (...a) => createInitial((a[0] ?? {})),
        init(...a) {
            const inst = createInitial((a[0] ?? {}));
            const inv = checkInvariants(inst);
            if (!inv.ok)
                throw new Error(`[${config.name}] Initial state violates: ${inv.violated.join(", ")}`);
            return inst;
        },
        derive,
        can(inst, action, ...opts) {
            const t = transitions[action];
            if (!t || !fromMatches(t.from, inst.s.status))
                return false;
            if (validateArgs(inst, t, opts[0]?.args))
                return false;
            const ctx = buildCtx(inst, t, opts[0]);
            if (t.guard && !t.guard(ctx))
                return false;
            if (typeof resolveRecordTargets(inst, t, ctx) === "string")
                return false;
            return true;
        },
        stepUnchecked: (inst, action, ...opts) => applyRaw(inst, action, opts[0]),
        step(inst, action, ...opts) {
            const next = applyRaw(inst, action, opts[0]);
            const inv = checkInvariants(next);
            if (!inv.ok)
                throw new Error(`[${config.name}] Invariant violation after "${String(action)}": ${inv.violated.join(", ")}`);
            return next;
        },
        checkInvariants,
    };
}
//# sourceMappingURL=flow.js.map