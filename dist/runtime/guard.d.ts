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
export declare class StoreInvariantError extends Error {
    readonly entity: string;
    readonly violated: readonly string[];
    readonly record?: Record<string, unknown>;
    readonly context?: string;
    constructor(entity: string, violated: readonly string[], record?: Record<string, unknown>, context?: string);
}
export interface StoreInvariantGuardOptions<Store = unknown> {
    readonly rules: RuntimeRulesMap;
    /**
     * Targeted reader for one entity (or specific mutated ids) — NEVER forces a full-table `.collect()`
     * unless the caller explicitly chooses to return all rows in a unit test DB.
     */
    readonly readEntity: (entity: string, hint?: {
        ids?: readonly unknown[];
        context?: string;
    }) => Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
    readonly store?: Store;
}
export interface StoreInvariantGuard {
    checkRecord(entity: string, record: Record<string, unknown>, context?: string): void;
    checkEntity(entity: string, hint?: {
        ids?: readonly unknown[];
        context?: string;
    }): Promise<void>;
    runAudits(entity?: string, context?: string): Promise<void>;
    checkAll(context?: string): Promise<void>;
    after<R>(fn: () => Promise<R> | R, opts?: {
        entities?: readonly string[];
        ids?: readonly unknown[];
        context?: string;
    }): Promise<R>;
}
export declare function createStoreInvariantGuard<Store = unknown>(options: StoreInvariantGuardOptions<Store>): StoreInvariantGuard;
/**
 * Stack-agnostic store wrapper for live test-DB verification (`RUNTIME` tier).
 * Uses the caller's targeted `readEntity` callback rather than forcing full-table scans.
 */
export declare function wrapStoreWithInvariantChecks<Store extends object>(store: Store, options: Omit<StoreInvariantGuardOptions<Store>, "store">): Store;
//# sourceMappingURL=guard.d.ts.map