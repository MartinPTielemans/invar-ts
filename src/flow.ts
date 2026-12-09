export type PrimitiveValue = string | number | boolean;
export type FlowStateBase<S extends string> = { status?: S; [key: string]: PrimitiveValue | undefined };
export interface ParamSpec {
  type?: "int" | "bool" | "enum";
  min?: number;
  max?: number;
  enum?: readonly string[];
}
export type ParamsSchema = Record<string, ParamSpec>;
export type ResolvedParams<P extends ParamsSchema> = {
  readonly [K in keyof P]: P[K]["enum"] extends readonly (infer E extends string)[]
    ? E
    : P[K]["type"] extends "bool"
      ? boolean
      : number;
};
export interface IndexArgSpec<R extends RecordsSchema = RecordsSchema> {
  readonly type: "index";
  readonly record: keyof R & string;
}
export interface BoundedIntArgSpec {
  readonly type: "int";
  readonly min?: number;
  readonly max?: number;
}
export interface BoolArgSpec {
  readonly type: "bool";
}
export interface EnumArgSpec {
  readonly type: "enum";
  readonly enum: readonly string[];
}
export type ArgFieldType<R extends RecordsSchema = RecordsSchema> =
  | "int"
  | "bool"
  | readonly string[]
  | IndexArgSpec<R>
  | BoundedIntArgSpec
  | BoolArgSpec
  | EnumArgSpec;
export type ArgsSchema<R extends RecordsSchema = RecordsSchema> = Record<string, ArgFieldType<R>>;
export type ResolvedArgs<M extends ArgsSchema<any> | undefined> = M extends ArgsSchema<any>
  ? {
      readonly [K in keyof M]: M[K] extends "bool" | BoolArgSpec
        ? boolean
        : M[K] extends readonly (infer E extends string)[]
          ? E
          : M[K] extends { readonly enum: readonly (infer E extends string)[] }
            ? E
            : number;
    }
  : Record<string, never>;
export interface ActorDef<
  A extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>,
  P extends ParamsSchema = ParamsSchema,
> {
  count: number;
  initial: A | ((index: number, p: ResolvedParams<NoInfer<P>>) => A);
}
export type ActorsSchema = Record<string, ActorDef<any, any>>;
type ActorInitRow<T> = T extends (...args: any[]) => infer R ? R : T;

export interface RecordDef<
  Rec extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>,
  P extends ParamsSchema = ParamsSchema,
> {
  count: number;
  initial: Rec | ((index: number, p: ResolvedParams<NoInfer<P>>) => Rec);
}
export type RecordsSchema = Record<string, Record<string, PrimitiveValue>>;
export type RecordDefs<R extends RecordsSchema, P extends ParamsSchema = ParamsSchema> = { [K in keyof R]: RecordDef<R[K], P> };

type Widen<V> = V extends number
  ? number
  : V extends boolean
    ? boolean
    : V extends string
      ? string extends V
        ? string
        : V
      : V;
type WidenRec<R> = { -readonly [K in keyof R]: Widen<R[K]> };

export type ResolvedActors<A extends ActorsSchema> = { readonly [K in keyof A]: readonly WidenRec<ActorInitRow<A[K]["initial"]>>[] };
export type ResolvedRecords<R extends RecordsSchema> = { readonly [K in keyof R]: readonly WidenRec<R[K]>[] };
export type DerivedValues = Record<string, PrimitiveValue>;
export interface DerivedCtx<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema = Record<never, never>> {
  s: NoInfer<State>;
  p: ResolvedParams<NoInfer<P>>;
  actors: ResolvedActors<NoInfer<A>>;
  records: ResolvedRecords<NoInfer<R>>;
}
export type DerivedSchema<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues> = {
  [K in keyof D]: (ctx: DerivedCtx<State, P, A, R>) => D[K];
};
export type ResolvedDerived<D extends DerivedValues> = { readonly [K in keyof D]: D[K] };
export interface InvariantCtx<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues> {
  s: NoInfer<State>;
  p: ResolvedParams<NoInfer<P>>;
  d: ResolvedDerived<NoInfer<D>>;
  actors: ResolvedActors<NoInfer<A>>;
  records: ResolvedRecords<NoInfer<R>>;
}
export interface TransitionCtx<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  M extends ArgsSchema<R> | undefined,
  ActorKey extends keyof A | undefined,
