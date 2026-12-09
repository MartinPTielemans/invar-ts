/**
 * Finite-set evaluation for enum-valued fields (zero solver spawn).
 *
 * Predicates are evaluated per candidate state under Kleene three-valued logic: atoms that do not
 * mention the field are `unknown`. A state belongs to the from-set unless the predicate is definitely
 * `false` for it, so the from-set is a sound over-approximation.
 */
import type { Expr, FieldPath, FieldValue } from "../ir/facts.js";
type K = true | false | "unknown";
export type FieldMatcher = (e: Extract<Expr, {
    kind: "field";
}>) => boolean;
export declare function matchField(path: FieldPath, entityOf: (e: Extract<Expr, {
    kind: "field";
}>) => string | undefined, entity: string): FieldMatcher;
export declare function evalK(e: Expr, match: FieldMatcher, state: string): K;
/** True when the predicate syntactically mentions the matched field. */
export declare function mentions(e: Expr, match: FieldMatcher): boolean;
/** True when every atom of the predicate only involves the matched field and literals. */
export declare function isPureOver(e: Expr, match: FieldMatcher): boolean;
/** States (from `domain`) that may satisfy every predicate. */
export declare function fromSet(preds: readonly Expr[], match: FieldMatcher, domain: readonly string[]): Set<string>;
/** States that definitely satisfy every predicate (exact when predicates are pure over the field). */
export declare function definiteSet(preds: readonly Expr[], match: FieldMatcher, domain: readonly string[]): Set<string>;
/** True when a predicate narrows the from-set through negation only (`!==`, `!`), i.e. a wildcard-ish source. */
export declare function isNegatedOnly(preds: readonly Expr[], match: FieldMatcher): boolean;
export type ToSet = {
    kind: "set";
    values: Set<string>;
} | {
    kind: "opaque";
    text: string;
};
/** Possible new values of an enum field written with `value`. */
export declare function toSet(value: FieldValue, domain: readonly string[]): ToSet;
export declare function setToString(s: Iterable<string>): string;
export {};
//# sourceMappingURL=finite.d.ts.map