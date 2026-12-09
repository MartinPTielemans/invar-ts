/**
 * Adapter contracts for `invar-ts` v0.9.0.
 *
 * Adapters are thin recognizers that plug into `src/extract/`. They may use the `typescript`
 * compiler API for syntax + symbol resolution, but carry ZERO runtime ORM dependencies.
 * They emit primitive facts only (never semantic judgments such as guard roles or auth status).
 */
import type ts from "typescript";
import type { Atomicity, AuthModel, EntitySchemaFact, Expr, ExternalEffect, ExternalKind, FieldPath, FieldWrite, GuardFact, Isolation, LockMode, OnNoMatch, ScopeSpanKind, SourceSpan, TypeBoundedOpaque, WriteConflict, WriteOp, EntrypointExposure, EnqueueMode } from "../ir/facts.js";
import type { CustomMatcherConfig, InvarConfig } from "../ir/rules.js";
import type { CallChain } from "../extract/ast.js";
import { constString } from "../extract/ast.js";
export type DialectName = "postgres" | "mysql" | "sqlite" | "sqlite-sync" | "d1" | "convex" | "supabase" | "unknown";
export interface ScopeDefaults {
    readonly atomicity: Atomicity;
    readonly isolation: Isolation;
    readonly writeConflict: WriteConflict;
    readonly span: ScopeSpanKind;
    readonly note: string;
}
/**
 * Per-dialect default table (spec §2). Overridable via `invar.config.ts` `dialect` and printed in
 * the report Assumptions header.
 */
