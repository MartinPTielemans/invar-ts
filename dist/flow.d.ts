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
export type ResolvedArgs<M extends ArgsSchema | undefined> = M extends ArgsSchema ? {
    readonly [K in keyof M]: M[K] extends "bool" ? boolean : number;
} : Record<string, never>;
export interface ActorDef<A extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>> {
    count: number;
    initial: A;
}
export type ActorsSchema = Record<string, ActorDef<any>>;
type Widen<V> = V extends number ? number : V extends boolean ? boolean : V extends string ? string : V;
type WidenRec<R> = {
    -readonly [K in keyof R]: Widen<R[K]>;
};
export type ResolvedActors<A extends ActorsSchema> = {
    readonly [K in keyof A]: readonly WidenRec<A[K]["initial"]>[];
};
export type DerivedValues = Record<string, number | boolean>;
export interface DerivedCtx<State, P extends ParamsSchema, A extends ActorsSchema> {
    s: NoInfer<State>;
    p: ResolvedParams<NoInfer<P>>;
    actors: ResolvedActors<NoInfer<A>>;
}
export type DerivedSchema<State, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues> = {
    [K in keyof D]: (ctx: DerivedCtx<State, P, A>) => D[K];
};
export type ResolvedDerived<D extends DerivedValues> = {
    readonly [K in keyof D]: D[K];
};
export interface InvariantCtx<State, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues> {
    s: NoInfer<State>;
    p: ResolvedParams<NoInfer<P>>;
    d: ResolvedDerived<NoInfer<D>>;
    actors: ResolvedActors<NoInfer<A>>;
}
export interface TransitionCtx<State, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues, M extends ArgsSchema | undefined, ActorKey extends keyof A | undefined> {
    s: NoInfer<State>;
    args: ResolvedArgs<M>;
    p: ResolvedParams<NoInfer<P>>;
    d: ResolvedDerived<NoInfer<D>>;
    actors: ResolvedActors<NoInfer<A>>;
    actor: ActorKey extends keyof A ? WidenRec<A[ActorKey]["initial"]> : undefined;
    others: ActorKey extends keyof A ? readonly WidenRec<A[ActorKey]["initial"]>[] : readonly never[];
}
export interface TransitionDef<State, S extends string, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues, M extends ArgsSchema | undefined = undefined, ActorKey extends keyof A | undefined = undefined> {
    from: readonly S[];
    to?: S;
    actor?: ActorKey;
    args?: M;
    guard?: (ctx: TransitionCtx<State, P, A, D, M, ActorKey>) => boolean;
    apply: (ctx: TransitionCtx<State, P, A, D, M, ActorKey>) => NoInfer<State>;
    applyActor?: ActorKey extends keyof A ? (ctx: TransitionCtx<State, P, A, D, M, ActorKey>) => WidenRec<A[ActorKey]["initial"]> : never;
}
export interface TransitionBuilder<State, S extends string, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues> {
    on<const M extends ArgsSchema | undefined = undefined, const ActorKey extends keyof A | undefined = undefined>(def: TransitionDef<State, S, P, A, D, M, ActorKey>): TransitionDef<State, S, P, A, D, M, ActorKey>;
}
export interface FlowConfig<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, S, P, A, D, any, any>>> {
    name: string;
    states: readonly S[];
    params?: P;
    actors?: A;
    initial: State | ((p: ResolvedParams<P>) => State);
    derived?: DerivedSchema<State, P, A, D>;
    invariants: Record<InvKey, (ctx: InvariantCtx<State, P, A, D>) => boolean>;
    transitions: Transitions | ((t: TransitionBuilder<State, S, P, A, D>) => Transitions);
}
export interface FlowInstanceState<State, P extends ParamsSchema, A extends ActorsSchema> {
    s: State;
    p: ResolvedParams<P>;
    actors: {
        [K in keyof A]: WidenRec<A[K]["initial"]>[];
    };
}
type StepOpts<T> = T extends TransitionDef<any, any, any, any, any, infer M, infer ActorKey> ? (M extends ArgsSchema ? {
    args: ResolvedArgs<M>;
} : {
    args?: undefined;
}) & (ActorKey extends string ? {
    actorIndex: number;
} : {
    actorIndex?: undefined;
}) : never;
type NeedsOpts<T> = T extends TransitionDef<any, any, any, any, any, infer M, infer ActorKey> ? M extends ArgsSchema ? true : ActorKey extends string ? true : false : false;
type OptArgs<T> = NeedsOpts<T> extends true ? [StepOpts<T>] : [StepOpts<T>?];
export interface CompiledFlow<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, S, P, A, D, any, any>>> {
    readonly name: string;
    readonly states: readonly S[];
    readonly transitions: Transitions;
    init(...args: keyof P extends never ? [] : [params: ResolvedParams<P>]): FlowInstanceState<State, P, A>;
    initUnchecked(...args: keyof P extends never ? [] : [params: ResolvedParams<P>]): FlowInstanceState<State, P, A>;
    derive(inst: FlowInstanceState<State, P, A>): ResolvedDerived<D>;
    can<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A>, action: K, ...opts: OptArgs<Transitions[K]>): boolean;
    step<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A>;
    stepUnchecked<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A>;
    checkInvariants(inst: FlowInstanceState<State, P, A>): {
        ok: true;
    } | {
        ok: false;
        violated: InvKey[];
    };
}
export declare function defineFlow<const S extends string, State extends FlowStateBase<S>, const P extends ParamsSchema = Record<never, never>, A extends ActorsSchema = Record<never, never>, D extends DerivedValues = Record<never, never>, InvKey extends string = string, Transitions extends Record<string, TransitionDef<State, S, P, A, D, any, any>> = Record<string, TransitionDef<State, S, P, A, D, any, any>>>(config: FlowConfig<S, State, P, A, D, InvKey, Transitions>): CompiledFlow<S, State, P, A, D, InvKey, Transitions>;
export {};
//# sourceMappingURL=flow.d.ts.map