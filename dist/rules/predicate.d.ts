/**
 * Tiny, dependency-free parser that lifts simple row-predicate lambdas (`(r) => r.a > 0 && r.b !== null`)
 * into the IR `Expr` fragment. Anything outside the fragment yields `{ kind: "opaque" }`, never a throw.
 */
import type { Expr } from "../ir/facts.js";
/** Parses a predicate function's source into an `Expr` (or an `opaque` expr naming the source). */
export declare function parsePredicateSource(src: string): Expr;
//# sourceMappingURL=predicate.d.ts.map