export declare const DIALECT_DEFAULTS: {
    readonly "postgres.tx": {
        readonly atomicity: "tx";
        readonly isolation: "read_committed";
        readonly writeConflict: "none";
        readonly span: "interactive_tx";
        readonly note: "Postgres interactive tx (default READ COMMITTED): Prisma $transaction(async fn) / Drizzle db.transaction";
    };
    readonly "postgres.tx.repeatable_read": {
        readonly atomicity: "tx";
        readonly isolation: "repeatable_read";
        readonly writeConflict: "abort";
        readonly span: "interactive_tx";
        readonly note: "Postgres explicit REPEATABLE READ: first-updater abort on same-row conflict";
    };
    readonly "postgres.tx.serializable": {
        readonly atomicity: "tx";
        readonly isolation: "serializable";
        readonly writeConflict: "abort";
        readonly span: "interactive_tx";
        readonly note: "Postgres explicit SERIALIZABLE: full SSI";
    };
    readonly "mysql.tx": {
        readonly atomicity: "tx";
        readonly isolation: "repeatable_read";
        readonly writeConflict: "none";
        readonly span: "interactive_tx";
        readonly note: "MySQL/InnoDB interactive tx (default REPEATABLE READ): consistent reads do NOT abort lost updates";
    };
    readonly "mysql.tx.serializable": {
        readonly atomicity: "tx";
        readonly isolation: "serializable";
        readonly writeConflict: "abort";
        readonly span: "interactive_tx";
        readonly note: "MySQL/InnoDB explicit SERIALIZABLE: plain reads become locking reads (deadlock abort)";
    };
    readonly "sqlite.tx": {
        readonly atomicity: "tx";
        readonly isolation: "serializable";
        readonly writeConflict: "abort";
        readonly span: "interactive_tx";
        readonly note: "Local SQLite (better-sqlite3, libsql, bun:sqlite) tx: serializable single writer; sync drivers split async callbacks at the first await";
    };
    readonly "sqlite.tx.post-await": {
        readonly atomicity: "none";
        readonly isolation: "none";
        readonly writeConflict: "none";
        readonly span: "statement";
        readonly note: "Sync-driver SQLite async tx callback: statements after the first await run outside the transaction";
    };
    readonly "d1.statement": {
        readonly atomicity: "none";
        readonly isolation: "none";
        readonly writeConflict: "none";
        readonly span: "statement";
        readonly note: "Cloudflare D1 single statement: no interactive transactions";
    };
    readonly "d1.batch": {
        readonly atomicity: "batch";
        readonly isolation: "serializable";
        readonly writeConflict: "abort";
        readonly span: "batch";
        readonly note: "Cloudflare D1 db.batch: single SQLite tx; reads inside the batch are unavailable to later batch statements";
    };
    readonly "prisma.batch": {
        readonly atomicity: "batch";
        readonly isolation: "read_committed";
        readonly writeConflict: "none";
        readonly span: "batch";
        readonly note: "Prisma $transaction([...]): batch at the datasource default isolation";
    };
    readonly "convex.mutation": {
        readonly atomicity: "tx";
        readonly isolation: "serializable";
        readonly writeConflict: "abort";
        readonly span: "function";
        readonly note: "Convex mutation / internalMutation: full OCC";
    };
    readonly "convex.action": {
        readonly atomicity: "none";
        readonly isolation: "none";
        readonly writeConflict: "none";
        readonly span: "function";
        readonly note: "Convex action / httpAction: orchestrator across separate runQuery / runMutation scopes";
    };
    readonly "supabase.statement": {
        readonly atomicity: "none";
        readonly isolation: "none";
        readonly writeConflict: "none";
        readonly span: "statement";
        readonly note: "Supabase PostgREST: one statement per request; authModel rls (anon) vs app (service_role); .rpc() is OPAQUE";
    };
    readonly "autocommit.statement": {
        readonly atomicity: "none";
        readonly isolation: "none";
        readonly writeConflict: "none";
        readonly span: "statement";
        readonly note: "Outside an explicit transaction every statement autocommits on its own";
    };
};
export type DialectDefaultKey = keyof typeof DIALECT_DEFAULTS;
/** Default interactive-tx scope for a dialect, honoring an explicit isolation level when given. */
export declare function txDefaultsKey(dialect: DialectName, explicitIsolation?: Isolation): DialectDefaultKey;
/** Maps user-facing isolation spellings (`"Serializable"`, `"REPEATABLE READ"`, `"repeatable read"`) to IR. */
export declare function normalizeIsolation(text: string | undefined): Isolation | undefined;
/** Mutable entity record built during schema collection. */
export interface EntityBuilder {
    name: string;
    identity: FieldPath[];
    references: Array<{
        field: FieldPath;
        targetEntity: string;
        enforced: boolean;
    }>;
    uniqueness: Array<{
        name?: string;
        fields: FieldPath[];
        enforced: "constraint" | "none";
        nullsDistinct?: boolean;
        partialWhere?: Expr;
    }>;
    enumFields: Record<FieldPath, string[]>;
    nullableFields: FieldPath[];
    sourceFile?: string;
    /** Internal (not in IR): all known field paths (dotted for nested objects). */
    fields: FieldPath[];
    /** Internal (not in IR): nested object paths → direct child keys (for shallow-replace `absent` fill). */
    objectFields: Record<FieldPath, string[]>;
    /** Internal: physical table/collection name when it differs from `name`. */
    tableName?: string;
    /** Internal: physical column name → field name. */
    columnNames: Record<string, FieldPath>;
    /** Internal: which adapter registered the entity. */
    adapter: string;
    /** Internal: relation name → target entity (Drizzle `relations`, Prisma relation fields). */
    relations: Record<string, {
        target: string;
        many: boolean;
    }>;
}
export interface SchemaRegistry {
    readonly entities: Map<string, EntityBuilder>;
    /** Declaration node (e.g. `const invoices = sqliteTable(...)`) → entity name. */
    readonly byDeclaration: Map<ts.Node, string>;
    ensure(name: string, adapter: string, sourceFile?: string): EntityBuilder;
    /** Case-insensitive lookup by entity name or physical table name. */
    lookup(name: string): EntityBuilder | undefined;
}
export declare function freezeEntity(e: EntityBuilder): EntitySchemaFact;
export interface DetectContext {
    readonly ts: typeof ts;
    readonly program: ts.Program;
    readonly checker: ts.TypeChecker;
    readonly rootDir: string;
    readonly sourceFiles: readonly ts.SourceFile[];
    /** All module specifiers imported anywhere in the analyzed files. */
    readonly importSpecifiers: ReadonlySet<string>;
    /** Reads a project file (relative to `rootDir`), from the in-memory map or disk. */
    readFile(rel: string): string | undefined;
    /** Lists root-relative file paths under a root-relative directory (recursive). */
    listFiles(relDir: string): string[];
    readonly config?: InvarConfig;
}
export interface SchemaContext extends DetectContext {
    readonly registry: SchemaRegistry;
    readonly dialect: DialectName;
    rel(fileName: string): string;
    /** Predicate/expression parser for schema-level expressions (partial index `where`). */
    schemaExpr(node: ts.Expression, entity: string): Expr;
}
export type ConvexCtxKind = "mutation" | "query" | "action" | "none";
export interface FieldWritesResult {
    readonly fields: FieldWrite[];
    readonly opaqueSpreads: TypeBoundedOpaque[];
}
export interface FieldWriteOptions {
    /** `object`: nested object literals become dotted sub-field writes (Convex). `opaque`: JSON values. */
    readonly nested?: "object" | "opaque";
    /** Shallow-replace: schema-known sibling subfields omitted from a nested object become `absent`. */
    readonly shallowReplace?: boolean;
    /** Recognize Prisma `{ increment: n }`-style atomic operators. */
    readonly prismaOperators?: boolean;
    /** Column-reference resolver for `sql\`${t.count} + 1\`` atomic expressions. */
    readonly entity?: string;
}
/** Facilities the extractor provides to adapters while walking one function. */
export interface OpContext {
    readonly ts: typeof ts;
    readonly checker: ts.TypeChecker;
    readonly sourceFile: ts.SourceFile;
    /** Root-relative posix path of the current file. */
    readonly file: string;
    readonly dialect: DialectName;
    readonly registry: SchemaRegistry;
    readonly config?: InvarConfig;
    /** Convex ctx kind of the enclosing handler (from wrapper or `MutationCtx`/`ActionCtx` param type). */
    readonly convexCtx: ConvexCtxKind;
    /** Normalizes a value/boolean expression to IR `Expr`. */
    toExpr(node: ts.Expression): Expr;
    /** Normalizes a boolean predicate (handles `&&` splitting to conjuncts when `split`). */
    toPredicates(node: ts.Expression): Expr[];
    /** Field writes from an object literal / identifier / spread-bearing payload. */
    toFieldWrites(node: ts.Expression, options?: FieldWriteOptions): FieldWritesResult;
    /** Resolves a table/model reference expression to an entity name. */
    resolveEntity(node: ts.Expression): string | undefined;
    /** Resolves a column reference (`schema.invoices.status`, `invoices.status`) to entity + field. */
    resolveColumn(node: ts.Expression): {
        entity: string;
        path: FieldPath;
    } | undefined;
    /** True when the expression is (or aliases) a recognized store handle. */
    isStoreHandle(node: ts.Expression): boolean;
    /** Marks an expression as a store handle for this function (enables HandleEscape detection). */
    markStoreHandle(node: ts.Expression): void;
    /** Checker type text of the expression ("" if unavailable). */
    typeText(node: ts.Node): string;
    /** Possible property names of the expression's type (`"unbounded"` for any/index signatures). */
    possibleKeys(node: ts.Expression): readonly string[] | "unbounded";
    constString(node: ts.Expression | undefined): string | undefined;
    resolveConst(node: ts.Expression): ts.Expression;
    span(node: ts.Node): SourceSpan;
    /** Resolved Convex function id (`"module:fn"`) of a function reference like `internal.mod.fn`. */
    convexFunctionId(node: ts.Expression): string | undefined;
    /** True when the call resolves to a function body inside the analyzed files (helper summary applies). */
    resolvesToAnalyzedFunction(call: ts.CallExpression): boolean;
}
export interface RecognizedRead {
    readonly kind: "read";
    readonly entity: string;
    readonly predicates: readonly Expr[];
    readonly identityPredicates?: readonly Expr[];
    readonly fieldsRead?: readonly FieldPath[];
    readonly lockMode?: LockMode;
    /** Returns many rows (array) vs a single row/undefined. */
    readonly many?: boolean;
    /** Joined/included entities (`with` / `include`) — each becomes its own `Read`. */
    readonly joined?: ReadonlyArray<{
        readonly entity: string;
        readonly predicates?: readonly Expr[];
        readonly many?: boolean;
        readonly path: string;
    }>;
    readonly authModel?: AuthModel;
    /** Count/exists-style reads (`count()`, `exists`). */
    readonly existenceCheck?: boolean;
}
export interface RecognizedWrite {
    readonly kind: "write";
    readonly entity: string;
    readonly op: WriteOp;
    readonly fields: readonly FieldWrite[];
    readonly createFields?: readonly FieldWrite[];
    readonly onConflict?: {
        readonly target: readonly FieldPath[];
        readonly mode: "nothing" | "update";
        readonly updateFields?: readonly FieldWrite[];
        readonly updateGuards?: readonly GuardFact[];
    };
    /** In-statement `where` conjuncts (become `form: "where"` guards with a `statement` source). */
    readonly where: readonly Expr[];
    readonly identityPredicates?: readonly Expr[];
    readonly onNoMatch: OnNoMatch;
    /** Whether the statement yields an acknowledgement (rows/count) callers can branch on. */
    readonly yieldsAck: boolean;
    readonly opaqueSpreads?: readonly TypeBoundedOpaque[];
    readonly authModel?: AuthModel;
}
export interface RecognizedScope {
    readonly kind: "scope";
    /** `callback`: interactive tx whose body is `body`. `array`: batch over the statements in `body`. */
    readonly mode: "callback" | "array";
    readonly body: ts.Expression;
    readonly atomicity: Atomicity;
    readonly isolation: Isolation;
    readonly writeConflict: WriteConflict;
    readonly span: ScopeSpanKind;
    readonly isSavepoint?: boolean;
    /** Sync SQLite driver: split an `async` callback at its first `await`. */
    readonly splitAtFirstAwait?: boolean;
    readonly defaultsKey?: string;
    readonly label: string;
}
export interface RecognizedInvoke {
    readonly kind: "invoke";
    readonly callee: string;
    readonly resolvedCallee?: string;
    readonly sharesScopeWithCaller: boolean;
    readonly enqueue: EnqueueMode;
    /** Argument expressions; an object literal argument is expanded per property. */
    readonly args: readonly ts.Expression[];
}
export interface RecognizedExternal {
    readonly kind: "external";
    readonly externalKind: ExternalKind;
    readonly effect: ExternalEffect;
    readonly label: string;
}
export interface RecognizedEscape {
    readonly kind: "escape";
    readonly reason: string;
    readonly entities: readonly string[] | "all";
    readonly store?: string;
}
export type RecognizedOp = RecognizedRead | RecognizedWrite | RecognizedScope | RecognizedInvoke | RecognizedExternal | RecognizedEscape;
export interface DataAdapter {
    readonly name: string;
    /** True when the stack is present (imports / schema files). */
    detect(ctx: DetectContext): boolean;
    /** Dialect contributed by this adapter, if it can tell. */
    dialect?(ctx: DetectContext): DialectName | undefined;
    /** Registers entity schemas. */
    collectSchema?(ctx: SchemaContext): void;
    /** Recognizes a fluent chain (called once per chain top). */
    recognize(chain: CallChain, call: ts.CallExpression, ctx: OpContext): RecognizedOp | readonly RecognizedOp[] | undefined;
    /** Recognizes non-call store syntax (e.g. tagged templates). */
    recognizeNode?(node: ts.Node, ctx: OpContext): RecognizedOp | readonly RecognizedOp[] | undefined;
}
export interface EntrypointContext {
    readonly ts: typeof ts;
    readonly checker: ts.TypeChecker;
    readonly sourceFile: ts.SourceFile;
    readonly file: string;
    readonly rootDir: string;
}
export interface EntrypointMatch {
    readonly framework: string;
    readonly symbol: string;
    readonly exposure: EntrypointExposure;
    /** Client-supplied parameter names. */
    readonly clientParams: readonly string[];
    /** Recognized auth in the declaration itself (e.g. tRPC `protectedProcedure`, middleware). */
    readonly declaredAuth?: readonly string[];
    /** Convex ctx kind implied by the wrapper. */
    readonly convexCtx?: ConvexCtxKind;
    /** Convex function id (`module:fn`) when applicable. */
    readonly convexId?: string;
}
export interface EntrypointRecognizer {
    readonly name: string;
    recognize(fn: ts.FunctionLikeDeclaration, ctx: EntrypointContext): EntrypointMatch | undefined;
}
/**
 * Declarative, symbol-resolved custom matcher (from `invar.config.ts` `matchers`).
 *
 * ```ts
 * defineMatcher({
 *   name: "ledger",
 *   writes: [{ callee: "ledger.post", entity: "ledgerEntries", op: "insert", dataArg: 0 }],
 *   scopes: [{ callee: "withTx", atomicity: "tx", isolation: "serializable" }],
 *   locks: [{ callee: "lockRow", entityArg: 0, keyArg: 1, lockMode: "for_update" }],
 * })
 * ```
 */
export declare function defineMatcher(config: CustomMatcherConfig): DataAdapter;
/** Lowercase-first helper (`Invoice` → `invoice`). */
export declare function lowerFirst(s: string): string;
/** Text of the value awaited/returned by a chain top, unwrapping awaits. */
export declare function chainTopText(node: ts.Expression): string;
/** Re-exported for adapters to resolve string arguments uniformly. */
export { constString };
//# sourceMappingURL=types.d.ts.map