> {
  s: NoInfer<State>;
  args: ResolvedArgs<M>;
  p: ResolvedParams<NoInfer<P>>;
  d: ResolvedDerived<NoInfer<D>>;
  actors: ResolvedActors<NoInfer<A>>;
  records: ResolvedRecords<NoInfer<R>>;
  actor: ActorKey extends keyof A ? WidenRec<A[ActorKey]["initial"]> : undefined;
  actorIndex: ActorKey extends keyof A ? number : undefined;
  others: ActorKey extends keyof A ? readonly WidenRec<A[ActorKey]["initial"]>[] : readonly never[];
}
export type RecordUpdateSpec<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  M extends ArgsSchema<R> | undefined,
  ActorKey extends keyof A | undefined,
  Rec extends Record<string, PrimitiveValue>,
> = (
  | { at: (ctx: TransitionCtx<State, P, A, R, D, M, ActorKey>) => number; where?: undefined; all?: undefined }
  | { where: (ctx: TransitionCtx<State, P, A, R, D, M, ActorKey> & { record: WidenRec<Rec>; index: number }) => boolean; at?: undefined; all?: undefined }
  | { all: true; at?: undefined; where?: undefined }
) & {
  update: (ctx: TransitionCtx<State, P, A, R, D, M, ActorKey> & { record: WidenRec<Rec>; index: number }) => WidenRec<Rec>;
};
export interface TransitionDef<
  State,
  S extends string,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  M extends ArgsSchema<R> | undefined = undefined,
  ActorKey extends keyof A | undefined = undefined,
> {
  from: S | readonly S[];
  to?: S;
  /** Optional source code anchor (e.g. "src/oms/cancelOrder.ts#L170-L215" or "src/oms/cancelOrder.ts#cancelOrder"). */
  source?: string;
  actor?: ActorKey;
  args?: M;
  guard?: (ctx: TransitionCtx<WidenRec<State>, P, A, R, D, M, ActorKey>) => boolean;
  apply?: (ctx: TransitionCtx<WidenRec<State>, P, A, R, D, M, ActorKey>) => WidenRec<NoInfer<State>>;
  applyActor?: ActorKey extends keyof A
    ? (ctx: TransitionCtx<WidenRec<State>, P, A, R, D, M, ActorKey>) => WidenRec<A[ActorKey]["initial"]>
    : never;
  applyRecords?: {
    [K in keyof R]?: RecordUpdateSpec<WidenRec<State>, P, A, R, D, M, ActorKey, R[K]>;
  };
}
export interface TransitionBuilder<
  State,
  S extends string,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
> {
  on<const M extends ArgsSchema<R> | undefined = undefined, const ActorKey extends keyof A | undefined = undefined>(
    def: TransitionDef<State, S, P, A, R, D, M, ActorKey>,
  ): TransitionDef<State, S, P, A, R, D, M, ActorKey>;
}
export interface FlowProtectionSpec {
  readonly table: string;
  readonly columns?: readonly string[];
  readonly allowedFiles?: readonly string[];
}
export interface FlowConfig<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  InvKey extends string,
  Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>>,
> {
  name: string;
  /** Optional source code anchor for drift checking (e.g. "src/oms/cancelOrder.ts#L1-L220"). */
  source?: string;
  /** Optional DB table/column protection spec checked by `invar check-bypasses`. */
  protects?: FlowProtectionSpec | readonly FlowProtectionSpec[];
  states: readonly S[];
  enums?: Record<string, readonly string[]>;
  params?: P;
  paramConstraints?: (p: ResolvedParams<P>) => boolean;
  actors?: A;
  records?: RecordDefs<R, P>;
  initial: State | ((p: ResolvedParams<P>) => State);
  derived?: DerivedSchema<State, P, A, R, D>;
  invariants: Record<InvKey, (ctx: InvariantCtx<State, P, A, R, D>) => boolean>;
  transitions: Transitions | ((t: TransitionBuilder<State, S, P, A, R, D>) => Transitions);
}
export type FlowInstanceState<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema = Record<never, never>,
> = {
  s: State;
  p: ResolvedParams<P>;
  actors: { [K in keyof A]: WidenRec<ActorInitRow<A[K]["initial"]>>[] };
} & (keyof R extends never
  ? { records?: Record<string, never> }
  : { records: { [K in keyof R]: WidenRec<R[K]>[] } });

