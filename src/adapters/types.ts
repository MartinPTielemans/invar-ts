/**
 * Adapter contracts for `invar-ts` v0.9.0.
 *
 * Adapters are thin recognizers that plug into `src/extract/`. They may use the `typescript`
 * compiler API for syntax + symbol resolution, but carry ZERO runtime ORM dependencies.
 * They emit primitive facts only (never semantic judgments such as guard roles or auth status).
 */

import type ts from "typescript";
import type {
  Atomicity,
  AuthModel,
  EntitySchemaFact,
  Expr,
  ExternalEffect,
  ExternalKind,
  FieldPath,
  FieldWrite,
  GuardFact,
  Isolation,
  LockMode,
  OnNoMatch,
  ScopeSpanKind,
  SourceSpan,
  TypeBoundedOpaque,
  WriteConflict,
  WriteOp,
  EntrypointExposure,
  EnqueueMode,
} from "../ir/facts.js";
import type { CustomMatcherConfig, InvarConfig } from "../ir/rules.js";
import type { CallChain } from "../extract/ast.js";
import { constString, dottedName, unwrapAwait, unwrapExpr, isInlineFunction } from "../extract/ast.js";

// ───────────────────────────── Dialects ─────────────────────────────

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
export const DIALECT_DEFAULTS = {
  "postgres.tx": {
    atomicity: "tx",
    isolation: "read_committed",
    writeConflict: "none",
    span: "interactive_tx",
    note: "Postgres interactive tx (default READ COMMITTED): Prisma $transaction(async fn) / Drizzle db.transaction",
  },
  "postgres.tx.repeatable_read": {
    atomicity: "tx",
    isolation: "repeatable_read",
    writeConflict: "abort",
    span: "interactive_tx",
    note: "Postgres explicit REPEATABLE READ: first-updater abort on same-row conflict",
  },
  "postgres.tx.serializable": {
    atomicity: "tx",
    isolation: "serializable",
    writeConflict: "abort",
    span: "interactive_tx",
    note: "Postgres explicit SERIALIZABLE: full SSI",
  },
  "mysql.tx": {
    atomicity: "tx",
    isolation: "repeatable_read",
    writeConflict: "none",
    span: "interactive_tx",
    note: "MySQL/InnoDB interactive tx (default REPEATABLE READ): consistent reads do NOT abort lost updates",
  },
  "mysql.tx.serializable": {
    atomicity: "tx",
    isolation: "serializable",
    writeConflict: "abort",
    span: "interactive_tx",
    note: "MySQL/InnoDB explicit SERIALIZABLE: plain reads become locking reads (deadlock abort)",
  },
  "sqlite.tx": {
    atomicity: "tx",
    isolation: "serializable",
    writeConflict: "abort",
    span: "interactive_tx",
    note: "Local SQLite (better-sqlite3, libsql, bun:sqlite) tx: serializable single writer; sync drivers split async callbacks at the first await",
  },
  "sqlite.tx.post-await": {
    atomicity: "none",
    isolation: "none",
    writeConflict: "none",
    span: "statement",
    note: "Sync-driver SQLite async tx callback: statements after the first await run outside the transaction",
  },
  "d1.statement": {
    atomicity: "none",
    isolation: "none",
    writeConflict: "none",
    span: "statement",
    note: "Cloudflare D1 single statement: no interactive transactions",
  },
  "d1.batch": {
    atomicity: "batch",
    isolation: "serializable",
    writeConflict: "abort",
    span: "batch",
    note: "Cloudflare D1 db.batch: single SQLite tx; reads inside the batch are unavailable to later batch statements",
  },
  "prisma.batch": {
    atomicity: "batch",
    isolation: "read_committed",
    writeConflict: "none",
    span: "batch",
    note: "Prisma $transaction([...]): batch at the datasource default isolation",
  },
  "convex.mutation": {
    atomicity: "tx",
    isolation: "serializable",
    writeConflict: "abort",
    span: "function",
    note: "Convex mutation / internalMutation: full OCC",
  },
  "convex.action": {
    atomicity: "none",
    isolation: "none",
    writeConflict: "none",
    span: "function",
    note: "Convex action / httpAction: orchestrator across separate runQuery / runMutation scopes",
  },
  "supabase.statement": {
    atomicity: "none",
    isolation: "none",
    writeConflict: "none",
    span: "statement",
    note: "Supabase PostgREST: one statement per request; authModel rls (anon) vs app (service_role); .rpc() is OPAQUE",
  },
  "autocommit.statement": {
    atomicity: "none",
    isolation: "none",
    writeConflict: "none",
    span: "statement",
    note: "Outside an explicit transaction every statement autocommits on its own",
  },
} as const satisfies Record<string, ScopeDefaults>;

