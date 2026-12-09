/**
 * 2-hop local helper summaries (reads, writes, guards, auth calls, invokes, locks, externals),
 * 1-hop cross-scope provenance (`runQuery` → `action` → `runMutation` arg flow), and
 * ParamRef → caller-read tracing.
 */
import ts from "typescript";
import type { Expr, ExternalFact, GuardSource, InvokeFact, ReadId, SourceSpan, WriteFact } from "../ir/facts.js";
import { type RowBinding, type ValueNormalizer } from "./values.js";
export interface ParamBinding {
    /** Param-expression root name as emitted inside the helper (`"params"`, `"applicationId"`, `"input.id"`). */
    readonly name: string;
    /** Positional argument index at call sites. */
    readonly index: number;
    /** Property path within that argument (destructured params). */
    readonly path: readonly string[];
}
export interface FunctionSummary {
    readonly handlerId: string;
    readonly file: string;
    readonly symbol: string;
    readonly rootScopeId: string;
    readonly paramBindings: readonly ParamBinding[];
    /** Reads/writes performed directly by this function. */
    readonly ownReads: readonly ReadId[];
    readonly ownWrites: readonly string[];
    /** Entities touched directly (hop 1) or by helpers it calls (hop 2). */
    readonly readEntities: readonly string[];
    readonly writeEntities: readonly string[];
    /** Locking reads (direct). */
    readonly locks: readonly ReadId[];
    /** Guards that hold whenever the function returns normally (`!(path ∧ c)` for each `throw`). */
    readonly throwGuards: ReadonlyArray<{
        readonly predicate: Expr;
        readonly span: SourceSpan;
    }>;
    /** Recognized auth/session calls (direct names + helper names that authenticate, 2-hop). */
    readonly authCalls: readonly string[];
    /** Externals performed directly (hop 1) or by called helpers (hop 2). */
    readonly externals: readonly ExternalFact[];
    readonly invokes: readonly string[];
    /** Value returned is (an element of) this read. */
    readonly returnsRow?: RowBinding;
    /** Returned object literal properties bound to reads (`return { studio, db }`). */
    readonly returnProps: Readonly<Record<string, RowBinding>>;
    /** Provenance of the returned value (param sources are substituted at call sites). */
    readonly returnSources: readonly GuardSource[];
    /** True when the function (or a helper it calls, 2 hops) reads/writes a store or invokes. */
    readonly hasStoreEffects: boolean;
    /** Direct store effects only (hop 1). */
    readonly hasOwnStoreEffects: boolean;
    readonly convexCtx: "mutation" | "query" | "action" | "none";
}
export declare const EMPTY_SUMMARY_FIELDS: {
    readonly ownReads: readonly [];
    readonly ownWrites: readonly [];
    readonly readEntities: readonly [];
    readonly writeEntities: readonly [];
    readonly locks: readonly [];
    readonly throwGuards: readonly [];
    readonly authCalls: readonly [];
    readonly externals: readonly [];
    readonly invokes: readonly [];
    readonly returnProps: {};
    readonly returnSources: readonly [];
    readonly hasStoreEffects: false;
    readonly hasOwnStoreEffects: false;
};
/** Resolves a call to a function-like declaration with a body inside the analyzed files. */
export declare function resolveCallTarget(checker: ts.TypeChecker, call: ts.CallExpression | ts.NewExpression, isAnalyzedFile: (sf: ts.SourceFile) => boolean): (ts.FunctionLikeDeclaration & {
    body: ts.ConciseBody;
}) | undefined;
/** Parameter bindings of a function (identifier params and destructured object params). */
export declare function paramBindingsOf(fn: ts.SignatureDeclaration): ParamBinding[];
/** Registers a function's params (and destructured bindings) in a normalizer's param table. */
export declare function registerParams(fn: ts.SignatureDeclaration, normalizer: ValueNormalizer): void;
/**
 * Substitutes a helper's `param` expressions with the caller's argument expressions
 * (normalized in the caller's environment).
 */
export declare function substituteParams(expr: Expr, summary: Pick<FunctionSummary, "paramBindings">, call: ts.CallExpression, caller: ValueNormalizer): Expr;
/** Substitutes `param` sources of a helper's return provenance with the caller's argument taint. */
export declare function substituteSources(sources: readonly GuardSource[], summary: Pick<FunctionSummary, "paramBindings">, call: ts.CallExpression, caller: ValueNormalizer): GuardSource[];
/**
 * Post-pass: a helper's `ParamRef` that every resolved caller passes from a read is traced to
 * those caller `ReadId`s (`param` sources gain `originReadId`, and the `read` source is added).
 * Unresolved or mixed provenance keeps the plain ParamRef (provenance cutoff is decided in analysis).
 */
export declare function traceParamOrigins(writes: WriteFact[], invokes: readonly InvokeFact[], summariesByHandler: ReadonlyMap<string, FunctionSummary>): void;
//# sourceMappingURL=summaries.d.ts.map