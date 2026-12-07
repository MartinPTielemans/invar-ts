import type {
  ActorsSchema,
  FlowInstanceState,
  FlowStateBase,
  ParamsSchema,
  PrimitiveValue,
  RecordsSchema,
  ResolvedParams,
} from "./flow.js";

/** Structural subset of CompiledFlow so conformance trackers work across ESM/CJS/dist boundaries. */
export interface ConformanceFlow<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  InvKey extends string,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
> {
  readonly name: string;
  readonly states: readonly S[];
  readonly transitions: Transitions;
  initUnchecked(...args: any[]): FlowInstanceState<State, P, A, R>;
  can(inst: FlowInstanceState<State, P, A, R>, action: any, ...opts: any[]): boolean;
  stepUnchecked(inst: FlowInstanceState<State, P, A, R>, action: any, ...opts: any[]): FlowInstanceState<State, P, A, R>;
  checkInvariants(inst: FlowInstanceState<State, P, A, R>): { ok: true } | { ok: false; violated: InvKey[] };
}

export type ObservedActorState<A extends ActorsSchema> = {
  readonly [K in keyof A]?: readonly Partial<Record<keyof A[K]["initial"], PrimitiveValue>>[];
};

export type ObservedRecordState<R extends RecordsSchema> = {
  readonly [K in keyof R]?: readonly Partial<Record<string, PrimitiveValue>>[];
};

export interface ObservedSnapshot<
  State extends FlowStateBase<any>,
  A extends ActorsSchema = Record<never, never>,
  R extends RecordsSchema = Record<never, never>,
> {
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

export type ConformanceFailureKind =
  | "initial_invariant_violation"
  | "initial_state_drift"
  | "unexpected_transition"
  | "expected_rejection_but_allowed"
  | "invariant_violation"
  | "state_drift"
  | "actor_drift"
  | "record_drift";

export interface ConformanceFieldDiff {
  readonly field: string;
  readonly expected: PrimitiveValue | undefined;
  readonly observed: PrimitiveValue | undefined;
}

export class ConformanceError extends Error {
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
  }) {
    super(opts.message);
    this.name = "ConformanceError";
    this.flowName = opts.flowName;
    this.kind = opts.kind;
    this.stepIndex = opts.stepIndex;
    this.action = opts.action;
    this.diffs = opts.diffs;
    this.violatedInvariants = opts.violatedInvariants;
    this.history = opts.history;
  }
}

export interface TraceEvent<
  State extends FlowStateBase<any>,
  A extends ActorsSchema,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
> {
  readonly action: keyof Transitions & string;
  readonly args?: Record<string, PrimitiveValue>;
  readonly actorIndex?: number;
  /** Observed partial/full real-system state after this action (compared against the verified flow). */
  readonly observed?: Partial<State> | ObservedSnapshot<State, A, R>;
  /** Set true if the real system rejected this action and you want to verify the spec also rejects it. */
  readonly rejected?: boolean;
}

export interface TraceCheckInput<
  State extends FlowStateBase<any>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
> {
  readonly params?: ResolvedParams<P>;
  readonly initialObserved?: Partial<State> | ObservedSnapshot<State, A, R>;
  readonly steps: readonly TraceEvent<State, A, Transitions, R>[];
}

export type TraceCheckResult<
  State extends FlowStateBase<any>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema = Record<never, never>,
> =
  | {
      readonly ok: true;
      readonly stepsChecked: number;
      readonly finalState: FlowInstanceState<State, P, A, R>;
      readonly history: readonly RecordedConformanceStep[];
    }
  | {
      readonly ok: false;
      readonly error: ConformanceError;
      readonly stepIndex: number;
      readonly kind: ConformanceFailureKind;
      readonly message: string;
      readonly diffs?: readonly ConformanceFieldDiff[];
      readonly violatedInvariants?: readonly string[];
      readonly history: readonly RecordedConformanceStep[];
    };

function isObservedSnapshot<State extends FlowStateBase<any>, A extends ActorsSchema, R extends RecordsSchema>(
  value: Partial<State> | ObservedSnapshot<State, A, R>,
): value is ObservedSnapshot<State, A, R> {
  if (typeof value !== "object" || value === null) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((k) => k === "state" || k === "actors" || k === "records");
}

function diffState<State extends FlowStateBase<any>>(
  expected: State,
  observed: Partial<State>,
  prefix = "state",
): ConformanceFieldDiff[] {
  const diffs: ConformanceFieldDiff[] = [];
  for (const [k, obsVal] of Object.entries(observed)) {
    if (obsVal === undefined) continue;
    const expVal = expected[k];
    if (expVal !== obsVal) {
      diffs.push({ field: `${prefix}.${k}`, expected: expVal, observed: obsVal as PrimitiveValue });
    }
  }
  return diffs;
}

