/**
 * Value / guard normalization: TS expressions → IR `Expr` / `TypeBoundedOpaque`, guard dependency
 * cones (`GuardSource[]`), field-write payloads (conditional spreads, incrementally built patch
 * objects, ternaries), and inline `// invar-allow` waivers.
 */
import ts from "typescript";
import type { Expr, FieldWrite, GuardSource, InlineWaiver, ReadId, TypeBoundedOpaque } from "../ir/facts.js";
import type { FieldWriteOptions, FieldWritesResult, SchemaRegistry } from "../adapters/types.js";
export declare const TRUE: Expr;
export declare const ROW_EXISTS = "$exists";
export declare function lit(value: string | number | boolean): Expr;
export declare function eqExpr(left: Expr, right: Expr): Expr;
export declare function andAll(exprs: readonly Expr[]): Expr;
export declare function orAll(exprs: readonly Expr[]): Expr;
/** Splits top-level `&&` conjunctions. */
export declare function conjuncts(e: Expr): Expr[];
/** Logical negation with De Morgan / comparison flipping for readable predicates. */
export declare function negate(e: Expr): Expr;
export declare function exprEquals(a: Expr, b: Expr): boolean;
/** Visits every sub-expression. */
export declare function walkExpr(e: Expr, fn: (e: Expr) => void): void;
/** Rewrites an expression bottom-up. */
export declare function mapExpr(e: Expr, fn: (e: Expr) => Expr): Expr;
/**
 * Canonicalizes a guard dependency cone: deduped, deterministically sorted, never empty.
 * An empty cone (constant-only predicate) normalizes to `[{ kind: "statement" }]`.
 */
