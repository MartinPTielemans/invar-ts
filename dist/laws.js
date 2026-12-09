export class LawViolationError extends Error {
    table;
    violated;
    row;
    context;
    constructor(table, violated, row, context) {
        const ctx = context ? ` (${context})` : "";
        super(`Law violation on "${table}"${ctx}: ${violated.join(", ")} | row=${JSON.stringify(row)}`);
        this.name = "LawViolationError";
        this.table = table;
        this.violated = violated;
        this.row = row;
        this.context = context;
    }
}
/**
 * Define a concise table-level "Law Book" of invariants that must hold on every persisted row.
 * Used both by `invar check-bypasses` (static bypass detection) and `createDbInvariantGuard` (live test DB checks).
 */
export function defineLaws(config) {
    const name = config.name ?? "LawBook";
    function checkRow(table, row) {
        const spec = config.tables[table];
        if (!spec)
            throw new Error(`[${name}] Unknown table "${table}"`);
        const violated = [];
        for (const [lawName, fn] of Object.entries(spec.invariants)) {
            if (!fn(row))
                violated.push(lawName);
        }
        return violated.length === 0 ? { ok: true } : { ok: false, violated };
    }
    function assertRow(table, row, context) {
        const res = checkRow(table, row);
        if (!res.ok)
            throw new LawViolationError(table, res.violated, row, context);
    }
    function assertRows(table, rows, context) {
        for (let i = 0; i < rows.length; i++) {
            assertRow(table, rows[i], context ? `${context}[row #${i}]` : `row #${i}`);
        }
    }
    return { name, tables: config.tables, checkRow, assertRow, assertRows };
}
/** Create a lightweight live test-DB invariant guard to verify real SQL rows after writes in Vitest/node:test. */
export function createDbInvariantGuard(options) {
    const tableNames = Object.keys(options.laws.tables);
    async function check(table, context) {
        const rows = await options.readRows(table);
        options.laws.assertRows(table, rows, context);
    }
    async function checkAll(context) {
        for (const t of tableNames) {
            await check(t, context);
        }
    }
    async function after(fn, opts) {
        const result = await fn();
        const targets = opts?.tables ?? tableNames;
        for (const t of targets) {
            await check(t, opts?.context);
        }
        return result;
    }
    return { check, checkAll, after };
}
const MUTATION_METHODS = new Set([
    "insert",
    "update",
    "delete",
    "create",
    "createMany",
    "updateMany",
    "upsert",
    "deleteMany",
    "execute",
    "run",
]);
function wrapThenable(value, guard, label) {
    if (!value || (typeof value !== "object" && typeof value !== "function"))
        return value;
    const obj = value;
    if (typeof obj.then === "function") {
        return Promise.resolve(value).then(async (resolved) => {
            await guard.checkAll(label);
            return resolved;
        });
    }
    return new Proxy(obj, {
        get(target, prop, receiver) {
            if (prop === "then" && typeof target.then === "function") {
                return (onFulfilled, onRejected) => Promise.resolve(target).then(async (resolved) => {
                    await guard.checkAll(label);
                    return resolved;
                }).then(onFulfilled, onRejected);
            }
            const v = Reflect.get(target, prop, receiver);
            if (typeof v === "function") {
                return (...args) => wrapThenable(v.apply(target, args), guard, `${label}.${String(prop)}`);
            }
            return v;
        },
    });
}
/**
 * Wrap a Drizzle, Prisma, or custom DB client in a test-only Proxy that automatically verifies
 * all Law Book invariants against the real DB after every write query settles.
 */
export function wrapDbWithInvariantChecks(db, options) {
    const guard = createDbInvariantGuard(options);
    return new Proxy(db, {
        get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver);
            const key = String(prop);
            if (typeof value === "function") {
                if (MUTATION_METHODS.has(key)) {
                    return (...args) => wrapThenable(value.apply(target, args), guard, `db.${key}`);
                }
                return value.bind(target);
            }
            // Prisma-style model delegates: db.invoice.update(...)
            if (value && typeof value === "object" && key in options.laws.tables) {
                return new Proxy(value, {
                    get(mTarget, mProp, mReceiver) {
                        const mv = Reflect.get(mTarget, mProp, mReceiver);
                        const mKey = String(mProp);
                        if (typeof mv === "function" && MUTATION_METHODS.has(mKey)) {
                            return (...args) => wrapThenable(mv.apply(mTarget, args), guard, `db.${key}.${mKey}`);
                        }
                        return typeof mv === "function" ? mv.bind(mTarget) : mv;
                    },
                });
            }
            return value;
        },
    });
}
//# sourceMappingURL=laws.js.map