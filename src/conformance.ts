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
  readonly params?: P;
  readonly actors?: A;
  readonly records?: Record<string, { count: number }>;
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

export interface ImplActionCall {
  readonly args?: Record<string, PrimitiveValue>;
  readonly actorIndex?: number;
}

export interface ImplAdapter<
  State extends FlowStateBase<any>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
  Ctx = unknown,
> {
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

function resolveStepActorIndex(step: ReplayableTraceStep): number | undefined {
  if (step.actorIndex !== undefined) return step.actorIndex;
  if (step.actorLabel && step.actorLabel.includes("#")) {
    const n = Number(step.actorLabel.split("#").pop());
    if (Number.isInteger(n)) return n;
  }
  return undefined;
}

/**
 * Replays a Z3 counterexample trace (or any recorded trace) step-by-step against a real implementation
 * adapter, checking state/actor/record equivalence after every step and reporting whether the real
 * implementation reproduces the model's invariant violation or diverges from the model.
 */
export async function replayAgainstImpl<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  InvKey extends string,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
  Ctx = unknown,
>(
  flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>,
  trace: ReplayableTrace<P>,
  adapter: ImplAdapter<State, P, A, Transitions, R, Ctx>,
): Promise<ReplayAgainstImplResult> {
  const params = (trace.params ?? {}) as ResolvedParams<P>;
  const ctx = await adapter.setup(params);
  let stepsReplayed = 0;
  try {
    const initInst = (Object.keys(params as Record<string, unknown>).length > 0
      ? (flow.initUnchecked as any)(params)
      : (flow.initUnchecked as any)()) as FlowInstanceState<State, P, A, R>;
    let current = initInst;
    const history: RecordedConformanceStep[] = [];

    const checkObs = (observed: Partial<State> | ObservedSnapshot<State, A, R>, stepIndex: number, action?: string, isInit = false) => {
      const snap: ObservedSnapshot<State, A, R> = isObservedSnapshot(observed) ? observed : { state: observed };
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
            message: `[${flow.name}] ${isInit ? "Initial state" : `Step #${stepIndex} (${action})`} drifted from model: ${fmtDiffs(diffs)}`,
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
            message: `[${flow.name}] ${isInit ? "Initial actor state" : `Step #${stepIndex} (${action})`} drifted from model: ${fmtDiffs(diffs)}`,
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
            message: `[${flow.name}] ${isInit ? "Initial record state" : `Step #${stepIndex} (${action})`} drifted from model: ${fmtDiffs(diffs)}`,
          });
        }
      }
    };

    checkObs(await adapter.observe(ctx), 0, undefined, true);
    const initInv = flow.checkInvariants(current);
    if (!initInv.ok && trace.steps.length === 0) {
      return { ok: true, stepsReplayed: 0, reproducedViolation: true, violatedInvariants: initInv.violated };
    }

    for (let i = 0; i < trace.steps.length; i++) {
      const step = trace.steps[i];
      const actorIndex = resolveStepActorIndex(step);
      const stepOpts =
        step.args !== undefined || actorIndex !== undefined
          ? { ...(step.args !== undefined ? { args: step.args } : {}), ...(actorIndex !== undefined ? { actorIndex } : {}) }
          : undefined;
      const handler = (adapter.actions as Record<string, (c: Ctx, o: ImplActionCall) => any>)[step.action];
      if (!handler) {
        throw new Error(`[${flow.name}] ImplAdapter is missing handler for action "${step.action}".`);
      }
      let implRejected = false;
      try {
        const ret = await handler(ctx, { args: step.args, actorIndex });
        if (ret === false) implRejected = true;
      } catch (err) {
        if (adapter.isRejectionError ? adapter.isRejectionError(err) : true) implRejected = true;
        else throw err;
      }
      if (implRejected) {
        throw new ConformanceError({
          flowName: flow.name,
          kind: "expected_rejection_but_allowed",
          stepIndex: i + 1,
          action: step.action,
          history: [...history],
          message: `[${flow.name}] Step #${i + 1}: real implementation rejected ${fmtCall(step.action, stepOpts)}, but the model allowed it — tighten the model guard.`,
        });
      }
      current = (stepOpts !== undefined
        ? (flow.stepUnchecked as any)(current, step.action, stepOpts)
        : (flow.stepUnchecked as any)(current, step.action)) as FlowInstanceState<State, P, A, R>;
      stepsReplayed = i + 1;
      history.push({
        index: i + 1,
        action: step.action,
        ...(actorIndex !== undefined ? { actorIndex } : {}),
        ...(step.args !== undefined ? { args: step.args } : {}),
        outcome: "accepted",
      });
      checkObs(await adapter.observe(ctx), i + 1, step.action);
    }

    const finalInv = flow.checkInvariants(current);
    return {
      ok: true,
      stepsReplayed,
      reproducedViolation: !finalInv.ok,
      ...(!finalInv.ok ? { violatedInvariants: finalInv.violated } : {}),
    };
  } catch (err) {
    if (err instanceof ConformanceError) {
      return {
        ok: false,
        stepsReplayed,
        reproducedViolation: false,
        error: err,
        message: err.message,
      };
    }
    throw err;
  } finally {
    if (adapter.teardown) await adapter.teardown(ctx);
  }
}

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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function sampleSchemaVal(spec: any, rng: () => number, records?: Record<string, { count: number }>): PrimitiveValue {
  if (spec === "bool" || spec?.type === "bool") return rng() < 0.5;
  if (Array.isArray(spec)) return spec[Math.floor(rng() * spec.length)];
  if (Array.isArray(spec?.enum)) return spec.enum[Math.floor(rng() * spec.enum.length)];
  if (spec?.type === "index" && spec.record && records?.[spec.record]) {
    return Math.floor(rng() * records[spec.record].count);
  }
  const lo = typeof spec?.min === "number" ? spec.min : 0;
  const hi = typeof spec?.max === "number" ? spec.max : lo + 5;
  return lo + Math.floor(rng() * (hi - lo + 1));
}

