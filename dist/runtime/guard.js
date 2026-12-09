/**
 * Generalized Runtime Invariant Guard (`src/runtime/guard.ts`).
 *
 * Pure JS/TS — ZERO `typescript` or ORM dependencies (safe in Cloudflare Workers / edge bundles).
 * Unifies `defineLaws`, `row()` checks, and `audit()` runtime hooks under `wrapStoreWithInvariantChecks`.
 */
export class StoreInvariantError extends Error {
    entity;
    violated;
    record;
    context;
    constructor(entity, violated, record, context) {
        const ctx = context ? ` (${context})` : "";
        const rec = record ? ` | record=${JSON.stringify(record)}` : "";
        super(`Invariant violation on "${entity}"${ctx}: ${violated.join(", ")}${rec}`);
        this.name = "StoreInvariantError";
        this.entity = entity;
        this.violated = violated;
        this.record = record;
        this.context = context;
    }
}
export function createStoreInvariantGuard(options) {
    const entities = Object.keys(options.rules);
    function checkRecord(entity, record, context) {
        const spec = options.rules[entity];
        if (!spec?.rows)
            return;
        const violated = [];
        for (const [name, fn] of Object.entries(spec.rows)) {
            if (!fn(record))
                violated.push(name);
        }
        if (violated.length > 0) {
            throw new StoreInvariantError(entity, violated, record, context);
        }
    }
    async function checkEntity(entity, hint) {
        const spec = options.rules[entity];
        if (!spec)
            return;
        if (spec.rows && Object.keys(spec.rows).length > 0) {
            const records = await options.readEntity(entity, hint);
            for (let i = 0; i < records.length; i++) {
                checkRecord(entity, records[i], hint?.context ? `${hint.context}[#${i}]` : `#${i}`);
            }
        }
        await runAudits(entity, hint?.context);
    }
    async function runAudits(entity, context) {
        const targets = entity ? [entity] : entities;
        for (const e of targets) {
            const audits = options.rules[e]?.audits;
            if (!audits)
                continue;
            for (const [name, fn] of Object.entries(audits)) {
                const res = await fn(options.store);
                if (res === false) {
                    throw new StoreInvariantError(e, [`audit:${name}`], undefined, context);
                }
                if (typeof res === "string" && res.length > 0) {
                    throw new StoreInvariantError(e, [`audit:${name} (${res})`], undefined, context);
                }
            }
        }
    }
    async function checkAll(context) {
        for (const e of entities) {
            await checkEntity(e, { context });
        }
    }
    async function after(fn, opts) {
        const result = await fn();
        const targets = opts?.entities ?? entities;
        for (const e of targets) {
            await checkEntity(e, { ids: opts?.ids, context: opts?.context });
        }
        return result;
    }
    return { checkRecord, checkEntity, runAudits, checkAll, after };
}
const WRITE_METHODS = new Set([
    "insert",
    "update",
    "delete",
    "patch",
    "replace",
    "create",
    "createMany",
    "updateMany",
    "upsert",
    "deleteMany",
    "execute",
    "run",
]);
function wrapThenable(value, onSettle) {
    if (!value || (typeof value !== "object" && typeof value !== "function"))
        return value;
    const obj = value;
    if (typeof obj.then === "function") {
        return Promise.resolve(value).then(async (resolved) => {
            await onSettle();
            return resolved;
        });
    }
    return new Proxy(obj, {
        get(target, prop) {
            if (prop === "then" && typeof target.then === "function") {
                return (onFulfilled, onRejected) => Promise.resolve(target)
                    .then(async (resolved) => {
                    await onSettle();
                    return resolved;
                })
                    .then(onFulfilled, onRejected);
            }
            const v = Reflect.get(target, prop);
            if (typeof v === "function") {
                return (...args) => wrapThenable(v.apply(target, args), onSettle);
            }
            return v;
        },
    });
}
/**
 * Stack-agnostic store wrapper for live test-DB verification (`RUNTIME` tier).
 * Uses the caller's targeted `readEntity` callback rather than forcing full-table scans.
 */
export function wrapStoreWithInvariantChecks(store, options) {
    const guard = createStoreInvariantGuard({ ...options, store });
    return new Proxy(store, {
        get(target, prop) {
            const value = Reflect.get(target, prop);
            const key = String(prop);
            if (typeof value === "function") {
                if (WRITE_METHODS.has(key)) {
                    return (...args) => wrapThenable(value.apply(target, args), () => guard.checkAll(`store.${key}`));
                }
                return value.bind(target);
            }
            if (value && typeof value === "object" && key in options.rules) {
                return new Proxy(value, {
                    get(mTarget, mProp) {
                        const mv = Reflect.get(mTarget, mProp);
                        const mKey = String(mProp);
                        if (typeof mv === "function" && WRITE_METHODS.has(mKey)) {
                            return (...args) => wrapThenable(mv.apply(mTarget, args), () => guard.checkEntity(key, { context: `store.${key}.${mKey}` }));
                        }
                        return typeof mv === "function" ? mv.bind(mTarget) : mv;
                    },
                });
            }
            return value;
        },
    });
}
//# sourceMappingURL=guard.js.map