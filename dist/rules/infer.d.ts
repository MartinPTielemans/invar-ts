/**
 * `invar infer [--write]`: schema (`enumFields`, uniqueness) + observed-writes synthesis of a draft
 * `invar.rules.ts`, with a proof tier per inferred lifecycle edge.
 */
import type { FactsIR, FieldPath } from "../ir/facts.js";
import type { ProofTier, UngovernedLifecycle } from "../ir/derived.js";
import type { RulesSpec } from "../ir/rules.js";
import { type ClassifierResult } from "../analysis/classifier.js";
export interface InferredEdge {
    readonly from: string;
    readonly to: string;
    readonly tier: ProofTier;
    readonly writers: readonly string[];
}
export interface InferredLifecycle {
    readonly entity: string;
    readonly field: FieldPath;
    readonly states: readonly string[];
    readonly initial: readonly string[];
    readonly edges: readonly InferredEdge[];
    /** Writers that set the field from any state (no source guard) — excluded from `moves`. */
    readonly wildcardWriters: readonly {
        readonly handler: string;
        readonly to: string;
    }[];
    /** Writers whose new value is not a literal. */
    readonly opaqueWriters: readonly string[];
    readonly writerCount: number;
    readonly governed: boolean;
}
export interface InferredEntity {
    readonly entity: string;
    readonly lifecycles: readonly InferredLifecycle[];
    readonly frozen: readonly FieldPath[];
    readonly unique: readonly {
        readonly fields: readonly FieldPath[];
        readonly name?: string;
        readonly partial: boolean;
    }[];
    readonly scopedBy?: FieldPath;
}
export interface InferredRules {
    readonly entities: readonly InferredEntity[];
    readonly ungoverned: readonly UngovernedLifecycle[];
}
export declare function inferRules(facts: FactsIR, analysis?: ClassifierResult, rules?: RulesSpec): InferredRules;
export interface RenderOptions {
    /** Module specifier for the DSL import (default `"invar-ts"`). */
    readonly importFrom?: string;
    /** Include lifecycles that are already governed by an existing rules file. */
    readonly includeGoverned?: boolean;
}
/** Renders a ready-to-paste `invar.rules.ts`. */
export declare function renderInferredRulesTs(inferred: InferredRules, opts?: RenderOptions): string;
//# sourceMappingURL=infer.d.ts.map