export function defineFlow(config) {
    const transitions = typeof config.transitions === "function" ? config.transitions({ on: (def) => def }) : config.transitions;
    function derive(inst) {
        const out = {};
        if (config.derived) {
            const ctx = { s: inst.s, p: inst.p, actors: inst.actors };
            for (const [k, fn] of Object.entries(config.derived))
                out[k] = fn(ctx);
        }
        return out;
    }
    function checkInvariants(inst) {
        const d = derive(inst);
        const violated = Object.entries(config.invariants)
            .filter(([, fn]) => !fn({ s: inst.s, p: inst.p, d, actors: inst.actors }))
            .map(([name]) => name);
        return violated.length === 0 ? { ok: true } : { ok: false, violated };
    }
    function createInitial(p) {
        for (const [k, spec] of Object.entries(config.params ?? {})) {
            const val = p[k];
            if (spec.type === "bool") {
                if (typeof val !== "boolean")
                    throw new Error(`[${config.name}] Param "${k}" must be boolean`);
            }
            else if (typeof val !== "number" || !Number.isInteger(val) || (spec.min !== undefined && val < spec.min) || (spec.max !== undefined && val > spec.max)) {
                throw new Error(`[${config.name}] Invalid param "${k}"=${val}`);
            }
        }
        const s = typeof config.initial === "function" ? { ...config.initial(p) } : { ...config.initial };
        const actors = Object.fromEntries(Object.entries(config.actors ?? {}).map(([k, def]) => [k, Array.from({ length: def.count }, () => ({ ...def.initial }))]));
        return { s, p, actors };
    }
    function buildCtx(inst, t, opts) {
        const list = t.actor ? inst.actors[t.actor] : undefined;
        const idx = opts?.actorIndex ?? 0;
        if (list && (idx < 0 || idx >= list.length))
            throw new Error(`[${config.name}] Invalid actorIndex ${idx}`);
        return {
            s: inst.s, args: opts?.args ?? {}, p: inst.p, d: derive(inst), actors: inst.actors,
            actor: (list ? list[idx] : undefined),
            others: (list ? list.filter((_, i) => i !== idx) : []),
        };
    }
    function applyRaw(inst, action, opts) {
        const t = transitions[action];
        if (!t || !t.from.includes(inst.s.status))
            throw new Error(`[${config.name}] Transition "${String(action)}" not allowed from "${inst.s.status}"`);
        const ctx = buildCtx(inst, t, opts);
        if (t.guard && !t.guard(ctx))
            throw new Error(`[${config.name}] Guard rejected "${String(action)}"`);
        const applied = t.apply(ctx);
        const nextActors = { ...inst.actors };
        if (t.actor && t.applyActor) {
            const key = t.actor;
            const idx = opts?.actorIndex ?? 0;
            const updated = t.applyActor(ctx);
            nextActors[key] = inst.actors[key].map((item, i) => (i === idx ? { ...updated } : item));
        }
        return { s: { ...applied, status: t.to ?? applied.status }, p: inst.p, actors: nextActors };
    }
    return {
        name: config.name,
        states: config.states,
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
            if (!t || !t.from.includes(inst.s.status))
                return false;
            return t.guard ? t.guard(buildCtx(inst, t, opts[0])) : true;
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