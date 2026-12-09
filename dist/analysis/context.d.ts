/**
 * Indexed view over a `FactsIR` document. Pure IR only.
 */
import type { EntitySchemaFact, EntrypointFact, Expr, ExternalFact, FactsIR, FieldPath, FieldValue, FieldWrite, GuardFact, InvokeFact, ReadFact, ScopeFact, ScopeId, SourceSpan, WriteFact } from "../ir/facts.js";
export interface StepLoc {
    readonly scopeId: ScopeId;
    readonly blockId: string;
    /** Index of the step within its block; `-1` when the step was not found in `blocks`. */
    readonly index: number;
}
export interface FactsIndex {
    readonly facts: FactsIR;
    readonly scopes: ReadonlyMap<string, ScopeFact>;
    readonly reads: ReadonlyMap<string, ReadFact>;
    readonly writes: ReadonlyMap<string, WriteFact>;
    readonly invokes: ReadonlyMap<string, InvokeFact>;
    readonly externals: ReadonlyMap<string, ExternalFact>;
    readonly children: ReadonlyMap<string, readonly ScopeFact[]>;
    readonly writersByEntity: ReadonlyMap<string, readonly WriteFact[]>;
    readonly readsByEntity: ReadonlyMap<string, readonly ReadFact[]>;
    /** Step locations keyed by `kind:id` (e.g. `read:r1`). */
    readonly locs: ReadonlyMap<string, StepLoc>;
    entity(name: string): EntitySchemaFact | undefined;
}
export declare function locKey(kind: "read" | "write" | "invoke" | "external", id: string): string;
export declare function buildFactsIndex(facts: FactsIR): FactsIndex;
export declare function isOpaqueValue(v: FieldValue): v is Extract<FieldValue, {
    kind: "opaque";
}>;
/** Visits every sub-expression (pre-order). */
export declare function walkExpr(e: Expr, visit: (e: Expr) => void): void;
export interface FieldRef {
    readonly path: FieldPath;
    readonly entity?: string;
    readonly readId?: string;
}
/** Collects field references, resolving entities through `readId` when possible. */
export declare function fieldRefs(e: Expr, idx?: FactsIndex, defaultEntity?: string): FieldRef[];
export declare function exprHasOpaque(e: Expr): boolean;
export declare function firstOpaqueText(e: Expr): string | undefined;
/** Fields written by a write fact for its "update" semantics (`fields` + upsert `updateFields`). */
export declare function updateFieldWrites(w: WriteFact): readonly FieldWrite[];
/** Fields written when a row is created (`insert` fields or upsert `createFields`). */
export declare function createFieldWrites(w: WriteFact): readonly FieldWrite[];
export declare function allFieldWrites(w: WriteFact): readonly FieldWrite[];
export declare function allGuards(w: WriteFact): readonly GuardFact[];
/** Possible keys of an opaque payload: `"unbounded"` or the explicit list. */
export declare function opaqueKeys(w: WriteFact): {
    keys: Set<string>;
    unbounded: boolean;
    reasons: string[];
};
export declare function isUnboundedOpaqueWriter(w: WriteFact): boolean;
/** `a` is the same path as `b`, or one is a dotted prefix of the other. */
export declare function pathsOverlap(a: FieldPath, b: FieldPath): boolean;
export declare function writesPath(w: WriteFact, path: FieldPath): boolean;
export declare function compareSpan(a: SourceSpan, b: SourceSpan): number;
/** Canonical JSON for hashing (sorted keys, ids/spans stripped). */
export declare function canonicalJson(value: unknown, strip?: ReadonlySet<string>): string;
export declare function entrypointForScope(idx: FactsIndex, scopeId: string): EntrypointFact | undefined;
export declare function entrypointForWrite(idx: FactsIndex, w: WriteFact): EntrypointFact | undefined;
//# sourceMappingURL=context.d.ts.map