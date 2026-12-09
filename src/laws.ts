export type RowLawFn<Row extends Record<string, unknown> = Record<string, unknown>> = (row: Row) => boolean;

export interface TableLawSpec<Row extends Record<string, unknown> = Record<string, unknown>> {
  /** Columns governed by this law book (used by `invar check-bypasses` when checking direct DB mutations). */
  readonly columns?: readonly (keyof Row & string)[];
  /** Relative file paths allowed to perform direct mutations on this table (e.g. migration/store files). */
  readonly allowedFiles?: readonly string[];
  /** Invariants that must hold on every persisted row of this table. */
  readonly invariants: Record<string, RowLawFn<Row>>;
}

export type LawBookTables = Record<string, TableLawSpec<any>>;

export interface LawBookConfig<T extends LawBookTables = LawBookTables> {
  readonly name?: string;
  readonly tables: T;
}

export interface CompiledLawBook<T extends LawBookTables = LawBookTables> {
  readonly name: string;
  readonly tables: T;
  checkRow<K extends keyof T & string>(
    table: K,
    row: Record<string, unknown>,
  ): { ok: true } | { ok: false; violated: string[] };
  assertRow<K extends keyof T & string>(table: K, row: Record<string, unknown>, context?: string): void;
  assertRows<K extends keyof T & string>(table: K, rows: readonly Record<string, unknown>[], context?: string): void;
}

export class LawViolationError extends Error {
  readonly table: string;
  readonly violated: readonly string[];
  readonly row: Record<string, unknown>;
  readonly context?: string;

  constructor(table: string, violated: readonly string[], row: Record<string, unknown>, context?: string) {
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
export function defineLaws<const T extends LawBookTables>(config: LawBookConfig<T>): CompiledLawBook<T> {
  const name = config.name ?? "LawBook";

  function checkRow<K extends keyof T & string>(
    table: K,
    row: Record<string, unknown>,
  ): { ok: true } | { ok: false; violated: string[] } {
    const spec = config.tables[table];
    if (!spec) throw new Error(`[${name}] Unknown table "${table}"`);
    const violated: string[] = [];
    for (const [lawName, fn] of Object.entries(spec.invariants)) {
      if (!fn(row)) violated.push(lawName);
    }
    return violated.length === 0 ? { ok: true } : { ok: false, violated };
  }

  function assertRow<K extends keyof T & string>(table: K, row: Record<string, unknown>, context?: string): void {
    const res = checkRow(table, row);
    if (!res.ok) throw new LawViolationError(table, res.violated, row, context);
  }

  function assertRows<K extends keyof T & string>(
    table: K,
    rows: readonly Record<string, unknown>[],
    context?: string,
  ): void {
    for (let i = 0; i < rows.length; i++) {
      assertRow(table, rows[i], context ? `${context}[row #${i}]` : `row #${i}`);
    }
  }

  return { name, tables: config.tables, checkRow, assertRow, assertRows };
}

export interface DbInvariantGuardOptions<T extends LawBookTables> {
  readonly laws: CompiledLawBook<T>;
  /** Fetch current persisted rows for a table (e.g. `(t) => db.select().from(schema[t])`). */
  readonly readRows: (table: keyof T & string) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
}

export interface DbInvariantGuard<T extends LawBookTables> {
  check(table: keyof T & string, context?: string): Promise<void>;
  checkAll(context?: string): Promise<void>;
  /** Wrap an async operation so all specified tables (or all tables) are verified right after it finishes. */
  after<R>(fn: () => Promise<R> | R, opts?: { tables?: readonly (keyof T & string)[]; context?: string }): Promise<R>;
}

/** Create a lightweight live test-DB invariant guard to verify real SQL rows after writes in Vitest/node:test. */
export function createDbInvariantGuard<T extends LawBookTables>(
  options: DbInvariantGuardOptions<T>,
): DbInvariantGuard<T> {
  const tableNames = Object.keys(options.laws.tables) as (keyof T & string)[];

  async function check(table: keyof T & string, context?: string): Promise<void> {
    const rows = await options.readRows(table);
    options.laws.assertRows(table, rows, context);
  }

  async function checkAll(context?: string): Promise<void> {
    for (const t of tableNames) {
      await check(t, context);
    }
  }

  async function after<R>(
    fn: () => Promise<R> | R,
    opts?: { tables?: readonly (keyof T & string)[]; context?: string },
  ): Promise<R> {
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

function wrapThenable<T extends LawBookTables>(
  value: unknown,
  guard: DbInvariantGuard<T>,
  label: string,
): unknown {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return value;
  const obj = value as Record<string | symbol, unknown>;
  if (typeof obj.then === "function") {
    return Promise.resolve(value).then(async (resolved) => {
      await guard.checkAll(label);
      return resolved;
    });
  }
  return new Proxy(obj, {
    get(target, prop, receiver) {
      if (prop === "then" && typeof target.then === "function") {
        return (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          Promise.resolve(target).then(async (resolved) => {
            await guard.checkAll(label);
            return resolved;
          }).then(onFulfilled, onRejected);
      }
      const v = Reflect.get(target, prop, receiver);
      if (typeof v === "function") {
        return (...args: unknown[]) => wrapThenable(v.apply(target, args), guard, `${label}.${String(prop)}`);
      }
      return v;
    },
  });
}

/**
 * Wrap a Drizzle, Prisma, or custom DB client in a test-only Proxy that automatically verifies
 * all Law Book invariants against the real DB after every write query settles.
 */
export function wrapDbWithInvariantChecks<Db extends object, T extends LawBookTables>(
  db: Db,
  options: DbInvariantGuardOptions<T>,
): Db {
  const guard = createDbInvariantGuard(options);
  return new Proxy(db, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      const key = String(prop);
      if (typeof value === "function") {
        if (MUTATION_METHODS.has(key)) {
          return (...args: unknown[]) => wrapThenable(value.apply(target, args), guard, `db.${key}`);
        }
        return value.bind(target);
      }
      // Prisma-style model delegates: db.invoice.update(...)
      if (value && typeof value === "object" && key in options.laws.tables) {
        return new Proxy(value as Record<string, unknown>, {
          get(mTarget, mProp, mReceiver) {
            const mv = Reflect.get(mTarget, mProp, mReceiver);
            const mKey = String(mProp);
            if (typeof mv === "function" && MUTATION_METHODS.has(mKey)) {
              return (...args: unknown[]) => wrapThenable(mv.apply(mTarget, args), guard, `db.${key}.${mKey}`);
            }
            return typeof mv === "function" ? mv.bind(mTarget) : mv;
          },
        });
      }
      return value;
    },
  });
}
