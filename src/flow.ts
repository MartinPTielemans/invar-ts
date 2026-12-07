export type PrimitiveValue = string | number | boolean;

export type FlowStateBase<S extends string> = {
  status: S;
  [key: string]: PrimitiveValue;
};

export interface ParamSpec {
  type?: "int" | "bool";
  min?: number;
  max?: number;
}

export type ParamsSchema = Record<string, ParamSpec>;

export type ResolvedParams<P extends ParamsSchema> = {
  readonly [K in keyof P]: P[K]["type"] extends "bool" ? boolean : number;
};

export type ArgFieldType = "int" | "bool";
export type ArgsSchema = Record<string, ArgFieldType>;

export type ResolvedArgs<M extends ArgsSchema | undefined> = M extends ArgsSchema
  ? { readonly [K in keyof M]: M[K] extends "bool" ? boolean : number }
  : Record<string, never>;

export interface ActorDef<
  A extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>,
> {
  count: number;
  initial: A;
}

export type ActorsSchema = Record<string, ActorDef<any>>;

type WidenPrimitive<V> = V extends number
  ? number
  : V extends boolean
    ? boolean
    : V extends string
      ? string
      : V;

type WidenRecord<R> = { -readonly [K in keyof R]: WidenPrimitive<R[K]> };

export type ResolvedActors<A extends ActorsSchema> = {
  readonly [K in keyof A]: readonly WidenRecord<A[K]["initial"]>[];
};

export interface DerivedCtx<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
> {
  s: NoInfer<State>;
  p: ResolvedParams<NoInfer<P>>;
  actors: ResolvedActors<NoInfer<A>>;
}

export type DerivedValues = Record<string, number | boolean>;

export type DerivedSchema<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
> = { [K in keyof D]: (ctx: DerivedCtx<State, P, A>) => D[K] };

export type ResolvedDerived<D extends DerivedValues> = {
  readonly [K in keyof D]: D[K];
};

export interface InvariantCtx<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
> {
  s: NoInfer<State>;
  p: ResolvedParams<NoInfer<P>>;
  d: ResolvedDerived<NoInfer<D>>;
  actors: ResolvedActors<NoInfer<A>>;
}

export interface TransitionCtx<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
  M extends ArgsSchema | undefined,
  ActorKey extends keyof A | undefined,
> {
  s: NoInfer<State>;
  args: ResolvedArgs<M>;
  p: ResolvedParams<NoInfer<P>>;
  d: ResolvedDerived<NoInfer<D>>;
  actors: ResolvedActors<NoInfer<A>>;
  actor: ActorKey extends keyof A ? WidenRecord<A[ActorKey]["initial"]> : undefined;
  others: ActorKey extends keyof A
    ? readonly WidenRecord<A[ActorKey]["initial"]>[]
    : readonly never[];
}

export interface TransitionDef<
  State,
  S extends string,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
  M extends ArgsSchema | undefined = undefined,
  ActorKey extends keyof A | undefined = undefined,
> {
  from: readonly S[];
  to?: S;
  actor?: ActorKey;
  args?: M;
  guard?: (ctx: TransitionCtx<State, P, A, D, M, ActorKey>) => boolean;
  apply: (ctx: TransitionCtx<State, P, A, D, M, ActorKey>) => NoInfer<State>;
  applyActor?: ActorKey extends keyof A
    ? (ctx: TransitionCtx<State, P, A, D, M, ActorKey>) => WidenRecord<A[ActorKey]["initial"]>
    : never;
}

export interface TransitionBuilder<
  State,
  S extends string,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
> {
  on<
    const M extends ArgsSchema | undefined = undefined,
    const ActorKey extends keyof A | undefined = undefined,
  >(
    def: TransitionDef<State, S, P, A, D, M, ActorKey>,
  ): TransitionDef<State, S, P, A, D, M, ActorKey>;
}

export interface FlowConfig<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
  InvKey extends string,
  Transitions extends Record<string, TransitionDef<State, S, P, A, D, any, any>>,
> {
  name: string;
  states: readonly S[];
  params?: P;
  actors?: A;
  initial: State | ((p: ResolvedParams<P>) => State);
  derived?: DerivedSchema<State, P, A, D>;
  invariants: Record<InvKey, (ctx: InvariantCtx<State, P, A, D>) => boolean>;
  transitions:
    | Transitions
    | ((t: TransitionBuilder<State, S, P, A, D>) => Transitions);
}

export interface FlowInstanceState<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
> {
  s: State;
  p: ResolvedParams<P>;
  actors: { [K in keyof A]: WidenRecord<A[K]["initial"]>[] };
}