export declare function canonicalizeSources(sources: readonly GuardSource[]): GuardSource[];
export interface RowBinding {
    readonly readId: ReadId;
    readonly entity: string;
    readonly many: boolean;
}
/** Hooks the function analyzer provides to the normalizer. */
export interface ValueEnvHooks {
    /** Sources of a call result (helper summaries / Convex runQuery provenance). */
    callSources?(call: ts.CallExpression): GuardSource[] | undefined;
    /** Row binding produced by a call (helper returning a read). */
    callRow?(call: ts.CallExpression): RowBinding | undefined;
    /** True when the expression is a store handle (for opaque call-result detection). */
    isStoreHandle?(node: ts.Expression): boolean;
    /** Whether a callee is resolvable to analyzed code. */
    isResolvableCall?(call: ts.CallExpression): boolean;
}
export declare class ValueNormalizer {
    readonly checker: ts.TypeChecker;
    readonly rootDir: string;
    readonly registry?: SchemaRegistry;
    /** Declaration node → row binding (reads bound to locals, callback row params). */
    readonly rows: Map<ts.Node, RowBinding>;
    /** Declaration node → param name (function params and destructured param bindings). */
    readonly params: Map<ts.Node, string>;
    /** Declaration node → write id whose acknowledgement (rows/count) it holds. */
    readonly acks: Map<ts.Node, string>;
    /** Side table: provenance of `var` / `opaque` expressions (not serialized). */
    readonly exprSources: WeakMap<object, GuardSource[]>;
    /** Side table: read-field references folded into an opaque expression (`row.n ?? 0`). */
    readonly exprReadFields: WeakMap<object, {
        readId: ReadId;
        path: string;
    }[]>;
    /** Read-field references of an expression, including those folded into opaque sub-expressions. */
    readFieldsDeep(e: Expr): Array<{
        readId: ReadId;
        path: string;
    }>;
    hooks: ValueEnvHooks;
    /** The function currently being analyzed (for `let` assignment scans). */
    fnBody: ts.Node | undefined;
    constructor(checker: ts.TypeChecker, rootDir: string, registry?: SchemaRegistry);
    /** Declaration node for an identifier (handles shorthand properties and aliases). */
    declOf(id: ts.Identifier): ts.Node | undefined;
    private varExpr;
    opaque(reason: string, node: ts.Node | undefined, sources?: GuardSource[]): Expr;
    valueType(node: ts.Expression): "string" | "number" | "boolean" | "date" | "unknown";
    /** Sources (dependency cone) of an expression; never empty. */
    sourcesOf(e: Expr): GuardSource[];
    toExpr(node: ts.Expression, depth?: number): Expr;
    private constantValue;
    private binaryExpr;
    private lengthExistence;
    private callExpr;
    /** Provenance of a call result: helper summary, else taint of callee receiver + args. */
    callSources(e: ts.CallExpression): GuardSource[];
    private resolveConstNode;
    /** Identifier (optionally with property path segments) → Expr. */
    private identExpr;
    /** Expression for `<expr>.<segs...>` (used for helper parameter substitution). */
    pathFrom(expr: ts.Expression, segs: readonly string[]): Expr;
    private rowPath;
    /** `const { a: { b } } = init` → path expression over `init`. */
    private bindingElementExpr;
    private pathSegments;
    private pathExpr;
    private taintStack;
    private taintActiveNodes;
    private taintDeclCache;
    private taintNodeCache;
    taint(node: ts.Node): GuardSource[];
    private taintDecl;
    private assignmentTaint;
    /** Parameter of an inline callback (`xs.map(x => ...)`): taint of the iterated receiver. */
    private callbackParamTaint;
    possibleKeys(node: ts.Expression): readonly string[] | "unbounded";
    typeBoundedOpaque(node: ts.Expression, reason: string): TypeBoundedOpaque;
    /**
     * Field writes from a write payload. Handles object literals, conditional spreads
     * (`...(c ? { a } : {})` → `when: c`), ternary values (split into two guarded writes),
     * `undefined` → `absent`, const/let-bound objects with incremental assignments
     * (`patch.status = "x"` under `if (c)` → `when: c`), and type-bounded opaque spreads.
     *
     * Opaque spreads emit one `FieldWrite` per possible key (value = the `TypeBoundedOpaque`), or a
     * single `"*"` path when `possibleKeys === "unbounded"`, and are listed in `opaqueSpreads`.
     */
    fieldWrites(node: ts.Expression, options?: FieldWriteOptions, useSite?: ts.Node): FieldWritesResult;
    private pushOpaque;
    private collectFields;
    private collectSpread;
    private collectValue;
    /** `sql\`${t.count} + 1\`` → `count + 1` with `atomicSqlExpr: true`. */
    sqlAtomicValue(tpl: ts.TaggedTemplateExpression, path: string, entity: string | undefined): FieldWrite;
    /** `const patch = {...}; if (c) patch.status = "x"; ... use(patch)` assignments between decl and use. */
    private collectIncremental;
    /** Conjunction of `if`/ternary/`&&` conditions on the path from `stop` down to `node`. */
    conditionsBetween(node: ts.Node, stop: ts.Node): Expr | undefined;
}
/** `readSources` for direct read-field references in a write RHS (counter `row.n + 1`). */
export declare function readSourcesOf(e: Expr): Array<{
    readId: ReadId;
    path: string;
}>;
/** Property names of a type; `"unbounded"` for any/unknown/index signatures. */
export declare function typeKeys(checker: ts.TypeChecker, t: ts.Type): readonly string[] | "unbounded";
/** Keys from a string-literal-union-typed expression (`k: "a" | "b"`). */
export declare function literalUnionKeys(checker: ts.TypeChecker, e: ts.Expression): string[] | undefined;
export interface WaiverIndex {
    /** Waivers keyed by 1-based line. */
    readonly byLine: Map<number, InlineWaiver[]>;
}
export declare function indexWaivers(sf: ts.SourceFile, rootDir: string): WaiverIndex;
/**
 * Waivers attached to the statement containing `node`: on the contiguous comment lines directly
 * above it, or anywhere within its line range (trailing comments).
 */
export declare function waiversFor(index: WaiverIndex, node: ts.Node): InlineWaiver[];
//# sourceMappingURL=values.d.ts.map