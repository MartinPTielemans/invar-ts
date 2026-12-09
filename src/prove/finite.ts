/**
 * Finite-set evaluation for enum-valued fields (zero solver spawn).
 *
 * Predicates are evaluated per candidate state under Kleene three-valued logic: atoms that do not
 * mention the field are `unknown`. A state belongs to the from-set unless the predicate is definitely
 * `false` for it, so the from-set is a sound over-approximation.
 */

import type { Expr, FieldPath, FieldValue } from "../ir/facts.js";

type K = true | false | "unknown";
type V = { known: true; value: string | number | boolean | null } | { known: false };

export type FieldMatcher = (e: Extract<Expr, { kind: "field" }>) => boolean;

export function matchField(path: FieldPath, entityOf: (e: Extract<Expr, { kind: "field" }>) => string | undefined, entity: string): FieldMatcher {
  return (e) => e.path === path && entityOf(e) === entity;
}

function val(e: Expr, match: FieldMatcher, state: string): V {
  switch (e.kind) {
    case "literal":
      return { known: true, value: e.value };
    case "null":
      return { known: true, value: null };
    case "field":
      return match(e) ? { known: true, value: state } : { known: false };
    default:
      return { known: false };
  }
}

function and(a: K, b: K): K {
  if (a === false || b === false) return false;
  if (a === true && b === true) return true;
  return "unknown";
}
function or(a: K, b: K): K {
  if (a === true || b === true) return true;
  if (a === false && b === false) return false;
  return "unknown";
}
function not(a: K): K {
  return a === "unknown" ? "unknown" : !a;
}

export function evalK(e: Expr, match: FieldMatcher, state: string): K {
  switch (e.kind) {
    case "literal":
      return typeof e.value === "boolean" ? e.value : "unknown";
    case "unary":
      return e.op === "!" ? not(evalK(e.arg, match, state)) : "unknown";
    case "in": {
      const t = val(e.target, match, state);
      if (!t.known) return "unknown";
      return e.values.some((v) => v === t.value);
    }
    case "binary": {
      if (e.op === "&&") return and(evalK(e.left, match, state), evalK(e.right, match, state));
      if (e.op === "||") return or(evalK(e.left, match, state), evalK(e.right, match, state));
      if (e.op === "===" || e.op === "!==") {
        // `field === absent` with a concrete state: the field is present.
        const absentCmp =
          (e.left.kind === "absent" && e.right.kind === "field" && match(e.right)) ||
          (e.right.kind === "absent" && e.left.kind === "field" && match(e.left));
        if (absentCmp) return e.op === "!==";
        const l = val(e.left, match, state);
        const r = val(e.right, match, state);
        if (!l.known || !r.known) return "unknown";
        const eq = l.value === r.value;
        return e.op === "===" ? eq : !eq;
      }
      return "unknown";
    }
    default:
      return "unknown";
  }
}

/** True when the predicate syntactically mentions the matched field. */
export function mentions(e: Expr, match: FieldMatcher): boolean {
  switch (e.kind) {
    case "field":
      return match(e);
    case "unary":
      return mentions(e.arg, match);
    case "binary":
      return mentions(e.left, match) || mentions(e.right, match);
    case "in":
      return mentions(e.target, match);
    default:
      return false;
  }
}

/** True when every atom of the predicate only involves the matched field and literals. */
export function isPureOver(e: Expr, match: FieldMatcher): boolean {
  switch (e.kind) {
    case "literal":
    case "null":
    case "absent":
      return true;
    case "field":
      return match(e);
    case "unary":
      return e.op === "!" && isPureOver(e.arg, match);
    case "binary":
      return ["&&", "||", "===", "!=="].includes(e.op) && isPureOver(e.left, match) && isPureOver(e.right, match);
    case "in":
      return isPureOver(e.target, match);
    default:
      return false;
  }
}

/** States (from `domain`) that may satisfy every predicate. */
export function fromSet(preds: readonly Expr[], match: FieldMatcher, domain: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const s of domain) if (preds.every((p) => evalK(p, match, s) !== false)) out.add(s);
  return out;
}

/** States that definitely satisfy every predicate (exact when predicates are pure over the field). */
export function definiteSet(preds: readonly Expr[], match: FieldMatcher, domain: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const s of domain) if (preds.every((p) => evalK(p, match, s) === true)) out.add(s);
  return out;
}

/** True when a predicate narrows the from-set through negation only (`!==`, `!`), i.e. a wildcard-ish source. */
export function isNegatedOnly(preds: readonly Expr[], match: FieldMatcher): boolean {
  let positive = false;
  let negative = false;
  const visit = (e: Expr, neg: boolean): void => {
    if (e.kind === "unary" && e.op === "!") return visit(e.arg, !neg);
    if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
      visit(e.left, neg);
      visit(e.right, neg);
      return;
    }
    if (!mentions(e, match)) return;
    const isNeg = (e.kind === "binary" && e.op === "!==") !== neg;
    if (isNeg) negative = true;
    else positive = true;
  };
  for (const p of preds) visit(p, false);
  return negative && !positive;
}

export type ToSet = { kind: "set"; values: Set<string> } | { kind: "opaque"; text: string };

/** Possible new values of an enum field written with `value`. */
export function toSet(value: FieldValue, domain: readonly string[]): ToSet {
  if (value.kind === "literal") return { kind: "set", values: new Set([String(value.value)]) };
  if (value.kind === "opaque") return { kind: "opaque", text: value.exprText ?? value.reason };
  if (value.kind === "binary" && value.op === "||") {
    // `a || "x"` style defaults are not finite-evaluable.
    return { kind: "opaque", text: "conditional value" };
  }
  if (value.kind === "param" || value.kind === "var" || value.kind === "field") {
    return { kind: "opaque", text: value.kind === "field" ? `copied from ${value.path}` : value.name };
  }
  if (value.kind === "null" || value.kind === "absent") return { kind: "set", values: new Set([value.kind]) };
  return { kind: "opaque", text: `${value.kind} expression` };
}

export function setToString(s: Iterable<string>): string {
  const arr = [...s];
  return arr.length === 0 ? "∅" : `{${arr.join(", ")}}`;
}
