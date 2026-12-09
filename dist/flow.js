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
    function validateParams(p) {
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
    }
    function createInitial(p) {
        validateParams(p);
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
    function hydrate(input, opts) {
        const p = (input.p ?? {});
        validateParams(p);
        const base = createInitial(p);
        const rawS = { ...input.s };
        const resolvedStatus = (rawS.status ?? (config.states.length === 1 ? config.states[0] : undefined));
        if (resolvedStatus === undefined || !config.states.includes(resolvedStatus)) {
            throw new Error(`[${config.name}] Invalid hydrated status ${JSON.stringify(rawS.status)} (expected one of: ${config.states.join(", ")})`);
        }
        const s = { ...rawS, status: resolvedStatus };
        const actors = { ...base.actors };
        if (input.actors) {
            for (const [k, def] of Object.entries(config.actors ?? {})) {
                const provided = input.actors[k];
                if (provided !== undefined) {
                    if (provided.length !== def.count) {
                        throw new Error(`[${config.name}] Hydrated actor group "${k}" has length ${provided.length}, expected ${def.count}`);
                    }
                    actors[k] = provided.map((row) => ({ ...row }));
                }
            }
        }
        const records = { ...(base.records ?? {}) };
        if (input.records) {
            for (const [k, def] of Object.entries(config.records ?? {})) {
                const provided = input.records[k];
                if (provided !== undefined) {
                    if (provided.length !== def.count) {
                        throw new Error(`[${config.name}] Hydrated record table "${k}" has length ${provided.length}, expected ${def.count}`);
                    }
                    records[k] = provided.map((row) => ({ ...row }));
                }
            }
        }
        const inst = { s, p, actors, records };
        if (opts?.verifyInvariants !== false) {
            const inv = checkInvariants(inst);
            if (!inv.ok)
                throw new Error(`[${config.name}] Hydrated state violates: ${inv.violated.join(", ")}`);
        }
        return inst;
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
    function tryApplyRaw(inst, action, opts) {
        const t = transitions[action];
        if (!t) {
            return { ok: false, reason: "unknown_transition", message: `[${config.name}] Unknown transition "${String(action)}"` };
        }
        if (!fromMatches(t.from, inst.s.status)) {
            return { ok: false, reason: "invalid_status", message: `[${config.name}] Transition "${String(action)}" not allowed from "${inst.s.status}"` };
        }
        if (t.actor) {
            const list = inst.actors[t.actor];
            const idx = opts?.actorIndex ?? 0;
            if (!list || idx < 0 || idx >= list.length) {
                return { ok: false, reason: "invalid_actor_index", message: `[${config.name}] Invalid actorIndex ${idx}` };
            }
        }
        const argErr = validateArgs(inst, t, opts?.args);
        if (argErr) {
            return { ok: false, reason: "invalid_args", message: `[${config.name}] ${argErr}` };
        }
        const ctx = buildCtx(inst, t, opts);
        if (t.guard && !t.guard(ctx)) {
            return { ok: false, reason: "guard_rejected", message: `[${config.name}] Guard rejected "${String(action)}"` };
        }
        const recordTargets = resolveRecordTargets(inst, t, ctx);
        if (typeof recordTargets === "string") {
            return { ok: false, reason: "invalid_record_target", message: `[${config.name}] ${recordTargets}` };
        }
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
        const next = { s: { ...applied, status: t.to ?? applied.status }, p: inst.p, actors: nextActors, records: nextRecords };
        return { ok: true, next };
    }
    function applyRaw(inst, action, opts) {
        const res = tryApplyRaw(inst, action, opts);
        if (!res.ok)
            throw new Error(res.message);
        return res.next;
    }
    const normalizedProtects = config.protects
        ? Array.isArray(config.protects)
            ? config.protects
            : [config.protects]
        : undefined;
    function tryStep(inst, action, ...opts) {
        const res = tryApplyRaw(inst, action, opts[0]);
        if (!res.ok)
            return res;
        const inv = checkInvariants(res.next);
        if (!inv.ok) {
            return {
                ok: false,
                reason: "invariant_violated",
                message: `[${config.name}] Invariant violation after "${String(action)}": ${inv.violated.join(", ")}`,
                violated: inv.violated,
            };
        }
        return { ok: true, next: res.next, derived: derive(res.next) };
    }
    function bindStore(adapter) {
        const runInTx = (fn) => adapter.transaction ? adapter.transaction(fn) : fn(undefined);
        async function exec(id, action, ...opts) {
            return runInTx(async (tx) => {
                const loaded = await adapter.load(id, tx);
                if (!loaded) {
                    return {
                        ok: false,
                        reason: "not_found",
                        message: `[${config.name}] Record "${String(id)}" not found`,
                    };
                }
                let inst;
                try {
                    inst = hydrate(loaded, { verifyInvariants: adapter.verifyOnLoad ?? true });
                }
                catch (err) {
                    return {
                        ok: false,
                        reason: "hydrated_invariant_violated",
                        message: err instanceof Error ? err.message : String(err),
                    };
                }
                const stepRes = tryStep(inst, action, ...opts);
                if (!stepRes.ok)
                    return stepRes;
                const saved = await adapter.save(id, stepRes.next, tx);
                return { ok: true, next: stepRes.next, derived: stepRes.derived, saved };
            });
        }
        async function execOrThrow(id, action, ...opts) {
            const res = await exec(id, action, ...opts);
            if (!res.ok)
                throw new Error(res.message);
            return { next: res.next, derived: res.derived, saved: res.saved };
        }
        return { exec, execOrThrow };
    }
    return {
        name: config.name,
        ...(config.source ? { source: config.source } : {}),
        ...(normalizedProtects ? { protects: normalizedProtects } : {}),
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
        hydrate,
        bindStore,
        derive,
        can(inst, action, ...opts) {
            const t = transitions[action];
            if (!t || !fromMatches(t.from, inst.s.status))
                return false;
            if (t.actor) {
                const list = inst.actors[t.actor];
                const idx = opts[0]?.actorIndex ?? 0;
                if (!list || idx < 0 || idx >= list.length)
                    return false;
            }
            if (validateArgs(inst, t, opts[0]?.args))
                return false;
            const ctx = buildCtx(inst, t, opts[0]);
            if (t.guard && !t.guard(ctx))
                return false;
            if (typeof resolveRecordTargets(inst, t, ctx) === "string")
                return false;
            return true;
        },
        allowedTransitions(inst, opts) {
            const allowed = [];
            for (const [k, t] of Object.entries(transitions)) {
                if (!fromMatches(t.from, inst.s.status))
                    continue;
                // Parameterized transitions can't be guard-evaluated without args, so treat as status-eligible.
                if (t.args && Object.keys(t.args).length > 0) {
                    allowed.push(k);
                    continue;
                }
                if (t.actor) {
                    const list = inst.actors[t.actor];
                    if (!list || list.length === 0)
                        continue;
                    const indices = opts?.actorIndex !== undefined ? [opts.actorIndex] : list.map((_, idx) => idx);
                    const ok = indices.some((idx) => {
                        if (idx < 0 || idx >= list.length)
                            return false;
                        const ctx = buildCtx(inst, t, { actorIndex: idx });
                        if (t.guard && !t.guard(ctx))
                            return false;
                        return typeof resolveRecordTargets(inst, t, ctx) !== "string";
                    });
                    if (ok)
                        allowed.push(k);
                }
                else {
                    const ctx = buildCtx(inst, t);
                    if (t.guard && !t.guard(ctx))
                        continue;
                    if (typeof resolveRecordTargets(inst, t, ctx) === "string")
                        continue;
                    allowed.push(k);
                }
            }
            return allowed;
        },
        stepUnchecked: (inst, action, ...opts) => applyRaw(inst, action, opts[0]),
        step(inst, action, ...opts) {
            const next = applyRaw(inst, action, opts[0]);
            const inv = checkInvariants(next);
            if (!inv.ok)
                throw new Error(`[${config.name}] Invariant violation after "${String(action)}": ${inv.violated.join(", ")}`);
            return next;
        },
        tryStep,
        checkInvariants,
    };
}
//# sourceMappingURL=flow.js.map