/**
 * Derived Annotations, Proof Lattice, Diagnostics & Report IR (`irVersion: 1`).
 *
 * Imports ONLY `./facts.js` — zero external or `typescript` dependencies.
 */

import type {
  FieldPath,
  IR_VERSION,
  ReadId,
  SourceSpan,
  WriteId,
} from "./facts.js";

export type GuardClass = "atomic" | "stable" | "stale" | "unchecked";

export type GuardRole = "lifecycle" | "fence" | "ownership" | "existence" | "predicate";

export interface DerivedGuard {
  readonly guardIndex: number;
  readonly classification: GuardClass;
  readonly role: GuardRole;
  readonly reason: string;
  readonly interferenceCounterexample?: string;
}

export interface DerivedWrite {
  readonly writeId: WriteId;
  readonly guards: readonly DerivedGuard[];
  /** True when the write has an atomic existence read inside a serializable scope. */
  readonly hasAtomicExistenceBackstop: boolean;
  /** Unresolved caller provenance on an `internal` entrypoint caps proof at `SEQUENTIAL`. */
  readonly provenanceCapped?: string;
}

/**
 * Total preorder over proof tiers:
 * `VIOLATED < OPAQUE = UNCHECKED < SEQUENTIAL < RUNTIME < PROVEN`
 * Tie-break when rolling up equal ranks: `OPAQUE` before `UNCHECKED`.
 */
export type ProofTier =
  | "VIOLATED"
  | "OPAQUE"
  | "UNCHECKED"
  | "SEQUENTIAL"
  | "RUNTIME"
  | "PROVEN";

export const PROOF_TIER_RANK: Readonly<Record<ProofTier, number>> = {
  VIOLATED: 0,
  OPAQUE: 1,
  UNCHECKED: 1,
  SEQUENTIAL: 2,
  RUNTIME: 3,
  PROVEN: 4,
};

/** Returns the weakest proof tier under the total preorder (tie-break: `OPAQUE` before `UNCHECKED`). */
export function weakestProofTier(tiers: readonly ProofTier[]): ProofTier {
  if (tiers.length === 0) return "UNCHECKED";
  let worst = tiers[0];
  for (let i = 1; i < tiers.length; i++) {
    const next = tiers[i];
    const rNext = PROOF_TIER_RANK[next];
    const rWorst = PROOF_TIER_RANK[worst];
    if (rNext < rWorst) {
      worst = next;
    } else if (rNext === rWorst && next === "OPAQUE" && worst === "UNCHECKED") {
      worst = "OPAQUE";
    }
  }
  return worst;
}

export type ProofBasis =
  | "atomic"
  | "interference-free"
  | "finite-set"
  | "schema"
  | "z3"
  | "runtime"
  | "assumed-rls";

export interface WaiverInfo {
  readonly rule: string;
  readonly reason: string;
  readonly span: SourceSpan;
}

export type DiagnosticSeverity = "error" | "warn" | "info";

export interface Diagnostic {
  /** Stable fingerprint: `ruleId#file#symbol#entity.op#fieldsHash#guardHash[#ordinal]` */
  readonly fingerprint: string;
  readonly ruleId: string;
  readonly layer: "layer1" | "layer2" | "advisory";
  readonly severity: DiagnosticSeverity;
  readonly tier?: ProofTier;
  readonly proof?: ProofBasis;
  readonly waived?: WaiverInfo;
  readonly entity?: string;
  readonly field?: FieldPath;
  readonly writeId?: WriteId;
  readonly readId?: ReadId;
  readonly handler: string;
  readonly span: SourceSpan;
  readonly message: string;
  readonly counterexample?: string;
  readonly suggestion?: string;
}

export interface SiteEvaluation {
  readonly writeId: WriteId;
  readonly handler: string;
  readonly entity: string;
  readonly op: string;
  readonly span: SourceSpan;
  readonly tier: ProofTier;
  readonly proof?: ProofBasis;
  readonly waived?: WaiverInfo;
  readonly detail: string;
  readonly counterexample?: string;
}

export interface RuleRollup {
  readonly ruleId: string;
  readonly layer: "layer1" | "layer2" | "advisory";
  readonly entity?: string;
  readonly field?: FieldPath;
  readonly kind: string;
  readonly tier: ProofTier;
  readonly sitesTotal: number;
  readonly counts: Readonly<Record<ProofTier, number>>;
  readonly waivedCount: number;
  readonly sites: readonly SiteEvaluation[];
  readonly note?: string;
}

export interface UngovernedLifecycle {
  readonly entity: string;
  readonly field: FieldPath;
  readonly states: readonly string[];
  readonly writerCount: number;
  readonly edges: readonly { readonly from: string; readonly to: string; readonly tier: ProofTier }[];
}

export interface AnalysisSummary {
  readonly filesScanned: number;
  readonly entitiesDiscovered: number;
  readonly writesDiscovered: number;
  readonly opaqueWrites: number;
  readonly handleEscapes: number;
  readonly errors: number;
  readonly warnings: number;
  readonly infos: number;
  readonly waived: number;
  readonly noAdapterMatched: boolean;
}

export interface BaselineFile {
  readonly irVersion: typeof IR_VERSION;
  readonly createdAt: string;
  readonly entries: readonly {
    readonly fingerprint: string;
    readonly ruleId: string;
    readonly tier?: ProofTier;
    readonly severity: DiagnosticSeverity;
  }[];
}

export interface AnalysisReport {
  readonly irVersion: typeof IR_VERSION;
  readonly rootDir: string;
  readonly assumptions: {
    readonly adapters: readonly string[];
    readonly entrypoints: readonly string[];
    readonly dialect?: string;
    readonly defaults: readonly string[];
    readonly notes: readonly string[];
  };
  readonly summary: AnalysisSummary;
  readonly layer1: readonly RuleRollup[];
  readonly layer2: readonly RuleRollup[];
  readonly advisory: readonly RuleRollup[];
  readonly ungoverned: readonly UngovernedLifecycle[];
  readonly diagnostics: readonly Diagnostic[];
  readonly opaqueSites: readonly {
    readonly writeId: WriteId;
    readonly handler: string;
    readonly entity: string;
    readonly span: SourceSpan;
    readonly reason: string;
    readonly possibleKeys?: readonly string[] | "unbounded";
  }[];
  readonly handleEscapes: readonly {
    readonly file: string;
    readonly line: number;
    readonly reason: string;
    readonly store?: string;
  }[];
  readonly derivedWrites: readonly DerivedWrite[];
}