export type DialectDefaultKey = keyof typeof DIALECT_DEFAULTS;

/** Default interactive-tx scope for a dialect, honoring an explicit isolation level when given. */
export function txDefaultsKey(dialect: DialectName, explicitIsolation?: Isolation): DialectDefaultKey {
  switch (dialect) {
    case "postgres":
    case "supabase":
    case "unknown":
      if (explicitIsolation === "serializable") return "postgres.tx.serializable";
      if (explicitIsolation === "repeatable_read" || explicitIsolation === "snapshot") return "postgres.tx.repeatable_read";
      return "postgres.tx";
    case "mysql":
      return explicitIsolation === "serializable" ? "mysql.tx.serializable" : "mysql.tx";
    case "sqlite":
    case "sqlite-sync":
    case "d1":
      return "sqlite.tx";
    case "convex":
      return "convex.mutation";
  }
}

/** Maps user-facing isolation spellings (`"Serializable"`, `"REPEATABLE READ"`, `"repeatable read"`) to IR. */
export function normalizeIsolation(text: string | undefined): Isolation | undefined {
  if (!text) return undefined;
  const t = text.toLowerCase().replace(/[\s_-]+/g, "");
  if (t.includes("serializable")) return "serializable";
  if (t.includes("repeatableread")) return "repeatable_read";
  if (t.includes("snapshot")) return "snapshot";
  if (t.includes("readcommitted")) return "read_committed";
  if (t.includes("readuncommitted")) return "read_committed";
  return undefined;
}

// ───────────────────────────── Schema registry ─────────────────────────────

/** Mutable entity record built during schema collection. */
export interface EntityBuilder {
  name: string;
  identity: FieldPath[];
  references: Array<{ field: FieldPath; targetEntity: string; enforced: boolean }>;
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
  relations: Record<string, { target: string; many: boolean }>;
}

export interface SchemaRegistry {
  readonly entities: Map<string, EntityBuilder>;
  /** Declaration node (e.g. `const invoices = sqliteTable(...)`) → entity name. */
  readonly byDeclaration: Map<ts.Node, string>;
  ensure(name: string, adapter: string, sourceFile?: string): EntityBuilder;
  /** Case-insensitive lookup by entity name or physical table name. */
  lookup(name: string): EntityBuilder | undefined;
}