type StepOpts<T> = T extends TransitionDef<any, any, any, any, any, any, infer M, infer ActorKey>
  ? (M extends ArgsSchema<any> ? { args: ResolvedArgs<M> } : { args?: undefined }) &
      (ActorKey extends string ? { actorIndex: number } : { actorIndex?: undefined })
  : never;
type NeedsOpts<T> = T extends TransitionDef<any, any, any, any, any, any, infer M, infer ActorKey>
  ? M extends ArgsSchema<any> ? true : ActorKey extends string ? true : false
  : false;
type OptArgs<T> = NeedsOpts<T> extends true ? [StepOpts<T>] : [StepOpts<T>?];

export type TryStepFailureReason =
  | "unknown_transition"
  | "invalid_status"
  | "invalid_args"
  | "invalid_actor_index"
  | "guard_rejected"
  | "invalid_record_target"
  | "invariant_violated";

export type TryStepResult<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  InvKey extends string,
> =
  | {
      readonly ok: true;
      readonly next: FlowInstanceState<State, P, A, R>;
      readonly derived: ResolvedDerived<D>;
    }
  | {
      readonly ok: false;
      readonly reason: TryStepFailureReason;
      readonly message: string;
      readonly violated?: readonly InvKey[];
    };

export type HydrateInput<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema = Record<never, never>,
> = {
  s: State;
  actors?: { [K in keyof A]?: readonly WidenRec<ActorInitRow<A[K]["initial"]>>[] };
  records?: { [K in keyof R]?: readonly WidenRec<R[K]>[] };
} & (keyof P extends never ? { p?: ResolvedParams<P> } : { p: ResolvedParams<P> });

export interface HydrateOptions {
  /** Verify all flow invariants against the hydrated state (default: true). */
  verifyInvariants?: boolean;
}

export type BoundExecFailureReason = TryStepFailureReason | "not_found" | "hydrated_invariant_violated";

export type BoundExecResult<
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  InvKey extends string,
  Saved = void,
> =
  | {
      readonly ok: true;
      readonly next: FlowInstanceState<State, P, A, R>;
      readonly derived: ResolvedDerived<D>;
      readonly saved: Saved;
    }
  | {
      readonly ok: false;
      readonly reason: BoundExecFailureReason;
      readonly message: string;
      readonly violated?: readonly InvKey[];
    };

export interface FlowStoreAdapter<
  Id,
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  Saved = void,
  Tx = undefined,
> {
  /** Load persisted state for `id`. Return `null`/`undefined` when the record does not exist. */
  load: (id: Id, tx: Tx) => Promise<HydrateInput<State, P, A, R> | null | undefined> | HydrateInput<State, P, A, R> | null | undefined;
  /** Persist the verified next state returned by the Z3-proven transition. */
  save: (id: Id, next: FlowInstanceState<State, P, A, R>, tx: Tx) => Promise<Saved> | Saved;
  /** Optional atomic transaction wrapper (e.g. `(fn) => db.transaction(fn)`). */
  transaction?: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
  /** Verify invariants on loaded state before stepping (default: true). */
  verifyOnLoad?: boolean;
}

export interface BoundFlowStore<
  Id,
  State,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  InvKey extends string,
  Transitions extends Record<string, TransitionDef<State, any, P, A, R, D, any, any>>,
  Saved = void,
> {
  exec<K extends keyof Transitions>(
    id: Id,
    action: K,
    ...opts: OptArgs<Transitions[K]>
  ): Promise<BoundExecResult<State, P, A, R, D, InvKey, Saved>>;
  execOrThrow<K extends keyof Transitions>(
    id: Id,
    action: K,
    ...opts: OptArgs<Transitions[K]>
  ): Promise<{ readonly next: FlowInstanceState<State, P, A, R>; readonly derived: ResolvedDerived<D>; readonly saved: Saved }>;
}

export interface CompiledFlow<
  S extends string,
  State extends FlowStateBase<S>,
  P extends ParamsSchema,
  A extends ActorsSchema,
  R extends RecordsSchema,
  D extends DerivedValues,
  InvKey extends string,
  Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>>,