type StepOpts<T> = T extends TransitionDef<any, any, any, any, any, infer M, infer ActorKey>
  ? (M extends ArgsSchema ? { args: ResolvedArgs<M> } : { args?: undefined }) &
      (ActorKey extends string ? { actorIndex: number } : { actorIndex?: undefined })
  : never;

type NeedsOpts<T> = T extends TransitionDef<any, any, any, any, any, infer M, infer ActorKey>
  ? M extends ArgsSchema
    ? true
    : ActorKey extends string
      ? true
      : false
  : false;

export interface CompiledFlow<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  D extends DerivedValues,
  InvKey extends string,
  Transitions extends Record<string, TransitionDef<State, S, P, A, D, any, any>>,
> {
  readonly name: string;
  readonly states: readonly S[];
  readonly transitions: Transitions;
  init(
    ...args: keyof P extends never ? [] : [params: ResolvedParams<P>]
  ): FlowInstanceState<State, P, A>;
  derive(inst: FlowInstanceState<State, P, A>): ResolvedDerived<D>;
  can<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A>,
    action: K,
    ...opts: NeedsOpts<Transitions[K]> extends true ? [StepOpts<Transitions[K]>] : [StepOpts<Transitions[K]>?]
  ): boolean;
  step<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A>,
    action: K,
    ...opts: NeedsOpts<Transitions[K]> extends true ? [StepOpts<Transitions[K]>] : [StepOpts<Transitions[K]>?]
  ): FlowInstanceState<State, P, A>;
  /** Executes a transition without throwing on post-state invariant violations (used by runtime counterexample replay and differential testing). */
  stepUnchecked<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A>,
    action: K,
    ...opts: NeedsOpts<Transitions[K]> extends true ? [StepOpts<Transitions[K]>] : [StepOpts<Transitions[K]>?]
  ): FlowInstanceState<State, P, A>;
  /** Creates an initial state without throwing on invariant violations (used by base-case replay). */
  initUnchecked(
    ...args: keyof P extends never ? [] : [params: ResolvedParams<P>]
  ): FlowInstanceState<State, P, A>;
  checkInvariants(
    inst: FlowInstanceState<State, P, A>,
  ): { ok: true } | { ok: false; violated: InvKey[] };
}

export function defineFlow<
  const S extends string,
  State extends FlowStateBase<S>,
  const P extends ParamsSchema = Record<never, never>,
  A extends ActorsSchema = Record<never, never>,
  D extends DerivedValues = Record<never, never>,
  InvKey extends string = string,
  Transitions extends Record<string, TransitionDef<State, S, P, A, D, any, any>> = Record<
    string,
    TransitionDef<State, S, P, A, D, any, any>
  >,