export function freezeEntity(e: EntityBuilder): EntitySchemaFact {
  return {
    name: e.name,
    identity: [...e.identity],
    references: e.references.map((r) => ({ ...r })),
    uniqueness: e.uniqueness.map((u) => ({ ...u, fields: [...u.fields] })),
    enumFields: Object.fromEntries(Object.entries(e.enumFields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    nullableFields: [...new Set(e.nullableFields)].sort(),
    ...(e.sourceFile ? { sourceFile: e.sourceFile } : {}),
  };
}

// ───────────────────────────── Contexts ─────────────────────────────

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
  resolveColumn(node: ts.Expression): { entity: string; path: FieldPath } | undefined;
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

// ───────────────────────────── Recognized operations ─────────────────────────────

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
  readonly joined?: ReadonlyArray<{ readonly entity: string; readonly predicates?: readonly Expr[]; readonly many?: boolean; readonly path: string }>;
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

export type RecognizedOp =
  | RecognizedRead
  | RecognizedWrite
  | RecognizedScope
  | RecognizedInvoke
  | RecognizedExternal
  | RecognizedEscape;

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

// ───────────────────────────── Entrypoints ─────────────────────────────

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

// ───────────────────────────── defineMatcher ─────────────────────────────

function matchesCallee(spec: string, call: ts.CallExpression, ctx: OpContext): boolean {
  const text = dottedName(call.expression);
  if (text === spec) return true;
  if (text && text.endsWith(`.${spec}`)) return true;
  // Symbol-resolved: the callee's declared name matches the spec's last segment, and
  // the declaration lives in a module whose path contains the spec's qualifier (if any).
  const last = spec.split(".").pop()!;
  const qualifier = spec.includes(".") ? spec.slice(0, spec.lastIndexOf(".")) : undefined;
  try {
    let sym = ctx.checker.getSymbolAtLocation(unwrapExpr(call.expression));
    if (sym && sym.flags & ctx.ts.SymbolFlags.Alias) sym = ctx.checker.getAliasedSymbol(sym);
    if (!sym || sym.name !== last) return false;
    if (!qualifier) return true;
    const fq = ctx.checker.getFullyQualifiedName(sym);
    return fq.includes(qualifier);
  } catch {
    return false;
  }
}

function argAt(call: ts.CallExpression, i: number | undefined): ts.Expression | undefined {
  return i === undefined ? undefined : call.arguments[i];
}

function objectPredicates(node: ts.Expression | undefined, entity: string, ctx: OpContext): Expr[] {
  if (!node) return [];
  const obj = ctx.resolveConst(node);
  if (!ctx.ts.isObjectLiteralExpression(obj)) return [{ kind: "opaque", reason: "matcher where argument is not an object literal", exprText: node.getText() }];
  const out: Expr[] = [];
  for (const p of obj.properties) {
    if (ctx.ts.isPropertyAssignment(p) || ctx.ts.isShorthandPropertyAssignment(p)) {
      const key = p.name.getText().replace(/^["']|["']$/g, "");
      const value = ctx.ts.isPropertyAssignment(p) ? p.initializer : p.name;
      out.push({ kind: "binary", op: "===", left: { kind: "field", path: key, entity }, right: ctx.toExpr(value) });
    }
  }
  return out;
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
export function defineMatcher(config: CustomMatcherConfig): DataAdapter {
  return {
    name: `custom:${config.name}`,
    detect: () => true,
    recognize(_chain, call, ctx) {
      for (const s of config.scopes ?? []) {
        if (!matchesCallee(s.callee, call, ctx)) continue;
        const body = [...call.arguments].reverse().find((a) => isInlineFunction(unwrapExpr(a)) || ctx.ts.isIdentifier(a));
        if (!body) continue;
        return {
          kind: "scope",
          mode: "callback",
          body,
          atomicity: s.atomicity,
          isolation: s.isolation,
          writeConflict: s.writeConflict ?? (s.isolation === "serializable" ? "abort" : "none"),
          span: s.span ?? (s.atomicity === "batch" ? "batch" : s.atomicity === "tx" ? "interactive_tx" : "call"),
          label: `${config.name}:${s.callee}`,
        };
      }
      const entityOf = (spec: { entity?: string; entityArg?: number }): string | undefined =>
        spec.entity ?? ctx.constString(argAt(call, spec.entityArg)) ?? (spec.entityArg !== undefined && call.arguments[spec.entityArg] ? ctx.resolveEntity(call.arguments[spec.entityArg]!) : undefined);
      const identity = (entity: string, idArg: number | undefined): Expr[] => {
        const id = argAt(call, idArg);
        if (!id) return [];
        const idField = ctx.registry.lookup(entity)?.identity[0] ?? "id";
        return [{ kind: "binary", op: "===", left: { kind: "field", path: idField, entity }, right: ctx.toExpr(id) }];
      };
      for (const l of config.locks ?? []) {
        if (!matchesCallee(l.callee, call, ctx)) continue;
        const entity = entityOf(l);
        if (!entity) continue;
        const preds = identity(entity, l.keyArg);
        return { kind: "read", entity, predicates: preds, identityPredicates: preds, lockMode: l.lockMode ?? "for_update" };
      }
      for (const r of config.reads ?? []) {
        if (!matchesCallee(r.callee, call, ctx)) continue;
        const entity = entityOf(r);
        if (!entity) continue;
        const idPreds = identity(entity, r.idArg);
        return { kind: "read", entity, predicates: [...idPreds, ...objectPredicates(argAt(call, r.whereArg), entity, ctx)], identityPredicates: idPreds };
      }
      for (const w of config.writes ?? []) {
        if (!matchesCallee(w.callee, call, ctx)) continue;
        const entity = entityOf(w);
        if (!entity) continue;
        const op = w.op && w.op !== "read" ? w.op : "patch";
        const data = argAt(call, w.dataArg);
        const fw = data ? ctx.toFieldWrites(data) : { fields: [], opaqueSpreads: [] };
        const idPreds = identity(entity, w.idArg);
        return {
          kind: "write",
          entity,
          op,
          fields: fw.fields,
          where: objectPredicates(argAt(call, w.whereArg), entity, ctx),
          identityPredicates: idPreds,
          onNoMatch: "void",
          yieldsAck: false,
          opaqueSpreads: fw.opaqueSpreads,
        };
      }
      return undefined;
    },
  };
}

// ───────────────────────────── Small shared helpers ─────────────────────────────

/** Lowercase-first helper (`Invoice` → `invoice`). */
export function lowerFirst(s: string): string {
  return s.length === 0 ? s : s[0]!.toLowerCase() + s.slice(1);
}

/** Text of the value awaited/returned by a chain top, unwrapping awaits. */
export function chainTopText(node: ts.Expression): string {
  return unwrapAwait(node).getText();
}

/** Re-exported for adapters to resolve string arguments uniformly. */
export { constString };