> {
  readonly name: string;
  readonly source?: string;
  readonly protects?: readonly FlowProtectionSpec[];
  readonly states: readonly S[];
  readonly params?: P;
  readonly actors?: A;
  readonly records?: RecordDefs<R, P>;
  readonly transitions: Transitions;
  init(...args: keyof P extends never ? [] : [params: ResolvedParams<P>]): FlowInstanceState<State, P, A, R>;
  initUnchecked(...args: keyof P extends never ? [] : [params: ResolvedParams<P>]): FlowInstanceState<State, P, A, R>;
  /** Reconstruct a typed flow instance from persisted/DB state so proven transitions can run directly in production handlers. */
  hydrate(input: HydrateInput<State, P, A, R>, opts?: HydrateOptions): FlowInstanceState<State, P, A, R>;
  /** Bind this verified flow once to a persistence store (`load` / `save` / optional `transaction`) so handlers execute proven transitions in one line. */
  bindStore<Id, Saved = void, Tx = undefined>(
    adapter: FlowStoreAdapter<Id, State, P, A, R, Saved, Tx>,
  ): BoundFlowStore<Id, State, P, A, R, D, InvKey, Transitions, Saved>;
  derive(inst: FlowInstanceState<State, P, A, R>): ResolvedDerived<D>;
  can<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): boolean;
  /** Return transition names currently allowed from `inst` (checks `from` and, for argless transitions, `guard`). */
  allowedTransitions(inst: FlowInstanceState<State, P, A, R>, opts?: { actorIndex?: number }): (keyof Transitions)[];
  step<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A, R>;
  /** Non-throwing production transition executor returning a discriminated result union. */
  tryStep<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A, R>,
    action: K,
    ...opts: OptArgs<Transitions[K]>
  ): TryStepResult<State, P, A, R, D, InvKey>;
  stepUnchecked<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A, R>;
  checkInvariants(inst: FlowInstanceState<State, P, A, R>): { ok: true } | { ok: false; violated: InvKey[] };
}

export function defineFlow<
  const S extends string,
  State extends FlowStateBase<S>,
  const P extends ParamsSchema = Record<never, never>,
  A extends ActorsSchema = Record<never, never>,
  R extends RecordsSchema = Record<never, never>,
  D extends DerivedValues = Record<never, never>,
  InvKey extends string = string,
  Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>> = Record<string, TransitionDef<State, S, P, A, R, D, any, any>>,
