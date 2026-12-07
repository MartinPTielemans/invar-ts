import type { ActorsSchema, FlowInstanceState, FlowStateBase, ParamsSchema, PrimitiveValue, RecordsSchema, ResolvedParams } from "./flow.js";
/** Structural subset of CompiledFlow so conformance trackers work across ESM/CJS/dist boundaries. */
export interface ConformanceFlow<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, InvKey extends string, Transitions extends Record<string, any>, R extends RecordsSchema = Record<never, never>> {
    readonly name: string;
    readonly states: readonly S[];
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
//# sourceMappingURL=conformance.d.ts.map