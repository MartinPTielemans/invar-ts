/**
 * Generalized Runtime Invariant Guard (`src/runtime/guard.ts`).
 *
 * Pure JS/TS — ZERO `typescript` or ORM dependencies (safe in Cloudflare Workers / edge bundles).
 * Unifies `defineLaws`, `row()` checks, and `audit()` runtime hooks under `wrapStoreWithInvariantChecks`.
 */

export type RowPredicateFn<Row extends Record<string, unknown> = Record<string, unknown>> = (row: Row) => boolean;

export type AuditFn<Store = unknown> = (store: Store) => Promise<boolean | string | void> | boolean | string | void;

export interface RuntimeEntityRules<Row extends Record<string, unknown> = Record<string, unknown>> {
  readonly rows?: Readonly<Record<string, RowPredicateFn<Row>>>;
  readonly audits?: Readonly<Record<string, AuditFn<any>>>;
}

export type RuntimeRulesMap = Readonly<Record<string, RuntimeEntityRules<any>>>;

export class StoreInvariantError extends Error {
  readonly entity: string;
  readonly violated: readonly string[];
  readonly record?: Record<string, unknown>;
  readonly context?: string;

  constructor(entity: string, violated: readonly string[], record?: Record<string, unknown>, context?: string) {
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

export interface StoreInvariantGuardOptions<Store = unknown> {
  readonly rules: RuntimeRulesMap;
  /**
   * Targeted reader for one entity (or specific mutated ids) — NEVER forces a full-table `.collect()`
   * unless the caller explicitly chooses to return all rows in a unit test DB.
   */
  readonly readEntity: (
    entity: string,
    hint?: { ids?: readonly unknown[]; context?: string },
  ) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
  readonly store?: Store;
}

export interface StoreInvariantGuard {
  checkRecord(entity: string, record: Record<string, unknown>, context?: string): void;
  checkEntity(entity: string, hint?: { ids?: readonly unknown[]; context?: string }): Promise<void>;
  runAudits(entity?: string, context?: string): Promise<void>;
  checkAll(context?: string): Promise<void>;
  after<R>(
    fn: () => Promise<R> | R,
    opts?: { entities?: readonly string[]; ids?: readonly unknown[]; context?: string },
  ): Promise<R>;
}

export function createStoreInvariantGuard<Store = unknown>(
  options: StoreInvariantGuardOptions<Store>,
): StoreInvariantGuard {
  const entities = Object.keys(options.rules);

  function checkRecord(entity: string, record: Record<string, unknown>, context?: string): void {
    const spec = options.rules[entity];
    if (!spec?.rows) return;
    const violated: string[] = [];
    for (const [name, fn] of Object.entries(spec.rows)) {
      if (!fn(record)) violated.push(name);
    }
    if (violated.length > 0) {
      throw new StoreInvariantError(entity, violated, record, context);
    }
  }

  async function checkEntity(entity: string, hint?: { ids?: readonly unknown[]; context?: string }): Promise<void> {
    const spec = options.rules[entity];
    if (!spec) return;
    if (spec.rows && Object.keys(spec.rows).length > 0) {
      const records = await options.readEntity(entity, hint);
      for (let i = 0; i < records.length; i++) {
        checkRecord(entity, records[i], hint?.context ? `${hint.context}[#${i}]` : `#${i}`);
      }
    }
    await runAudits(entity, hint?.context);
  }

  async function runAudits(entity?: string, context?: string): Promise<void> {
    const targets = entity ? [entity] : entities;
    for (const e of targets) {
      const audits = options.rules[e]?.audits;
      if (!audits) continue;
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

  async function checkAll(context?: string): Promise<void> {
    for (const e of entities) {
      await checkEntity(e, { context });
    }
  }

  async function after<R>(
    fn: () => Promise<R> | R,
    opts?: { entities?: readonly string[]; ids?: readonly unknown[]; context?: string },
  ): Promise<R> {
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

function wrapThenable(value: unknown, onSettle: () => Promise<void>): unknown {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return value;
  const obj = value as Record<string | symbol, unknown>;
  if (typeof obj.then === "function") {
    return Promise.resolve(value).then(async (resolved) => {
      await onSettle();
      return resolved;
    });
  }
  return new Proxy(obj, {
    get(target, prop) {
      if (prop === "then" && typeof target.then === "function") {
        return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          Promise.resolve(target)
            .then(async (resolved) => {
              await onSettle();
              return resolved;
            })
            .then(onFulfilled, onRejected);
      }
      const v = Reflect.get(target, prop);
      if (typeof v === "function") {
        return (...args: unknown[]) => wrapThenable(v.apply(target, args), onSettle);
      }
      return v;
    },
  });
}

/**
 * Stack-agnostic store wrapper for live test-DB verification (`RUNTIME` tier).
 * Uses the caller's targeted `readEntity` callback rather than forcing full-table scans.
 */
export function wrapStoreWithInvariantChecks<Store extends object>(
  store: Store,
  options: Omit<StoreInvariantGuardOptions<Store>, "store">,
): Store {
  const guard = createStoreInvariantGuard({ ...options, store });
  return new Proxy(store, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      const key = String(prop);
      if (typeof value === "function") {
        if (WRITE_METHODS.has(key)) {
          return (...args: unknown[]) =>
            wrapThenable(value.apply(target, args), () => guard.checkAll(`store.${key}`));
        }
        return value.bind(target);
      }
      if (value && typeof value === "object" && key in options.rules) {
        return new Proxy(value as Record<string, unknown>, {
          get(mTarget, mProp) {
            const mv = Reflect.get(mTarget, mProp);
            const mKey = String(mProp);
            if (typeof mv === "function" && WRITE_METHODS.has(mKey)) {
              return (...args: unknown[]) =>
                wrapThenable(mv.apply(mTarget, args), () => guard.checkEntity(key, { context: `store.${key}.${mKey}` }));
            }
            return typeof mv === "function" ? mv.bind(mTarget) : mv;
          },
        });
      }
      return value;
    },
  });
}
