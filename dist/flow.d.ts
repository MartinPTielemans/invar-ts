export type PrimitiveValue = string | number | boolean;
export type FlowStateBase<S extends string> = {
    status?: S;
    [key: string]: PrimitiveValue | undefined;
};
export interface ParamSpec {
    type?: "int" | "bool" | "enum";
    min?: number;
    max?: number;
    enum?: readonly string[];
}
export type ParamsSchema = Record<string, ParamSpec>;
export type ResolvedParams<P extends ParamsSchema> = {
    readonly [K in keyof P]: P[K]["enum"] extends readonly (infer E extends string)[] ? E : P[K]["type"] extends "bool" ? boolean : number;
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
export type ArgFieldType<R extends RecordsSchema = RecordsSchema> = "int" | "bool" | readonly string[] | IndexArgSpec<R> | BoundedIntArgSpec | BoolArgSpec | EnumArgSpec;
export type ArgsSchema<R extends RecordsSchema = RecordsSchema> = Record<string, ArgFieldType<R>>;
export type ResolvedArgs<M extends ArgsSchema<any> | undefined> = M extends ArgsSchema<any> ? {
    readonly [K in keyof M]: M[K] extends "bool" | BoolArgSpec ? boolean : M[K] extends readonly (infer E extends string)[] ? E : M[K] extends {
        readonly enum: readonly (infer E extends string)[];
    } ? E : number;
} : Record<string, never>;
export interface ActorDef<A extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>, P extends ParamsSchema = ParamsSchema> {
    count: number;
    initial: A | ((index: number, p: ResolvedParams<NoInfer<P>>) => A);
}
export type ActorsSchema = Record<string, ActorDef<any, any>>;
type ActorInitRow<T> = T extends (...args: any[]) => infer R ? R : T;
export interface RecordDef<Rec extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>, P extends ParamsSchema = ParamsSchema> {
    count: number;
    initial: Rec | ((index: number, p: ResolvedParams<NoInfer<P>>) => Rec);
}
export type RecordsSchema = Record<string, Record<string, PrimitiveValue>>;
export type RecordDefs<R extends RecordsSchema, P extends ParamsSchema = ParamsSchema> = {
    [K in keyof R]: RecordDef<R[K], P>;
};
type Widen<V> = V extends number ? number : V extends boolean ? boolean : V extends string ? string extends V ? string : V : V;
type WidenRec<R> = {
    -readonly [K in keyof R]: Widen<R[K]>;
};
export type ResolvedActors<A extends ActorsSchema> = {
    readonly [K in keyof A]: readonly WidenRec<ActorInitRow<A[K]["initial"]>>[];
};
export type ResolvedRecords<R extends RecordsSchema> = {
    readonly [K in keyof R]: readonly WidenRec<R[K]>[];
};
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
export type ResolvedDerived<D extends DerivedValues> = {
    readonly [K in keyof D]: D[K];
};
export interface InvariantCtx<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues> {
    s: NoInfer<State>;
    p: ResolvedParams<NoInfer<P>>;
    d: ResolvedDerived<NoInfer<D>>;
    actors: ResolvedActors<NoInfer<A>>;
    records: ResolvedRecords<NoInfer<R>>;
}
export interface TransitionCtx<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, M extends ArgsSchema<R> | undefined, ActorKey extends keyof A | undefined> {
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
export type RecordUpdateSpec<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, M extends ArgsSchema<R> | undefined, ActorKey extends keyof A | undefined, Rec extends Record<string, PrimitiveValue>> = ({
    at: (ctx: TransitionCtx<State, P, A, R, D, M, ActorKey>) => number;
    where?: undefined;
    all?: undefined;
} | {
    where: (ctx: TransitionCtx<State, P, A, R, D, M, ActorKey> & {
        record: WidenRec<Rec>;
        index: number;
    }) => boolean;
    at?: undefined;
    all?: undefined;
} | {
    all: true;
    at?: undefined;
    where?: undefined;
}) & {
    update: (ctx: TransitionCtx<State, P, A, R, D, M, ActorKey> & {
        record: WidenRec<Rec>;
        index: number;
    }) => WidenRec<Rec>;
};
export interface TransitionDef<State, S extends string, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, M extends ArgsSchema<R> | undefined = undefined, ActorKey extends keyof A | undefined = undefined> {
    from: S | readonly S[];
    to?: S;
    /** Optional source code anchor (e.g. "src/oms/cancelOrder.ts#L170-L215" or "src/oms/cancelOrder.ts#cancelOrder"). */
    source?: string;
    actor?: ActorKey;
    args?: M;
    guard?: (ctx: TransitionCtx<WidenRec<State>, P, A, R, D, M, ActorKey>) => boolean;
    apply?: (ctx: TransitionCtx<WidenRec<State>, P, A, R, D, M, ActorKey>) => WidenRec<NoInfer<State>>;
    applyActor?: ActorKey extends keyof A ? (ctx: TransitionCtx<WidenRec<State>, P, A, R, D, M, ActorKey>) => WidenRec<A[ActorKey]["initial"]> : never;
    applyRecords?: {
        [K in keyof R]?: RecordUpdateSpec<WidenRec<State>, P, A, R, D, M, ActorKey, R[K]>;
    };
}
export interface TransitionBuilder<State, S extends string, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues> {
    on<const M extends ArgsSchema<R> | undefined = undefined, const ActorKey extends keyof A | undefined = undefined>(def: TransitionDef<State, S, P, A, R, D, M, ActorKey>): TransitionDef<State, S, P, A, R, D, M, ActorKey>;
}
export interface FlowProtectionSpec {
    readonly table: string;
    readonly columns?: readonly string[];
    readonly allowedFiles?: readonly string[];
}
export interface FlowConfig<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>>> {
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
export type FlowInstanceState<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema = Record<never, never>> = {
    s: State;
    p: ResolvedParams<P>;
    actors: {
        [K in keyof A]: WidenRec<ActorInitRow<A[K]["initial"]>>[];
    };
} & (keyof R extends never ? {
    records?: Record<string, never>;
} : {
    records: {
        [K in keyof R]: WidenRec<R[K]>[];
    };
});
type StepOpts<T> = T extends TransitionDef<any, any, any, any, any, any, infer M, infer ActorKey> ? (M extends ArgsSchema<any> ? {
    args: ResolvedArgs<M>;
} : {
    args?: undefined;
}) & (ActorKey extends string ? {
    actorIndex: number;
} : {
    actorIndex?: undefined;
}) : never;
type NeedsOpts<T> = T extends TransitionDef<any, any, any, any, any, any, infer M, infer ActorKey> ? M extends ArgsSchema<any> ? true : ActorKey extends string ? true : false : false;
type OptArgs<T> = NeedsOpts<T> extends true ? [StepOpts<T>] : [StepOpts<T>?];
export type TryStepFailureReason = "unknown_transition" | "invalid_status" | "invalid_args" | "invalid_actor_index" | "guard_rejected" | "invalid_record_target" | "invariant_violated";
export type TryStepResult<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string> = {
    readonly ok: true;
    readonly next: FlowInstanceState<State, P, A, R>;
    readonly derived: ResolvedDerived<D>;
} | {
    readonly ok: false;
    readonly reason: TryStepFailureReason;
    readonly message: string;
    readonly violated?: readonly InvKey[];
};
export type HydrateInput<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema = Record<never, never>> = {
    s: State;
    actors?: {
        [K in keyof A]?: readonly WidenRec<ActorInitRow<A[K]["initial"]>>[];
    };
    records?: {
        [K in keyof R]?: readonly WidenRec<R[K]>[];
    };
} & (keyof P extends never ? {
    p?: ResolvedParams<P>;
} : {
    p: ResolvedParams<P>;
});
export interface HydrateOptions {
    /** Verify all flow invariants against the hydrated state (default: true). */
    verifyInvariants?: boolean;
}
export type BoundExecFailureReason = TryStepFailureReason | "not_found" | "hydrated_invariant_violated";
export type BoundExecResult<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string, Saved = void> = {
    readonly ok: true;
    readonly next: FlowInstanceState<State, P, A, R>;
    readonly derived: ResolvedDerived<D>;
    readonly saved: Saved;
} | {
    readonly ok: false;
    readonly reason: BoundExecFailureReason;
    readonly message: string;
    readonly violated?: readonly InvKey[];
};
export interface FlowStoreAdapter<Id, State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, Saved = void, Tx = undefined> {
    /** Load persisted state for `id`. Return `null`/`undefined` when the record does not exist. */
    load: (id: Id, tx: Tx) => Promise<HydrateInput<State, P, A, R> | null | undefined> | HydrateInput<State, P, A, R> | null | undefined;
    /** Persist the verified next state returned by the Z3-proven transition. */
    save: (id: Id, next: FlowInstanceState<State, P, A, R>, tx: Tx) => Promise<Saved> | Saved;
    /** Optional atomic transaction wrapper (e.g. `(fn) => db.transaction(fn)`). */
    transaction?: <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>;
    /** Verify invariants on loaded state before stepping (default: true). */
    verifyOnLoad?: boolean;
}
export interface BoundFlowStore<Id, State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, any, P, A, R, D, any, any>>, Saved = void> {
    exec<K extends keyof Transitions>(id: Id, action: K, ...opts: OptArgs<Transitions[K]>): Promise<BoundExecResult<State, P, A, R, D, InvKey, Saved>>;
    execOrThrow<K extends keyof Transitions>(id: Id, action: K, ...opts: OptArgs<Transitions[K]>): Promise<{
        readonly next: FlowInstanceState<State, P, A, R>;
        readonly derived: ResolvedDerived<D>;
        readonly saved: Saved;
    }>;
}
export interface CompiledFlow<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>>> {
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
    bindStore<Id, Saved = void, Tx = undefined>(adapter: FlowStoreAdapter<Id, State, P, A, R, Saved, Tx>): BoundFlowStore<Id, State, P, A, R, D, InvKey, Transitions, Saved>;
    derive(inst: FlowInstanceState<State, P, A, R>): ResolvedDerived<D>;
    can<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): boolean;
    /** Return transition names currently allowed from `inst` (checks `from` and, for argless transitions, `guard`). */
    allowedTransitions(inst: FlowInstanceState<State, P, A, R>, opts?: {
        actorIndex?: number;
    }): (keyof Transitions)[];
    step<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A, R>;
    /** Non-throwing production transition executor returning a discriminated result union. */
    tryStep<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): TryStepResult<State, P, A, R, D, InvKey>;
    stepUnchecked<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A, R>;
    checkInvariants(inst: FlowInstanceState<State, P, A, R>): {
        ok: true;
    } | {
        ok: false;
        violated: InvKey[];
    };
}
export declare function defineFlow<const S extends string, State extends FlowStateBase<S>, const P extends ParamsSchema = Record<never, never>, A extends ActorsSchema = Record<never, never>, R extends RecordsSchema = Record<never, never>, D extends DerivedValues = Record<never, never>, InvKey extends string = string, Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>> = Record<string, TransitionDef<State, S, P, A, R, D, any, any>>>(config: FlowConfig<S, State, P, A, R, D, InvKey, Transitions>): CompiledFlow<S, State, P, A, R, D, InvKey, Transitions>;
export {};
//# sourceMappingURL=flow.d.ts.map