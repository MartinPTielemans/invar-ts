import type { ActorsSchema, FlowInstanceState, FlowStateBase, ParamsSchema, PrimitiveValue, RecordsSchema, ResolvedParams } from "./flow.js";
/** Structural subset of CompiledFlow so conformance trackers work across ESM/CJS/dist boundaries. */
export interface ConformanceFlow<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>> {
    readonly name: string;
    readonly states: readonly S[];
    readonly params?: P;
    readonly actors?: A;
    readonly records?: Record<string, {
        count: number;
    }>;
    readonly transitions: Transitions;
    initUnchecked(...args: any[]): FlowInstanceState<State, P, A, R>;
    can(inst: FlowInstanceState<State, P, A, R>, action: any, ...opts: any[]): boolean;
    stepUnchecked(inst: FlowInstanceState<State, P, A, R>, action: any, ...opts: any[]): FlowInstanceState<State, P, A, R>;
    checkInvariants(inst: FlowInstanceState<State, P, A, R>): {
        ok: true;
    } | {
        ok: false;
        violated: InvKey[];
    };
}
export type ObservedActorState<A extends ActorsSchema> = {
    readonly [K in keyof A]?: readonly Partial<Record<keyof A[K]["initial"], PrimitiveValue>>[];
};
export type ObservedRecordState<R extends RecordsSchema> = {
    readonly [K in keyof R]?: readonly Partial<Record<string, PrimitiveValue>>[];
};
export interface ObservedSnapshot<State extends FlowStateBase<any>, A extends ActorsSchema = Record<never, never>, R extends RecordsSchema = Record<never, never>> {
    readonly state?: Partial<State>;
    readonly actors?: ObservedActorState<A>;
    readonly records?: ObservedRecordState<R>;
}
export interface RecordedConformanceStep {
    readonly index: number;
    readonly action: string;
    readonly actorIndex?: number;
    readonly args?: Record<string, PrimitiveValue>;
    readonly outcome: "accepted" | "rejected";
}
export type ConformanceFailureKind = "initial_invariant_violation" | "initial_state_drift" | "unexpected_transition" | "expected_rejection_but_allowed" | "invariant_violation" | "state_drift" | "actor_drift" | "record_drift";
export interface ConformanceFieldDiff {
    readonly field: string;
    readonly expected: PrimitiveValue | undefined;
    readonly observed: PrimitiveValue | undefined;
}
export declare class ConformanceError extends Error {
    readonly flowName: string;
    readonly kind: ConformanceFailureKind;
    readonly stepIndex: number;
    readonly action?: string;
    readonly diffs?: readonly ConformanceFieldDiff[];
    readonly violatedInvariants?: readonly string[];
    readonly history: readonly RecordedConformanceStep[];
    constructor(opts: {
        flowName: string;
        kind: ConformanceFailureKind;
        stepIndex: number;
        message: string;
        action?: string;
        diffs?: readonly ConformanceFieldDiff[];
        violatedInvariants?: readonly string[];
        history: readonly RecordedConformanceStep[];
    });
}
export interface TraceEvent<State extends FlowStateBase<any>, A extends ActorsSchema, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>> {
    readonly action: keyof Transitions & string;
    readonly args?: Record<string, PrimitiveValue>;
    readonly actorIndex?: number;
    /** Observed partial/full real-system state after this action (compared against the verified flow). */
    readonly observed?: Partial<State> | ObservedSnapshot<State, A, R>;
    /** Set true if the real system rejected this action and you want to verify the spec also rejects it. */
    readonly rejected?: boolean;
}
export interface TraceCheckInput<State extends FlowStateBase<any>, P extends ParamsSchema, A extends ActorsSchema, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>> {
    readonly params?: ResolvedParams<P>;
    readonly initialObserved?: Partial<State> | ObservedSnapshot<State, A, R>;
    readonly steps: readonly TraceEvent<State, A, Transitions, R>[];
}
export type TraceCheckResult<State extends FlowStateBase<any>, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema = Record<never, never>> = {
    readonly ok: true;
    readonly stepsChecked: number;
    readonly finalState: FlowInstanceState<State, P, A, R>;
    readonly history: readonly RecordedConformanceStep[];
} | {
    readonly ok: false;
    readonly error: ConformanceError;
    readonly stepIndex: number;
    readonly kind: ConformanceFailureKind;
    readonly message: string;
    readonly diffs?: readonly ConformanceFieldDiff[];
    readonly violatedInvariants?: readonly string[];
    readonly history: readonly RecordedConformanceStep[];
};
export interface ConformanceTracker<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>> {
    readonly flowName: string;
    /** Current verified spec instance state. */
    state(): FlowInstanceState<State, P, A, R>;
    /** All conformance steps recorded so far. */
    history(): readonly RecordedConformanceStep[];
    /**
     * Record a transition executed by the real system, verify the spec allows it and preserves all
     * invariants, and assert that any observed real-system fields match the verified spec state.
     */
    record<K extends keyof Transitions & string>(action: K, opts?: {
        readonly args?: Record<string, PrimitiveValue>;
        readonly actorIndex?: number;
        readonly observed?: Partial<State> | ObservedSnapshot<State, A, R>;
    }): FlowInstanceState<State, P, A, R>;
    /**
     * Assert that an action rejected by the real system is also rejected by the verified spec.
     */
    expectRejected<K extends keyof Transitions & string>(action: K, opts?: {
        readonly args?: Record<string, PrimitiveValue>;
        readonly actorIndex?: number;
    }): void;
    /**
     * Compare an observed real-system snapshot against the current spec state and verify all invariants.
     */
    assertMatches(observed: Partial<State> | ObservedSnapshot<State, A, R>): void;
}
export declare function createConformanceTracker<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>>(flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>, options?: {
    readonly params?: ResolvedParams<P>;
    readonly initialObserved?: Partial<State> | ObservedSnapshot<State, A, R>;
}): ConformanceTracker<S, State, P, A, Transitions, R>;
export declare function verifyTrace<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>>(flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>, input: TraceCheckInput<State, P, A, Transitions, R>): TraceCheckResult<State, P, A, R>;
export declare function assertTraceConforms<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>>(flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>, input: TraceCheckInput<State, P, A, Transitions, R>): FlowInstanceState<State, P, A, R>;
export interface ImplActionCall {
    readonly args?: Record<string, PrimitiveValue>;
    readonly actorIndex?: number;
}
export interface ImplAdapter<State extends FlowStateBase<any>, P extends ParamsSchema, A extends ActorsSchema, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>, Ctx = unknown> {
    setup(params: ResolvedParams<P>): Ctx | Promise<Ctx>;
    observe(ctx: Ctx): Partial<State> | ObservedSnapshot<State, A, R> | Promise<Partial<State> | ObservedSnapshot<State, A, R>>;
    actions: {
        [K in keyof Transitions & string]: (ctx: Ctx, call: ImplActionCall) => void | boolean | Promise<void | boolean>;
    };
    /** Optional predicate classifying thrown errors as expected guard rejections (default: any thrown error = rejected). */
    isRejectionError?: (err: unknown) => boolean;
    teardown?: (ctx: Ctx) => void | Promise<void>;
}
export interface ReplayableTraceStep {
    readonly action: string;
    readonly actorLabel?: string;
    readonly actorIndex?: number;
    readonly args?: Record<string, PrimitiveValue>;
}
export interface ReplayableTrace<P extends ParamsSchema = ParamsSchema> {
    readonly params?: ResolvedParams<P> | Record<string, PrimitiveValue>;
    readonly steps: readonly ReplayableTraceStep[];
}
export interface ReplayAgainstImplResult {
    readonly ok: boolean;
    readonly stepsReplayed: number;
    readonly reproducedViolation: boolean;
    readonly violatedInvariants?: readonly string[];
    readonly error?: ConformanceError;
    readonly message?: string;
}
/**
 * Replays a Z3 counterexample trace (or any recorded trace) step-by-step against a real implementation
 * adapter, checking state/actor/record equivalence after every step and reporting whether the real
 * implementation reproduces the model's invariant violation or diverges from the model.
 */
