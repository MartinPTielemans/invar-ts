/**
 * Pure, JSON-serializable Primitive Facts IR (`irVersion: 1`).
 *
 * ZERO IMPORTS allowed in `src/ir/`.
 * Adapters and extractors emit ONLY primitive facts defined here — never semantic judgments
 * (`guard.class`, `guard.role`, `authChecked`, or schema-level `occ_read`).
 */
export declare const IR_VERSION: 1;
export type FieldPath = string;
export type ScopeId = string;
export type BlockId = string;
export type ReadId = string;
export type WriteId = string;
export type InvokeId = string;
export type ExternalId = string;
export type EntrypointId = string;
export interface SourceSpan {
    readonly file: string;
    readonly line: number;
    readonly col: number;
    readonly endLine?: number;
    readonly endCol?: number;
}
export type Atomicity = "none" | "batch" | "tx";
export type Isolation = "none" | "read_committed" | "repeatable_read" | "snapshot" | "serializable";
export type WriteConflict = "abort" | "none";
export type ScopeSpanKind = "statement" | "batch" | "interactive_tx" | "function" | "call";
export type AuthModel = "app" | "rls" | "unknown";
export type LockMode = "for_update" | "for_no_key_update" | "for_share";
export type StepRef = {
    readonly kind: "read";
    readonly id: ReadId;
} | {
    readonly kind: "write";
    readonly id: WriteId;
} | {
    readonly kind: "invoke";
    readonly id: InvokeId;
} | {
    readonly kind: "external";
    readonly id: ExternalId;
} | {
    readonly kind: "await";
    readonly span: SourceSpan;
} | {
    readonly kind: "return";
    readonly ok: boolean;
    readonly span: SourceSpan;
} | {
    readonly kind: "throw";
    readonly span: SourceSpan;
};
export interface BasicBlock {
    readonly id: BlockId;
    readonly steps: readonly StepRef[];
    readonly succs: readonly BlockId[];
}
export interface ScopeFact {
    readonly id: ScopeId;
    readonly parentId?: ScopeId;
    readonly handler: string;
    readonly file: string;
    readonly atomicity: Atomicity;
    readonly isolation: Isolation;
    readonly writeConflict: WriteConflict;
    readonly span: ScopeSpanKind;
    readonly isSavepoint?: boolean;
    readonly authModel: AuthModel;
    readonly dialect?: string;
    readonly entryBlock: BlockId;
    readonly blocks: readonly BasicBlock[];
    readonly sourceSpan: SourceSpan;
}
export type BinaryOp = "===" | "!==" | "<" | "<=" | ">" | ">=" | "&&" | "||" | "+" | "-" | "*" | "/";
export type UnaryOp = "!" | "-";
export type Expr = {
    readonly kind: "literal";
    readonly value: string | number | boolean;
} | {
    readonly kind: "null";
} | {
    readonly kind: "absent";
} | {
    readonly kind: "field";
    readonly path: FieldPath;
    readonly readId?: ReadId;
    readonly entity?: string;
} | {
    readonly kind: "param";
    readonly name: string;
    readonly originReadId?: ReadId;
} | {
    readonly kind: "var";
    readonly name: string;
    readonly nonNull?: boolean;
    readonly valueType?: "string" | "number" | "boolean" | "date" | "unknown";
} | {
    readonly kind: "unary";
    readonly op: UnaryOp;
    readonly arg: Expr;
} | {
    readonly kind: "binary";
    readonly op: BinaryOp;
    readonly left: Expr;
    readonly right: Expr;
} | {
    readonly kind: "in";
    readonly target: Expr;
    readonly values: readonly (string | number | boolean)[];
} | {
    readonly kind: "opaque";
    readonly reason: string;
    readonly exprText?: string;
    readonly possibleKeys?: readonly string[] | "unbounded";
};
export interface TypeBoundedOpaque {
    readonly kind: "opaque";
    readonly possibleKeys: readonly string[] | "unbounded";
    readonly reason: string;
    readonly exprText?: string;
}
export type FieldValue = Expr | TypeBoundedOpaque;
export type GuardSource = {
    readonly kind: "statement";
} | {
    readonly kind: "read";
    readonly readId: ReadId;
} | {
    readonly kind: "param";
    readonly name: string;
    readonly originReadId?: ReadId;
} | {
    readonly kind: "opaque";
    readonly reason: string;
};
export type GuardForm = "where" | "if_throw" | "if_return" | "filter_skip";
export interface GuardFact {
    readonly predicate: Expr;
    /** Canonicalized (deduped & sorted) non-empty dependency cone; extraction failure emits `[{ kind: "opaque", ... }]`. */
    readonly sources: readonly GuardSource[];
    readonly form: GuardForm;
    readonly span?: SourceSpan;
}
export interface ReadFact {
    readonly id: ReadId;
    readonly entity: string;
    readonly scopeId: ScopeId;
    readonly blockId: BlockId;
    readonly lockMode?: LockMode;
    readonly predicates: readonly Expr[];
    readonly identityPredicates: readonly Expr[];
    readonly fieldsRead: readonly FieldPath[];
    readonly existenceCheck?: boolean;
    readonly span: SourceSpan;
}
export interface FieldWrite {
    readonly path: FieldPath;
    readonly when?: Expr;
    readonly value: FieldValue;
    /** Optional direct read provenance for RHS terms (e.g. counter `row.count + 1`). */
    readonly readSources?: readonly {
        readonly readId: ReadId;
        readonly path: FieldPath;
    }[];
    /** True when the write uses a DB-side atomic update expression like `sql\`count + 1\`` or `{ increment: 1 }`. */
    readonly atomicSqlExpr?: boolean;
}
export interface OnConflictSpec {
    readonly target: readonly FieldPath[];
    readonly mode: "nothing" | "update";
    readonly updateFields?: readonly FieldWrite[];
    readonly updateGuards?: readonly GuardFact[];
}
export type WriteOp = "insert" | "patch" | "replace" | "upsert" | "delete";
export type OnNoMatch = "throws" | "returns_empty" | "void";
export type AckUse = "ignored" | "branched" | "returned" | "unknown";
export interface InlineWaiver {
    readonly rule: string;
    readonly reason: string;
    readonly span: SourceSpan;
}
export interface WriteFact {
    readonly id: WriteId;
    readonly op: WriteOp;
    readonly entity: string;
    readonly scopeId: ScopeId;
    readonly blockId: BlockId;
    readonly handler: string;
    /** For `insert`/`patch`/`replace`/`delete`. For `upsert`, use `createFields` + `onConflict`. */
    readonly fields: readonly FieldWrite[];
    readonly createFields?: readonly FieldWrite[];
    readonly onConflict?: OnConflictSpec;
    readonly guards: readonly GuardFact[];
    readonly identityPredicates: readonly Expr[];
    readonly onNoMatch: OnNoMatch;
    readonly ackUse: AckUse;
    readonly ackBranch?: BlockId;
    readonly hasConflictReread?: boolean;
    /** Non-empty when a dynamic spread or opaque payload was encountered on this write. */
    readonly opaqueSpreads?: readonly TypeBoundedOpaque[];
    readonly waivers?: readonly InlineWaiver[];
    readonly span: SourceSpan;
}
export type EnqueueMode = "transactional" | "immediate" | "none";
export interface InvokeArgFlow {
    readonly paramIndex: number;
    readonly paramName?: string;
    readonly originReadId?: ReadId;
    readonly originField?: FieldPath;
    readonly fromClientInput?: boolean;
}
export interface InvokeFact {
    readonly id: InvokeId;
    readonly callee: string;
    readonly resolvedCallee?: string;
    readonly callerScopeId: ScopeId;
    readonly blockId: BlockId;
    readonly sharesScopeWithCaller: boolean;
    readonly enqueue: EnqueueMode;
    readonly argFlow: readonly InvokeArgFlow[];
    readonly span: SourceSpan;
}
export type ExternalKind = "http" | "sdk" | "email" | "storage" | "unknown";
export type ExternalEffect = "read" | "write" | "unknown";
export interface ExternalFact {
    readonly id: ExternalId;
    readonly kind: ExternalKind;
    readonly effect: ExternalEffect;
    readonly scopeId: ScopeId;
    readonly blockId: BlockId;
    readonly label: string;
    readonly span: SourceSpan;
}
export type EntrypointExposure = "public" | "internal" | "webhook" | "cron" | "unknown";
export interface EntrypointFact {
    readonly id: EntrypointId;
    readonly symbol: string;
    readonly file: string;
    readonly exposure: EntrypointExposure;
    readonly scopeId: ScopeId;
    /** Direct or 2-hop recognized auth/session helper names invoked before data access. */
    readonly authCalls: readonly string[];
    /** Client-supplied parameters (e.g. route params / validated input / Convex args). */
    readonly clientParams: readonly string[];
    readonly span: SourceSpan;
}
export interface ReferenceFact {
    readonly field: FieldPath;
    readonly targetEntity: string;
    readonly enforced: boolean;
}
export interface UniquenessFact {
    readonly name?: string;
    readonly fields: readonly FieldPath[];
    readonly enforced: "constraint" | "none";
    readonly nullsDistinct?: boolean;
    readonly partialWhere?: Expr;
}
export interface EntitySchemaFact {
    readonly name: string;
    readonly identity: readonly FieldPath[];
    readonly references: readonly ReferenceFact[];
    readonly uniqueness: readonly UniquenessFact[];
    readonly enumFields: Readonly<Record<FieldPath, readonly string[]>>;
    readonly nullableFields: readonly FieldPath[];
    readonly sourceFile?: string;
}
export interface HandleEscapeFact {
    readonly file: string;
    readonly line: number;
    readonly reason: string;
    readonly store?: string;
    readonly entities: readonly string[] | "all";
}
export interface AssumptionsFact {
    readonly adapters: readonly string[];
    readonly entrypoints: readonly string[];
    readonly dialect?: string;
    readonly defaults: readonly string[];
    readonly notes: readonly string[];
}
export interface FactsIR {
    readonly irVersion: typeof IR_VERSION;
    readonly rootDir: string;
    readonly filesScanned: number;
    readonly assumptions: AssumptionsFact;
    readonly entities: Readonly<Record<string, EntitySchemaFact>>;
    readonly scopes: readonly ScopeFact[];
    readonly reads: readonly ReadFact[];
    readonly writes: readonly WriteFact[];
    readonly invokes: readonly InvokeFact[];
    readonly externals: readonly ExternalFact[];
    readonly entrypoints: readonly EntrypointFact[];
    readonly handleEscapes: readonly HandleEscapeFact[];
}
//# sourceMappingURL=facts.d.ts.map