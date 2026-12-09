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
    checkRow<K extends keyof T & string>(table: K, row: Record<string, unknown>): {
        ok: true;
    } | {
        ok: false;
        violated: string[];
    };
    assertRow<K extends keyof T & string>(table: K, row: Record<string, unknown>, context?: string): void;
    assertRows<K extends keyof T & string>(table: K, rows: readonly Record<string, unknown>[], context?: string): void;
}
export declare class LawViolationError extends Error {
    readonly table: string;
    readonly violated: readonly string[];
    readonly row: Record<string, unknown>;
    readonly context?: string;
    constructor(table: string, violated: readonly string[], row: Record<string, unknown>, context?: string);
}
/**
 * Define a concise table-level "Law Book" of invariants that must hold on every persisted row.
 * Used both by `invar check-bypasses` (static bypass detection) and `createDbInvariantGuard` (live test DB checks).
 */
export declare function defineLaws<const T extends LawBookTables>(config: LawBookConfig<T>): CompiledLawBook<T>;
export interface DbInvariantGuardOptions<T extends LawBookTables> {
    readonly laws: CompiledLawBook<T>;
    /** Fetch current persisted rows for a table (e.g. `(t) => db.select().from(schema[t])`). */
    readonly readRows: (table: keyof T & string) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
}
export interface DbInvariantGuard<T extends LawBookTables> {
    check(table: keyof T & string, context?: string): Promise<void>;
    checkAll(context?: string): Promise<void>;
    /** Wrap an async operation so all specified tables (or all tables) are verified right after it finishes. */
    after<R>(fn: () => Promise<R> | R, opts?: {
        tables?: readonly (keyof T & string)[];
        context?: string;
    }): Promise<R>;
}
/** Create a lightweight live test-DB invariant guard to verify real SQL rows after writes in Vitest/node:test. */
export declare function createDbInvariantGuard<T extends LawBookTables>(options: DbInvariantGuardOptions<T>): DbInvariantGuard<T>;
/**
 * Wrap a Drizzle, Prisma, or custom DB client in a test-only Proxy that automatically verifies
 * all Law Book invariants against the real DB after every write query settles.
 */
export declare function wrapDbWithInvariantChecks<Db extends object, T extends LawBookTables>(db: Db, options: DbInvariantGuardOptions<T>): Db;
//# sourceMappingURL=laws.d.ts.map