export declare function replayAgainstImpl<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>, Ctx = unknown>(flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>, trace: ReplayableTrace<P>, adapter: ImplAdapter<State, P, A, Transitions, R, Ctx>): Promise<ReplayAgainstImplResult>;
export interface FuzzAgainstImplOptions<P extends ParamsSchema = ParamsSchema> {
    readonly seed?: number;
    readonly traces?: number;
    readonly maxSteps?: number;
    readonly params?: ResolvedParams<P> | ((rng: () => number) => ResolvedParams<P>);
}
export interface FuzzAgainstImplResult {
    readonly ok: boolean;
    readonly seed: number;
    readonly tracesRun: number;
    readonly totalSteps: number;
    readonly rejectionsChecked: number;
    readonly failedTrace?: readonly RecordedConformanceStep[];
    readonly error?: ConformanceError;
    readonly message?: string;
}
/**
 * Deterministic model-based conformance fuzzer: generates random valid and guard-rejected action
 * sequences from a compiled flow and executes them against a real implementation adapter, asserting
 * bidirectional guard parity and state/actor/record equivalence on every step.
 */
export declare function fuzzAgainstImpl<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>, Ctx = unknown>(flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>, adapter: ImplAdapter<State, P, A, Transitions, R, Ctx>, options?: FuzzAgainstImplOptions<P>): Promise<FuzzAgainstImplResult>;
//# sourceMappingURL=conformance.d.ts.map