>(
  config: FlowConfig<S, State, P, A, D, InvKey, Transitions>,
): CompiledFlow<S, State, P, A, D, InvKey, Transitions> {
  const builder: TransitionBuilder<State, S, P, A, D> = {
    on: (def) => def,
  };
  const resolvedTransitions =
    typeof config.transitions === "function"
      ? config.transitions(builder)
      : config.transitions;

  function derive(inst: FlowInstanceState<State, P, A>): ResolvedDerived<D> {
    const out: Record<string, number | boolean> = {};
    if (config.derived) {
      const ctx: DerivedCtx<State, P, A> = { s: inst.s, p: inst.p, actors: inst.actors };
      for (const [key, fn] of Object.entries(config.derived)) {
        out[key] = (fn as (ctx: DerivedCtx<State, P, A>) => number | boolean)(ctx);
      }
    }
    return out as ResolvedDerived<D>;
  }

  function checkInvariants(inst: FlowInstanceState<State, P, A>) {
    const d = derive(inst);
    const violated: InvKey[] = [];
    for (const [name, fn] of Object.entries(config.invariants) as [
      InvKey,
      (ctx: InvariantCtx<State, P, A, D>) => boolean,
    ][]) {
      if (!fn({ s: inst.s, p: inst.p, d, actors: inst.actors })) {
        violated.push(name);
      }
    }
    return violated.length === 0
      ? { ok: true as const }
      : { ok: false as const, violated };
  }

  function validateParams(p: ResolvedParams<P>) {
    if (!config.params) return;
    for (const [k, spec] of Object.entries(config.params)) {
      const val = (p as Record<string, number | boolean>)[k];
      if (spec.type === "bool") {
        if (typeof val !== "boolean") {
          throw new Error(`[${config.name}] Param "${k}" must be a boolean`);
        }
      } else {
        if (typeof val !== "number" || !Number.isInteger(val)) {
          throw new Error(`[${config.name}] Param "${k}" must be an integer`);
        }
        if (spec.min !== undefined && val < spec.min) {
          throw new Error(`[${config.name}] Param "${k}" must be >= ${spec.min}`);
        }
        if (spec.max !== undefined && val > spec.max) {
          throw new Error(`[${config.name}] Param "${k}" must be <= ${spec.max}`);
        }
      }
    }
  }

  function buildCtx(
    inst: FlowInstanceState<State, P, A>,
    t: TransitionDef<State, S, P, A, D, any, any>,
    opts?: { args?: Record<string, number | boolean>; actorIndex?: number },
  ) {
    let actorVal: any = undefined;
    let othersVal: any[] = [];
    if (t.actor) {
      const list = inst.actors[t.actor as keyof A];
      const idx = opts?.actorIndex ?? 0;
      if (idx < 0 || idx >= list.length) {
        throw new Error(
          `[${config.name}] Invalid actorIndex ${idx} for actor "${String(t.actor)}"`,
        );
      }
      actorVal = list[idx];
      othersVal = list.filter((_, i) => i !== idx);
    }
    return {
      s: inst.s,
      args: (opts?.args ?? {}) as any,
      p: inst.p,
      d: derive(inst),
      actors: inst.actors,
      actor: actorVal,
      others: othersVal as any,
    };
  }

  function createInitial(p: ResolvedParams<P>): FlowInstanceState<State, P, A> {
    validateParams(p);
    const s =
      typeof config.initial === "function"
        ? { ...(config.initial as (p: ResolvedParams<P>) => State)(p) }
        : { ...config.initial };
    const actors = {} as { [K in keyof A]: WidenRecord<A[K]["initial"]>[] };
    if (config.actors) {
      for (const [k, def] of Object.entries(config.actors)) {
        actors[k as keyof A] = Array.from({ length: def.count }, () => ({
          ...def.initial,
        })) as WidenRecord<A[keyof A]["initial"]>[];
      }
    }
    return { s, p, actors };
  }

  function applyStepRaw<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A>,
    action: K,
    opts?: { args?: Record<string, number | boolean>; actorIndex?: number },
  ): FlowInstanceState<State, P, A> {
    const t = resolvedTransitions[action];
    if (!t) throw new Error(`[${config.name}] Unknown transition: ${String(action)}`);
    if (!t.from.includes(inst.s.status)) {
      throw new Error(
        `[${config.name}] Transition "${String(action)}" not allowed from state "${inst.s.status}"`,
      );
    }
    const ctx = buildCtx(inst, t, opts);
    if (t.guard && !t.guard(ctx)) {
      throw new Error(`[${config.name}] Guard rejected transition "${String(action)}"`);
    }
    const applied = t.apply(ctx);
    const nextS: State = { ...applied, status: t.to ?? applied.status };
    const nextActors = { ...inst.actors };
    if (t.actor && t.applyActor) {
      const key = t.actor as keyof A;
      const idx = opts?.actorIndex ?? 0;
      const updatedActor = (t.applyActor as any)(ctx);
      nextActors[key] = inst.actors[key].map((item, i) =>
        i === idx ? { ...updatedActor } : item,
      );
    }
    return { s: nextS, p: inst.p, actors: nextActors };
  }

  return {
    name: config.name,
    states: config.states,
    transitions: resolvedTransitions,
    initUnchecked(...initArgs) {
      return createInitial((initArgs[0] ?? {}) as ResolvedParams<P>);
    },
    init(...initArgs) {
      const inst = createInitial((initArgs[0] ?? {}) as ResolvedParams<P>);
      const inv = checkInvariants(inst);
      if (!inv.ok) {
        throw new Error(
          `[${config.name}] Initial state violates invariant(s): ${inv.violated.join(", ")}`,
        );
      }
      return inst;
    },
    derive,
    can(inst, action, ...opts) {
      const t = resolvedTransitions[action];
      if (!t || !t.from.includes(inst.s.status)) return false;
      const ctx = buildCtx(inst, t, opts[0] as any);
      return t.guard ? t.guard(ctx) : true;
    },
    stepUnchecked(inst, action, ...opts) {
      return applyStepRaw(inst, action, opts[0] as any);
    },
    step(inst, action, ...opts) {
      const nextInst = applyStepRaw(inst, action, opts[0] as any);
      const inv = checkInvariants(nextInst);
      if (!inv.ok) {
        throw new Error(
          `[${config.name}] Runtime invariant violation after "${String(action)}": ${inv.violated.join(", ")}`,
        );
      }
      return nextInst;
    },
    checkInvariants,
  };
}
