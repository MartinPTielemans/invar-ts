/**
 * §3 Guard & Read Atomicity Classifier (pure IR only).
 *
 * Classifies every guard source and guard into `atomic | stale | unchecked` (`stable` is assigned
 * later by the Owicki-Gries pass in `src/prove/`), and derives provenance caps, mutable-field
 * census, atomic existence backstops, and ownership facts.
 */
import type { EntitySchemaFact, FactsIR, FieldPath, GuardFact, GuardSource, ReadFact, WriteFact } from "../ir/facts.js";
import type { DerivedWrite, GuardClass, GuardRole } from "../ir/derived.js";
import { type FactsIndex, type FieldRef } from "./context.js";
/**
 * `R` and `W` address the same row: for every `EntitySchema.identity` field, both pin it to the same
 * value (structurally), or `W` pins it to `R`'s own identity field.
 */
export declare function sameRow(idx: FactsIndex, r: Pick<ReadFact, "id" | "entity" | "identityPredicates">, w: WriteFact): boolean;
/** `W` mutates identity, referenced, or unique-key columns (blocks `for_no_key_update` promotion). */
export declare function mutatesKeyColumns(schema: EntitySchemaFact | undefined, w: WriteFact): boolean;
export interface SourceVerdict {
    readonly atomic: boolean;
    readonly reason: string;
    readonly readId?: string;
    readonly opaque?: boolean;
}
/** Per-read atomicity relative to write `W` (§3 clauses 2 and 3). */
export declare function classifyRead(idx: FactsIndex, r: ReadFact, w: WriteFact): SourceVerdict;
/** Per-source atomicity (§3.1). */
export declare function classifySource(idx: FactsIndex, s: GuardSource, w: WriteFact): SourceVerdict;
export declare function isOwnerField(path: FieldPath, configured?: ReadonlySet<string>): boolean;
export declare function guardRole(idx: FactsIndex, g: GuardFact, w: WriteFact, ownerFields: ReadonlyMap<string, ReadonlySet<string>>): GuardRole;
export interface MutableFieldIndex {
    readonly byEntity: ReadonlyMap<string, ReadonlySet<FieldPath>>;
    /** Entities written by an unbounded opaque payload or `replace` (every field is mutable). */
    readonly allMutable: ReadonlySet<string>;
    isMutable(entity: string, path: FieldPath): boolean;
}
/**
 * Fields written by `patch` / `replace` / `upsert`-update, including `TypeBoundedOpaque.possibleKeys`.
 * `delete` and `insert` never make a field mutable.
 */
export declare function computeMutableFields(facts: FactsIR): MutableFieldIndex;
export interface OwnershipFact {
    readonly writeId: string;
    readonly entity: string;
    readonly checked: boolean;
    readonly via: "statement" | "post-read" | "none";
    /** Owner field compared against a client-supplied parameter (IDOR shape). */
    readonly clientCompared: boolean;
    readonly ownerFields: readonly FieldPath[];
}
/** Returns a cap reason when an `internal` target's arg-derived write has unresolved callers. */
export declare function provenanceCap(idx: FactsIndex, w: WriteFact): string | undefined;
export interface GuardInfo {
    readonly guardIndex: number;
    classification: GuardClass;
    readonly role: GuardRole;
    reason: string;
    /** Non-atomic `ReadId` sources (including `ParamRef` traced to a read). */
    readonly nonAtomicReads: readonly string[];
    readonly hasOpaqueSource: boolean;
    readonly fields: readonly FieldRef[];
    proof?: "atomic" | "interference-free";
    interferenceCounterexample?: string;
}
export interface WriteAnalysis {
    readonly write: WriteFact;
    readonly guards: GuardInfo[];
    hasAtomicExistenceBackstop: boolean;
    readonly provenanceCapped?: string;
    readonly ownership: OwnershipFact;
}
export interface ClassifierResult {
    readonly index: FactsIndex;
    readonly writes: ReadonlyMap<string, WriteAnalysis>;
    readonly mutable: MutableFieldIndex;
    readonly ownerFields: ReadonlyMap<string, ReadonlySet<string>>;
}
export interface ClassifyOptions {
    /** Owner fields per entity (e.g. from Layer 2 `scoped({ by })`). */
    readonly ownerFields?: ReadonlyMap<string, ReadonlySet<string>>;
}
export declare function classifyGuard(idx: FactsIndex, g: GuardFact, w: WriteFact): Pick<GuardInfo, "classification" | "reason" | "nonAtomicReads" | "hasOpaqueSource">;
export declare function classifyFacts(facts: FactsIR, opts?: ClassifyOptions): ClassifierResult;
/** Atomic guards (only) of a write — used by Owicki-Gries (`atomicGuards(W')`). */
export declare function atomicGuards(result: ClassifierResult, writeId: string): GuardFact[];
/** Guards classified `atomic` or `stable` (Query A hypotheses). */
export declare function atomicOrStableGuards(result: ClassifierResult, writeId: string): GuardFact[];
export declare function toDerivedWrites(result: ClassifierResult): DerivedWrite[];
//# sourceMappingURL=classifier.d.ts.map