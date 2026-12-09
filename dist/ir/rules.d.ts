/**
 * Pure JSON-serializable Layer 2 Rule Specification IR (`irVersion: 1`).
 *
 * Imports ONLY `./facts.js` — zero external or `typescript` dependencies.
 */
import type { Expr, FieldPath } from "./facts.js";
export interface LifecycleRuleSpec {
    readonly kind: "lifecycle";
    readonly field: FieldPath;
    readonly states?: readonly string[];
    readonly initial: readonly string[];
    readonly moves: Readonly<Record<string, readonly string[]>>;
    readonly legacy?: Readonly<Record<string, readonly string[]>>;
    readonly terminal?: readonly string[];
    /** Verified strictly by the analyzer — never trusted as an assumption. */
    readonly assertAtomic?: boolean;
    /** Optional handler-identity allowlist (`"generation:setGenerationStatus"` or `"file#symbol"`). */
    readonly allowedWriters?: readonly string[];
}
export interface RowPredicateSpec {
    readonly name: string;
    /** Extracted normalized expression over row fields (used by static Z3 prover). */
    readonly expr?: Expr;
    /** Original source text of the predicate for diagnostics/display. */
    readonly sourceText?: string;
}
export interface FrozenRuleSpec {
    readonly kind: "frozen";
    readonly name: string;
    readonly fields: readonly FieldPath[];
    readonly when?: Expr;
    readonly whenSourceText?: string;
}
export interface UniqueRuleSpec {
    readonly kind: "unique";
    readonly name: string;
    readonly fields: readonly FieldPath[];
    readonly where?: Expr;
    readonly whereSourceText?: string;
}
export interface ScopedRuleSpec {
    readonly kind: "scoped";
    readonly by: FieldPath;
    /** Optional ownership chain or accepted parent references. */
    readonly via?: readonly FieldPath[];
}
export interface AuditRuleSpec {
    readonly kind: "audit";
    readonly name: string;
    readonly description?: string;
    /** True only when a runtime hook has verified this rule in tests. */
    readonly runtimeWired?: boolean;
}
export interface EntityRulesSpec {
    readonly entity: string;
    readonly lifecycles: readonly LifecycleRuleSpec[];
    readonly rows: readonly RowPredicateSpec[];
    readonly frozen: readonly FrozenRuleSpec[];
    readonly unique: readonly UniqueRuleSpec[];
    readonly scoped?: ScopedRuleSpec;
    readonly audits: readonly AuditRuleSpec[];
}
export interface RulesSpec {
    readonly name: string;
    readonly sourceFile?: string;
    readonly entities: Readonly<Record<string, EntityRulesSpec>>;
}
export interface DialectOverrideConfig {
    readonly dialect?: "postgres" | "mysql" | "sqlite" | "sqlite-sync" | "d1" | "convex" | "supabase";
    readonly defaultIsolation?: "none" | "read_committed" | "repeatable_read" | "snapshot" | "serializable";
    readonly defaultWriteConflict?: "abort" | "none";
}
export interface MatcherCalleeSpec {
    readonly callee: string;
    readonly entity?: string;
    readonly entityArg?: number;
    readonly op?: "insert" | "patch" | "replace" | "upsert" | "delete" | "read";
    readonly idArg?: number;
    readonly dataArg?: number;
    readonly whereArg?: number;
}
export interface ScopeMatcherSpec {
    readonly callee: string;
    readonly atomicity: "none" | "batch" | "tx";
    readonly isolation: "none" | "read_committed" | "repeatable_read" | "snapshot" | "serializable";
    readonly writeConflict?: "abort" | "none";
    readonly span?: "statement" | "batch" | "interactive_tx" | "function" | "call";
}
export interface LockMatcherSpec {
    readonly callee: string;
    readonly entity?: string;
    readonly entityArg?: number;
    readonly keyArg?: number;
    readonly lockMode?: "for_update" | "for_no_key_update" | "for_share";
    readonly scopeEntities?: readonly string[];
}
export interface CustomMatcherConfig {
    readonly name: string;
    readonly reads?: readonly MatcherCalleeSpec[];
    readonly writes?: readonly MatcherCalleeSpec[];
    readonly scopes?: readonly ScopeMatcherSpec[];
    readonly locks?: readonly LockMatcherSpec[];
}
export interface InvarConfig {
    readonly rulesFile?: string;
    readonly baselineFile?: string;
    readonly dialect?: DialectOverrideConfig;
    readonly matchers?: readonly CustomMatcherConfig[];
    readonly exclude?: readonly string[];
}
//# sourceMappingURL=rules.d.ts.map