function diffCollection(
  expected: Record<string, Record<string, PrimitiveValue>[]>,
  observed: Record<string, readonly Partial<Record<string, PrimitiveValue>>[] | undefined>,
  rootLabel: "actors" | "records",
): ConformanceFieldDiff[] {
  const diffs: ConformanceFieldDiff[] = [];
  for (const [group, obsList] of Object.entries(observed)) {
    if (!obsList) continue;
    const expList = expected[group];
    if (!expList) {
      diffs.push({ field: `${rootLabel}.${group}`, expected: undefined, observed: `[length ${obsList.length}]` });
      continue;
    }
    for (let i = 0; i < obsList.length; i++) {
      const obsRow = obsList[i];
      if (!obsRow) continue;
      const expRow = expList[i];
      if (!expRow) {
        diffs.push({ field: `${rootLabel}.${group}[${i}]`, expected: undefined, observed: JSON.stringify(obsRow) });
        continue;
      }
      for (const [field, obsVal] of Object.entries(obsRow)) {
        if (obsVal === undefined) continue;
        if (expRow[field] !== obsVal) {
          diffs.push({
            field: `${rootLabel}.${group}[${i}].${field}`,
            expected: expRow[field],
            observed: obsVal as PrimitiveValue,
          });
        }
      }
    }
  }
  return diffs;
}

function fmtDiffs(diffs: readonly ConformanceFieldDiff[]): string {
  return diffs.map((d) => `${d.field}: expected ${JSON.stringify(d.expected)}, observed ${JSON.stringify(d.observed)}`).join("; ");
}

function fmtCall(action: string, opts?: { actorIndex?: number; args?: Record<string, PrimitiveValue> }): string {
  const actor = opts?.actorIndex !== undefined ? `[#${opts.actorIndex}] ` : "";
  const args = opts?.args ? Object.entries(opts.args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ") : "";
  return `${actor}${action}(${args})`;
}

export interface ConformanceTracker<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
> {
  readonly flowName: string;
  /** Current verified spec instance state. */
  state(): FlowInstanceState<State, P, A, R>;
  /** All conformance steps recorded so far. */
  history(): readonly RecordedConformanceStep[];
  /**
   * Record a transition executed by the real system, verify the spec allows it and preserves all
   * invariants, and assert that any observed real-system fields match the verified spec state.
   */
  record<K extends keyof Transitions & string>(
    action: K,
    opts?: {
      readonly args?: Record<string, PrimitiveValue>;
      readonly actorIndex?: number;
      readonly observed?: Partial<State> | ObservedSnapshot<State, A, R>;
    },
  ): FlowInstanceState<State, P, A, R>;
  /**
   * Assert that an action rejected by the real system is also rejected by the verified spec.
   */
  expectRejected<K extends keyof Transitions & string>(
    action: K,
    opts?: {
      readonly args?: Record<string, PrimitiveValue>;
      readonly actorIndex?: number;
    },
  ): void;
  /**
   * Compare an observed real-system snapshot against the current spec state and verify all invariants.
   */
  assertMatches(observed: Partial<State> | ObservedSnapshot<State, A, R>): void;
}

export function createConformanceTracker<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  InvKey extends string,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
>(
  flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>,
  options?: {
    readonly params?: ResolvedParams<P>;
    readonly initialObserved?: Partial<State> | ObservedSnapshot<State, A, R>;
  },
): ConformanceTracker<S, State, P, A, Transitions, R> {
  const history: RecordedConformanceStep[] = [];
  const initRaw = (options?.params !== undefined ? (flow.initUnchecked as any)(options.params) : (flow.initUnchecked as any)()) as FlowInstanceState<State, P, A, R>;
  const initCheck = flow.checkInvariants(initRaw);
  if (!initCheck.ok) {
    throw new ConformanceError({
      flowName: flow.name,
      kind: "initial_invariant_violation",
      stepIndex: 0,
      violatedInvariants: initCheck.violated,
      history: [],
      message: `[${flow.name}] Initial state violates invariant(s): ${initCheck.violated.join(", ")}`,
    });
  }
  let current = initRaw;

  function checkObserved(
    observed: Partial<State> | ObservedSnapshot<State, A, R>,
    stepIndex: number,
    action?: string,
    isInit = false,
  ) {
    const snap: ObservedSnapshot<State, A, R> = isObservedSnapshot(observed)
      ? observed
      : { state: observed };
    if (snap.state) {
      const diffs = diffState(current.s, snap.state);
      if (diffs.length > 0) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: isInit ? "initial_state_drift" : "state_drift",
          stepIndex,
          action,
          diffs,
          history: [...history],
          message: `[${flow.name}] ${isInit ? "Initial state" : `Step #${stepIndex} (${action})`} drifted from verified model: ${fmtDiffs(diffs)}`,
        });
      }
    }
    if (snap.actors) {
      const diffs = diffCollection(current.actors as Record<string, Record<string, PrimitiveValue>[]>, snap.actors, "actors");
      if (diffs.length > 0) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: isInit ? "initial_state_drift" : "actor_drift",
          stepIndex,
          action,
          diffs,
          history: [...history],
          message: `[${flow.name}] ${isInit ? "Initial actor state" : `Step #${stepIndex} (${action})`} drifted from verified model: ${fmtDiffs(diffs)}`,
        });
      }
    }
    if (snap.records) {
      const diffs = diffCollection(current.records as Record<string, Record<string, PrimitiveValue>[]>, snap.records, "records");
      if (diffs.length > 0) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: isInit ? "initial_state_drift" : "record_drift",
          stepIndex,
          action,
          diffs,
          history: [...history],
          message: `[${flow.name}] ${isInit ? "Initial record state" : `Step #${stepIndex} (${action})`} drifted from verified model: ${fmtDiffs(diffs)}`,
        });
      }
    }
  }

  if (options?.initialObserved) {
    checkObserved(options.initialObserved, 0, undefined, true);
  }

  return {
    flowName: flow.name,
    state: () => current,
    history: () => [...history],
    record(action, opts) {
      const stepIndex = history.length + 1;
      const stepOpts =
        opts?.args !== undefined || opts?.actorIndex !== undefined
          ? { ...(opts.args !== undefined ? { args: opts.args } : {}), ...(opts.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}) }
          : undefined;
      const allowed = stepOpts !== undefined
        ? (flow.can as any)(current, action, stepOpts)
        : (flow.can as any)(current, action);
      if (!allowed) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: "unexpected_transition",
          stepIndex,
          action,
          history: [...history],
          message: `[${flow.name}] Step #${stepIndex}: real code executed ${fmtCall(action, opts)}, but the verified model forbids it from status=${JSON.stringify(current.s.status)} (state=${JSON.stringify(current.s)})`,
        });
      }
      const next = (stepOpts !== undefined
        ? (flow.stepUnchecked as any)(current, action, stepOpts)
        : (flow.stepUnchecked as any)(current, action)) as FlowInstanceState<State, P, A, R>;
      const inv = flow.checkInvariants(next);
      if (!inv.ok) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: "invariant_violation",
          stepIndex,
          action,
          violatedInvariants: inv.violated,
          history: [...history],
          message: `[${flow.name}] Step #${stepIndex}: ${fmtCall(action, opts)} violated invariant(s): ${inv.violated.join(", ")}`,
        });
      }
      current = next;
      history.push({
        index: stepIndex,
        action,
        ...(opts?.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}),
        ...(opts?.args !== undefined ? { args: opts.args } : {}),
        outcome: "accepted",
      });
      if (opts?.observed) {
        checkObserved(opts.observed, stepIndex, action);
      }
      return current;
    },
    expectRejected(action, opts) {
      const stepIndex = history.length + 1;
      const stepOpts =
        opts?.args !== undefined || opts?.actorIndex !== undefined
          ? { ...(opts.args !== undefined ? { args: opts.args } : {}), ...(opts.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}) }
          : undefined;
      const allowed = stepOpts !== undefined
        ? (flow.can as any)(current, action, stepOpts)
        : (flow.can as any)(current, action);
      if (allowed) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: "expected_rejection_but_allowed",
          stepIndex,
          action,
          history: [...history],
          message: `[${flow.name}] Step #${stepIndex}: real code rejected ${fmtCall(action, opts)}, but the verified model allowed it from status=${JSON.stringify(current.s.status)}`,
        });
      }
      history.push({
        index: stepIndex,
        action,
        ...(opts?.actorIndex !== undefined ? { actorIndex: opts.actorIndex } : {}),
        ...(opts?.args !== undefined ? { args: opts.args } : {}),
        outcome: "rejected",
      });
    },
    assertMatches(observed) {
      const inv = flow.checkInvariants(current);
      if (!inv.ok) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: "invariant_violation",
          stepIndex: history.length,
          violatedInvariants: inv.violated,
          history: [...history],
          message: `[${flow.name}] Current state violates invariant(s): ${inv.violated.join(", ")}`,
        });
      }
      checkObserved(observed, history.length, history[history.length - 1]?.action);
    },
  };
}