>(config: FlowConfig<S, State, P, A, R, D, InvKey, Transitions>): CompiledFlow<S, State, P, A, R, D, InvKey, Transitions> {
  const transitions = typeof config.transitions === "function" ? config.transitions({ on: (def) => def }) : config.transitions;

  function derive(inst: FlowInstanceState<State, P, A, R>): ResolvedDerived<D> {
    const out: Record<string, PrimitiveValue> = {};
    if (config.derived) {
      const ctx: DerivedCtx<State, P, A, R> = { s: inst.s, p: inst.p, actors: inst.actors, records: (inst.records ?? {}) as ResolvedRecords<NoInfer<R>> };
      for (const [k, fn] of Object.entries(config.derived)) out[k] = (fn as (c: DerivedCtx<State, P, A, R>) => PrimitiveValue)(ctx);
    }
    return out as ResolvedDerived<D>;
  }

  function checkInvariants(inst: FlowInstanceState<State, P, A, R>) {
    const d = derive(inst);
    const violated = (Object.entries(config.invariants) as [InvKey, (c: InvariantCtx<State, P, A, R, D>) => boolean][])
      .filter(([, fn]) => !fn({ s: inst.s, p: inst.p, d, actors: inst.actors, records: (inst.records ?? {}) as ResolvedRecords<NoInfer<R>> }))
      .map(([name]) => name);
    return violated.length === 0 ? { ok: true as const } : { ok: false as const, violated };
  }

  function validateParams(p: ResolvedParams<P>) {
    for (const [k, spec] of Object.entries(config.params ?? {})) {
      const val = (p as Record<string, PrimitiveValue>)[k];
      if (spec.enum) {
        if (typeof val !== "string" || !spec.enum.includes(val)) {
          throw new Error(`[${config.name}] Invalid enum param "${k}"=${JSON.stringify(val)}`);
        }
      } else if (spec.type === "bool") {
        if (typeof val !== "boolean") throw new Error(`[${config.name}] Param "${k}" must be boolean`);
      } else if (typeof val !== "number" || !Number.isInteger(val) || (spec.min !== undefined && val < spec.min) || (spec.max !== undefined && val > spec.max)) {
        throw new Error(`[${config.name}] Invalid param "${k}"=${val}`);
      }
    }
    if (config.paramConstraints && !config.paramConstraints(p)) {
      throw new Error(`[${config.name}] Params violate paramConstraints`);
    }
  }

  function createInitial(p: ResolvedParams<P>): FlowInstanceState<State, P, A, R> {
    validateParams(p);
    const rawS = typeof config.initial === "function" ? { ...(config.initial as (p: ResolvedParams<P>) => State)(p) } : { ...config.initial };
    const s = (rawS.status === undefined && config.states.length === 1
      ? { status: config.states[0], ...rawS }
      : rawS) as State;
    const actors = Object.fromEntries(
      Object.entries(config.actors ?? {}).map(([k, def]) => [
        k,
        Array.from({ length: def.count }, (_, idx) =>
          typeof def.initial === "function" ? { ...def.initial(idx, p) } : { ...def.initial },
        ),
      ]),
    );
    const records = Object.fromEntries(
      Object.entries(config.records ?? {}).map(([k, def]) => [
        k,
        Array.from({ length: def.count }, (_, idx) =>
          typeof def.initial === "function" ? { ...def.initial(idx, p) } : { ...def.initial },
        ),
      ]),
    );
    return { s, p, actors, records } as unknown as FlowInstanceState<State, P, A, R>;
  }

  function hydrate(input: HydrateInput<State, P, A, R>, opts?: HydrateOptions): FlowInstanceState<State, P, A, R> {
    const p = ((input as any).p ?? {}) as ResolvedParams<P>;
    validateParams(p);
    const base = createInitial(p);
    const rawS = { ...(input.s as Record<string, PrimitiveValue | undefined>) };
    const resolvedStatus = (rawS.status ?? (config.states.length === 1 ? config.states[0] : undefined)) as S | undefined;
    if (resolvedStatus === undefined || !config.states.includes(resolvedStatus)) {
      throw new Error(`[${config.name}] Invalid hydrated status ${JSON.stringify(rawS.status)} (expected one of: ${config.states.join(", ")})`);
    }
    const s = { ...rawS, status: resolvedStatus } as State;

    const actors: Record<string, any[]> = { ...(base.actors as Record<string, any[]>) };
    if (input.actors) {
      for (const [k, def] of Object.entries(config.actors ?? {})) {
        const provided = (input.actors as Record<string, readonly any[] | undefined>)[k];
        if (provided !== undefined) {
          if (provided.length !== def.count) {
            throw new Error(`[${config.name}] Hydrated actor group "${k}" has length ${provided.length}, expected ${def.count}`);
          }
          actors[k] = provided.map((row) => ({ ...row }));
        }
      }
    }

    const records: Record<string, any[]> = { ...((base.records ?? {}) as Record<string, any[]>) };
    if (input.records) {
      for (const [k, def] of Object.entries(config.records ?? {})) {
        const provided = (input.records as Record<string, readonly any[] | undefined>)[k];
        if (provided !== undefined) {
          if (provided.length !== def.count) {
            throw new Error(`[${config.name}] Hydrated record table "${k}" has length ${provided.length}, expected ${def.count}`);
          }
          records[k] = provided.map((row) => ({ ...row }));
        }
      }
    }

    const inst = { s, p, actors, records } as unknown as FlowInstanceState<State, P, A, R>;
    if (opts?.verifyInvariants !== false) {
      const inv = checkInvariants(inst);
      if (!inv.ok) throw new Error(`[${config.name}] Hydrated state violates: ${inv.violated.join(", ")}`);
    }
    return inst;
  }

  function validateArgs(
    inst: FlowInstanceState<State, P, A, R>,
    t: TransitionDef<State, S, P, A, R, D, any, any>,
    args: Record<string, PrimitiveValue> | undefined,
  ): string | null {
    if (!t.args) return null;
    const recs = (inst.records ?? {}) as Record<string, any[]>;
    for (const [aName, spec] of Object.entries(t.args)) {
      const val = args?.[aName];
      if (Array.isArray(spec)) {
        if (typeof val !== "string" || !spec.includes(val)) return `Invalid enum arg "${aName}"=${JSON.stringify(val)}`;
      } else if (spec === "bool") {
        if (typeof val !== "boolean") return `Arg "${aName}" must be boolean`;
      } else if (spec === "int") {
        if (typeof val !== "number" || !Number.isInteger(val)) return `Arg "${aName}" must be integer`;
      } else if (typeof spec === "object" && spec !== null) {
        const sSpec = spec as IndexArgSpec<R> | BoundedIntArgSpec | BoolArgSpec | EnumArgSpec;
        if (sSpec.type === "bool") {
          if (typeof val !== "boolean") return `Arg "${aName}" must be boolean`;
        } else if (sSpec.type === "enum") {
          if (typeof val !== "string" || !sSpec.enum.includes(val)) return `Invalid enum arg "${aName}"=${JSON.stringify(val)}`;
        } else if (sSpec.type === "index") {
          const table = recs[sSpec.record];
          if (typeof val !== "number" || !Number.isInteger(val) || !table || val < 0 || val >= table.length) {
            return `Arg "${aName}"=${val} out of bounds for record "${sSpec.record}"`;
          }
        } else if (sSpec.type === "int") {
          if (
            typeof val !== "number" ||
            !Number.isInteger(val) ||
            (sSpec.min !== undefined && val < sSpec.min) ||
            (sSpec.max !== undefined && val > sSpec.max)
          ) {
            return `Arg "${aName}"=${val} out of bounds`;
          }
        }
      }
    }
    return null;
  }

  function buildCtx(inst: FlowInstanceState<State, P, A, R>, t: TransitionDef<State, S, P, A, R, D, any, any>, opts?: { args?: any; actorIndex?: number }) {
    const list = t.actor ? inst.actors[t.actor as keyof A] : undefined;
    const idx = opts?.actorIndex ?? 0;
    if (list && (idx < 0 || idx >= list.length)) throw new Error(`[${config.name}] Invalid actorIndex ${idx}`);
    return {
      s: inst.s as WidenRec<State>,
      args: opts?.args ?? {},
      p: inst.p,
      d: derive(inst),
      actors: inst.actors,
      records: (inst.records ?? {}) as ResolvedRecords<NoInfer<R>>,
      actor: (list ? list[idx] : undefined) as any,
      actorIndex: (list ? idx : undefined) as any,
      others: (list ? list.filter((_, i) => i !== idx) : []) as any,
    };
  }

  function resolveRecordTargets(
    inst: FlowInstanceState<State, P, A, R>,
    t: TransitionDef<State, S, P, A, R, D, any, any>,
    ctx: any,
  ): Array<{ key: string; mode: "at" | "where" | "all"; idx?: number; spec: any }> | string {
    if (!t.applyRecords) return [];
    const recs = (inst.records ?? {}) as Record<string, any[]>;
    const out: Array<{ key: string; mode: "at" | "where" | "all"; idx?: number; spec: any }> = [];
    for (const [k, spec] of Object.entries(t.applyRecords)) {
      if (!spec) continue;
      const list = recs[k];
      if (!list) return `Unknown record table "${k}"`;
      if (spec.all) {
        out.push({ key: k, mode: "all", spec });
      } else if (spec.where) {
        out.push({ key: k, mode: "where", spec });
      } else if (spec.at) {
        const idx = spec.at(ctx);
        if (typeof idx !== "number" || !Number.isInteger(idx) || idx < 0 || idx >= list.length) {
          return `Record update index ${idx} out of bounds for "${k}"`;
        }
        out.push({ key: k, mode: "at", idx, spec });
      } else {
        return `Record update for "${k}" must specify at, where, or all: true`;
      }
    }
    return out;
  }

  const fromMatches = (from: S | readonly S[], status: S | undefined): boolean => {
    const resolved = status ?? (config.states.length === 1 ? config.states[0] : undefined);
    if (resolved === undefined) return false;
    return typeof from === "string" ? from === resolved : from.includes(resolved);
  };

  function tryApplyRaw<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A, R>,
    action: K,
    opts?: { args?: any; actorIndex?: number },
  ):
    | { ok: true; next: FlowInstanceState<State, P, A, R> }
    | { ok: false; reason: Exclude<TryStepFailureReason, "invariant_violated">; message: string } {
    const t = transitions[action];
    if (!t) {
      return { ok: false, reason: "unknown_transition", message: `[${config.name}] Unknown transition "${String(action)}"` };
    }
    if (!fromMatches(t.from, inst.s.status)) {
      return { ok: false, reason: "invalid_status", message: `[${config.name}] Transition "${String(action)}" not allowed from "${inst.s.status}"` };
    }
    if (t.actor) {
      const list = inst.actors[t.actor as keyof A];
      const idx = opts?.actorIndex ?? 0;
      if (!list || idx < 0 || idx >= list.length) {
        return { ok: false, reason: "invalid_actor_index", message: `[${config.name}] Invalid actorIndex ${idx}` };
      }
    }
    const argErr = validateArgs(inst, t, opts?.args);
    if (argErr) {
      return { ok: false, reason: "invalid_args", message: `[${config.name}] ${argErr}` };
    }
    const ctx = buildCtx(inst, t, opts);
    if (t.guard && !t.guard(ctx)) {
      return { ok: false, reason: "guard_rejected", message: `[${config.name}] Guard rejected "${String(action)}"` };
    }
    const recordTargets = resolveRecordTargets(inst, t, ctx);
    if (typeof recordTargets === "string") {
      return { ok: false, reason: "invalid_record_target", message: `[${config.name}] ${recordTargets}` };
    }

    const applied = t.apply ? t.apply(ctx) : inst.s;
    const nextActors = { ...inst.actors };
    if (t.actor && t.applyActor) {
      const key = t.actor as keyof A;
      const idx = opts?.actorIndex ?? 0;
      const updated = (t.applyActor as any)(ctx);
      nextActors[key] = inst.actors[key].map((item, i) => (i === idx ? { ...updated } : item));
    }
    const recs = (inst.records ?? {}) as Record<string, any[]>;
    const nextRecords: Record<string, any[]> = { ...recs };
    for (const target of recordTargets) {
      const { key, mode, idx, spec } = target;
      if (mode === "all") {
        nextRecords[key] = recs[key].map((item, rowIdx) => ({ ...spec.update({ ...ctx, record: item, index: rowIdx }) }));
      } else if (mode === "where") {
        nextRecords[key] = recs[key].map((item, rowIdx) =>
          spec.where({ ...ctx, record: item, index: rowIdx })
            ? { ...spec.update({ ...ctx, record: item, index: rowIdx }) }
            : item,
        );
      } else {
        const updated = spec.update({ ...ctx, record: recs[key][idx!], index: idx! });
        nextRecords[key] = recs[key].map((item, i) => (i === idx ? { ...updated } : item));
      }
    }
    const next = { s: { ...applied, status: t.to ?? applied.status }, p: inst.p, actors: nextActors, records: nextRecords } as unknown as FlowInstanceState<State, P, A, R>;
    return { ok: true, next };
  }

  function applyRaw<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, opts?: { args?: any; actorIndex?: number }) {
    const res = tryApplyRaw(inst, action, opts);
    if (!res.ok) throw new Error(res.message);
    return res.next;
  }

  const normalizedProtects = config.protects
    ? Array.isArray(config.protects)
      ? config.protects
      : [config.protects]
    : undefined;

  function tryStep<K extends keyof Transitions>(
    inst: FlowInstanceState<State, P, A, R>,
    action: K,
    ...opts: OptArgs<Transitions[K]>
  ): TryStepResult<State, P, A, R, D, InvKey> {
    const res = tryApplyRaw(inst, action, opts[0] as any);
    if (!res.ok) return res;
    const inv = checkInvariants(res.next);
    if (!inv.ok) {
      return {
        ok: false,
        reason: "invariant_violated",
        message: `[${config.name}] Invariant violation after "${String(action)}": ${inv.violated.join(", ")}`,
        violated: inv.violated,
      };
    }
    return { ok: true, next: res.next, derived: derive(res.next) };
  }

  function bindStore<Id, Saved = void, Tx = undefined>(
    adapter: FlowStoreAdapter<Id, State, P, A, R, Saved, Tx>,
  ): BoundFlowStore<Id, State, P, A, R, D, InvKey, Transitions, Saved> {
    const runInTx = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
      adapter.transaction ? adapter.transaction(fn) : fn(undefined as Tx);

    async function exec<K extends keyof Transitions>(
      id: Id,
      action: K,
      ...opts: OptArgs<Transitions[K]>
    ): Promise<BoundExecResult<State, P, A, R, D, InvKey, Saved>> {
      return runInTx(async (tx) => {
        const loaded = await adapter.load(id, tx);
        if (!loaded) {
          return {
            ok: false,
            reason: "not_found",
            message: `[${config.name}] Record "${String(id)}" not found`,
          };
        }
        let inst: FlowInstanceState<State, P, A, R>;
        try {
          inst = hydrate(loaded, { verifyInvariants: adapter.verifyOnLoad ?? true });
        } catch (err) {
          return {
            ok: false,
            reason: "hydrated_invariant_violated",
            message: err instanceof Error ? err.message : String(err),
          };
        }
        const stepRes = tryStep(inst, action, ...opts);
        if (!stepRes.ok) return stepRes;
        const saved = await adapter.save(id, stepRes.next, tx);
        return { ok: true, next: stepRes.next, derived: stepRes.derived, saved };
      });
    }

    async function execOrThrow<K extends keyof Transitions>(
      id: Id,
      action: K,
      ...opts: OptArgs<Transitions[K]>
    ) {
      const res = await exec(id, action, ...opts);
      if (!res.ok) throw new Error(res.message);
      return { next: res.next, derived: res.derived, saved: res.saved };
    }

    return { exec, execOrThrow };
  }

  return {
    name: config.name,
    ...(config.source ? { source: config.source } : {}),
    ...(normalizedProtects ? { protects: normalizedProtects } : {}),
    states: config.states,
    ...(config.params ? { params: config.params } : {}),
    ...(config.actors ? { actors: config.actors } : {}),
    ...(config.records ? { records: config.records } : {}),
    transitions,
    initUnchecked: (...a) => createInitial((a[0] ?? {}) as ResolvedParams<P>),
    init(...a) {
      const inst = createInitial((a[0] ?? {}) as ResolvedParams<P>);
      const inv = checkInvariants(inst);
      if (!inv.ok) throw new Error(`[${config.name}] Initial state violates: ${inv.violated.join(", ")}`);
      return inst;
    },
    hydrate,
    bindStore,
    derive,
    can(inst, action, ...opts) {
      const t = transitions[action];
      if (!t || !fromMatches(t.from, inst.s.status)) return false;
      if (t.actor) {
        const list = inst.actors[t.actor as keyof A];
        const idx = (opts[0] as any)?.actorIndex ?? 0;
        if (!list || idx < 0 || idx >= list.length) return false;
      }
      if (validateArgs(inst, t, (opts[0] as any)?.args)) return false;
      const ctx = buildCtx(inst, t, opts[0] as any);
      if (t.guard && !t.guard(ctx)) return false;
      if (typeof resolveRecordTargets(inst, t, ctx) === "string") return false;
      return true;
    },
    allowedTransitions(inst, opts) {
      const allowed: (keyof Transitions)[] = [];
      for (const [k, t] of Object.entries(transitions) as [keyof Transitions, TransitionDef<State, S, P, A, R, D, any, any>][]) {
        if (!fromMatches(t.from, inst.s.status)) continue;
        // Parameterized transitions can't be guard-evaluated without args, so treat as status-eligible.
        if (t.args && Object.keys(t.args).length > 0) {
          allowed.push(k);
          continue;
        }
        if (t.actor) {
          const list = inst.actors[t.actor as keyof A];
          if (!list || list.length === 0) continue;
          const indices = opts?.actorIndex !== undefined ? [opts.actorIndex] : list.map((_, idx) => idx);
          const ok = indices.some((idx) => {
            if (idx < 0 || idx >= list.length) return false;
            const ctx = buildCtx(inst, t, { actorIndex: idx });
            if (t.guard && !t.guard(ctx)) return false;
            return typeof resolveRecordTargets(inst, t, ctx) !== "string";
          });
          if (ok) allowed.push(k);
        } else {
          const ctx = buildCtx(inst, t);
          if (t.guard && !t.guard(ctx)) continue;
          if (typeof resolveRecordTargets(inst, t, ctx) === "string") continue;
          allowed.push(k);
        }
      }
      return allowed;
    },
    stepUnchecked: (inst, action, ...opts) => applyRaw(inst, action, opts[0] as any),
    step(inst, action, ...opts) {
      const next = applyRaw(inst, action, opts[0] as any);
      const inv = checkInvariants(next);
      if (!inv.ok) throw new Error(`[${config.name}] Invariant violation after "${String(action)}": ${inv.violated.join(", ")}`);
      return next;
    },
    tryStep,
    checkInvariants,
  };
}
