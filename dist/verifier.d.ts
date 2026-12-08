import { type SmtSolverBackend } from "./solver.js";
export { parseFlowsFromFile, parseFlowsFromSource, type ParsedFlow } from "./parser.js";
export { generateCounterexampleTest, writeCounterexampleTests, type GeneratedTestFile, type GenerateTestOptions, type TestRunner, } from "./codegen.js";
export interface DecodedSnapshot {
    s: Record<string, string | number | boolean>;
    actors?: Record<string, Record<string, string | number | boolean>[]>;
    records?: Record<string, Record<string, string | number | boolean>[]>;
}
export interface TraceStep {
    action: string;
    actorLabel?: string;
    args?: Record<string, string | number | boolean>;
    snapshot: DecodedSnapshot;
}
export interface ReplayResult {
    status: "confirmed" | "mismatch" | "skipped";
    reason?: string;
}
export interface InvariantResult {
    name: string;
    source: string;
    status: "proven" | "violated" | "not_inductive";
    proofMethod?: "1-induction" | "k-induction" | "houdini-synthesis" | "spacer-pdr";
    kInductionDepth?: number;
    autoLemmas?: string[];
    provedJointlyWith?: string[];
    suggestedLemmas?: string[];
    vacuousByAssume?: boolean;
    houdiniStats?: {
        candidatesTried: number;
        surviving: number;
        rounds: number;
    };
    durationMs: number;
    trace?: {
        params: Record<string, string | number | boolean>;
        initial: DecodedSnapshot;
        steps: TraceStep[];
    };
    replay?: ReplayResult;
    inductiveWitness?: {
        action: string;
        actorLabel?: string;
        args?: Record<string, string | number | boolean>;
        params: Record<string, string | number | boolean>;
        before: DecodedSnapshot;
        after: DecodedSnapshot;
    };
    repairHint?: string;
}
export interface VerifyOptions {
    maxDepth?: number;
    kInduction?: number;
    checkReachability?: boolean;
    replay?: boolean;
    emitSmtDir?: string;
    assume?: Record<string, string | number | boolean>;
    excludeTransitions?: string[];
    spacer?: boolean;
    spacerTimeoutMs?: number;
}
export interface ReachabilityResult {
    transition: string;
    reachable: boolean;
    minSteps?: number;
    disabledByAssume?: boolean;
    disabledByExclude?: boolean;
    unreachableDueToExclude?: boolean;
}
export interface BoolParamSplitSummary {
    param: string;
    violatedValue: boolean;
    oppositeValue: boolean;
    oppositeProven: number;
    oppositeTotal: number;
    oppositeAllProven: boolean;
}
export interface FlowVerificationReport {
    flowName: string;
    exportName?: string;
    filePath: string;
    solver: "native-z3" | "wasm-z3";
    maxDepth?: number;
    stateCount: number;
    paramCount: number;
    derivedCount: number;
    actorSummary: string[];
    recordSummary: string[];
    transitionCount: number;
    assumedParams?: Record<string, string | number | boolean>;
    excludedTransitions?: string[];
    results: InvariantResult[];
    reachability: ReachabilityResult[];
    boolParamSplits?: BoolParamSplitSummary[];
    smtFiles?: string[];
    totalDurationMs: number;
}
export interface InvariantDiffEntry {
    name: string;
    status: "equivalent" | "strengthened" | "weakened" | "incomparable" | "added" | "removed";
    baseSource?: string;
    headSource?: string;
    weakeningWitness?: {
        params: Record<string, string | number | boolean>;
        snapshot: DecodedSnapshot;
    };
}
export interface FlowDiffReport {
    flowName: string;
    baseLabel: string;
    headLabel: string;
    entries: InvariantDiffEntry[];
    durationMs: number;
}
export interface StepEvalCase {
    params: Record<string, string | number | boolean>;
    snapshot: DecodedSnapshot;
    action: string;
    actorIndex?: number;
    args?: Record<string, string | number | boolean>;
}
export interface StepEvalResult {
    enabled: boolean;
    nextSnapshot?: DecodedSnapshot;
    invariants: Record<string, boolean>;
}
export declare const shutdownZ3: () => Promise<void>;
export declare function replayTraceAgainstFlow(compiled: any, invName: string, trace: NonNullable<InvariantResult["trace"]>): ReplayResult;
export declare function verifyFlowSourceWithBackend(source: string, backend: SmtSolverBackend, filePath?: string, options?: VerifyOptions): Promise<FlowVerificationReport[]>;
export declare function verifyFlowSource(source: string, filePath?: string, options?: VerifyOptions): Promise<FlowVerificationReport[]>;
export declare function verifyFlowFiles(filePaths: string[], options?: VerifyOptions): Promise<FlowVerificationReport[]>;
export declare function evaluateCasesInZ3(filePath: string, cases: StepEvalCase[]): Promise<StepEvalResult[]>;
export declare function diffFlowSources(base: {
    source: string;
    label: string;
}, head: {
    source: string;
    label: string;
}): Promise<FlowDiffReport>;
export declare const diffFlowFiles: (baseFile: string, headFile: string) => Promise<FlowDiffReport>;
//# sourceMappingURL=verifier.d.ts.map