/**
 * Deterministic model-based conformance fuzzer: generates random valid and guard-rejected action
 * sequences from a compiled flow and executes them against a real implementation adapter, asserting
 * bidirectional guard parity and state/actor/record equivalence on every step.
 */
export async function fuzzAgainstImpl<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  InvKey extends string,
  Transitions extends Record<string, any>,
  R extends RecordsSchema = Record<never, never>,
  Ctx = unknown,
>(
  flow: ConformanceFlow<S, State, P, A, InvKey, Transitions, R>,
  adapter: ImplAdapter<State, P, A, Transitions, R, Ctx>,
  options: FuzzAgainstImplOptions<P> = {},
): Promise<FuzzAgainstImplResult> {
  const seed = options.seed ?? 1337;
  const numTraces = options.traces ?? 20;
  const maxSteps = options.maxSteps ?? 15;
  const rng = mulberry32(seed);
  const actionNames = Object.keys(flow.transitions);
  let totalSteps = 0;
  let rejectionsChecked = 0;

  for (let tr = 0; tr < numTraces; tr++) {
    const params = (
      typeof options.params === "function"
        ? (options.params as (r: () => number) => ResolvedParams<P>)(rng)
        : options.params ??
          (flow.params
            ? Object.fromEntries(Object.entries(flow.params).map(([k, spec]) => [k, sampleSchemaVal(spec, rng, flow.records)]))
            : {})
    ) as ResolvedParams<P>;
    const ctx = await adapter.setup(params);
    try {
      const tracker = createConformanceTracker(flow, {
        params,
        initialObserved: await adapter.observe(ctx),
      });
      for (let step = 0; step < maxSteps; step++) {
        const action = actionNames[Math.floor(rng() * actionNames.length)];
        const tDef = flow.transitions[action];
        const actorIndex =
          tDef?.actor && flow.actors?.[tDef.actor]
            ? Math.floor(rng() * (flow.actors[tDef.actor].count as number))
            : undefined;
        const args = tDef?.args
          ? Object.fromEntries(Object.entries(tDef.args).map(([k, spec]) => [k, sampleSchemaVal(spec, rng, flow.records)]))
          : undefined;
        const handler = (adapter.actions as Record<string, (c: Ctx, o: ImplActionCall) => any>)[action];
        if (!handler) throw new Error(`[${flow.name}] ImplAdapter is missing handler for action "${action}".`);

        let implRejected = false;
        try {
          const ret = await handler(ctx, { args, actorIndex });
          if (ret === false) implRejected = true;
        } catch (err) {
          if (adapter.isRejectionError ? adapter.isRejectionError(err) : true) implRejected = true;
          else throw err;
        }

        totalSteps++;
        if (implRejected) {
          rejectionsChecked++;
          tracker.expectRejected(action, { args, actorIndex });
          tracker.assertMatches(await adapter.observe(ctx));
        } else {
          tracker.record(action, { args, actorIndex, observed: await adapter.observe(ctx) });
        }
      }
    } catch (err) {
      if (err instanceof ConformanceError) {
        return {
          ok: false,
          seed,
          tracesRun: tr + 1,
          totalSteps,
          rejectionsChecked,
          failedTrace: err.history,
          error: err,
          message: err.message,
        };
      }
      throw err;
    } finally {
      if (adapter.teardown) await adapter.teardown(ctx);
    }
  }
  return { ok: true, seed, tracesRun: numTraces, totalSteps, rejectionsChecked };
}