export function verifyTrace<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  InvKey extends string,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
>(
  flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>,
  input: TraceCheckInput<State, P, A, Transitions, R>,
): TraceCheckResult<State, P, A, R> {
  try {
    const tracker = createConformanceTracker(flow, {
      params: input.params,
      initialObserved: input.initialObserved,
    });
    for (const step of input.steps) {
      if (step.rejected) {
        tracker.expectRejected(step.action, {
          args: step.args,
          actorIndex: step.actorIndex,
        });
      } else {
        tracker.record(step.action, {
          args: step.args,
          actorIndex: step.actorIndex,
          observed: step.observed,
        });
      }
    }
    return {
      ok: true,
      stepsChecked: input.steps.length,
      finalState: tracker.state(),
      history: tracker.history(),
    };
  } catch (err) {
    if (err instanceof ConformanceError) {
      return {
        ok: false,
        error: err,
        stepIndex: err.stepIndex,
        kind: err.kind,
        message: err.message,
        diffs: err.diffs,
        violatedInvariants: err.violatedInvariants,
        history: err.history,
      };
    }
    throw err;
  }
}

export function assertTraceConforms<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  InvKey extends string,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
>(
  flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>,
  input: TraceCheckInput<State, P, A, Transitions, R>,
): FlowInstanceState<State, P, A, R> {
  const result = verifyTrace(flow, input);
  if (!result.ok) throw result.error;
  return result.finalState;
}
