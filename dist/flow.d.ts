export type PrimitiveValue = string | number | boolean;
export type FlowStateBase<S extends string> = {
    status: S;
    [key: string]: PrimitiveValue;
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
export interface ActorDef<A extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>> {
    count: number;
    initial: A;
}
export type ActorsSchema = Record<string, ActorDef<any>>;
export interface RecordDef<Rec extends Record<string, PrimitiveValue> = Record<string, PrimitiveValue>> {
    count: number;
    initial: Rec | ((index: number) => Rec);
}
export type RecordsSchema = Record<string, Record<string, PrimitiveValue>>;
export type RecordDefs<R extends RecordsSchema> = {
    [K in keyof R]: RecordDef<R[K]>;
};
type Widen<V> = V extends number ? number : V extends boolean ? boolean : V extends string ? string extends V ? string : V : V;
type WidenRec<R> = {
    -readonly [K in keyof R]: Widen<R[K]>;
};
export type ResolvedActors<A extends ActorsSchema> = {
    readonly [K in keyof A]: readonly WidenRec<A[K]["initial"]>[];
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
    from: readonly S[];
    to?: S;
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
export interface FlowConfig<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>>> {
    name: string;
    states: readonly S[];
    enums?: Record<string, readonly string[]>;
    params?: P;
    actors?: A;
    records?: RecordDefs<R>;
    initial: State | ((p: ResolvedParams<P>) => State);
    derived?: DerivedSchema<State, P, A, R, D>;
    invariants: Record<InvKey, (ctx: InvariantCtx<State, P, A, R, D>) => boolean>;
    transitions: Transitions | ((t: TransitionBuilder<State, S, P, A, R, D>) => Transitions);
}
export type FlowInstanceState<State, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema = Record<never, never>> = {
    s: State;
    p: ResolvedParams<P>;
    actors: {
        [K in keyof A]: WidenRec<A[K]["initial"]>[];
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
export interface CompiledFlow<S extends string, State extends FlowStateBase<S>, P extends ParamsSchema, A extends ActorsSchema, R extends RecordsSchema, D extends DerivedValues, InvKey extends string, Transitions extends Record<string, TransitionDef<State, S, P, A, R, D, any, any>>> {
    readonly name: string;
    readonly states: readonly S[];
    readonly transitions: Transitions;
    init(...args: keyof P extends never ? [] : [params: ResolvedParams<P>]): FlowInstanceState<State, P, A, R>;
    initUnchecked(...args: keyof P extends never ? [] : [params: ResolvedParams<P>]): FlowInstanceState<State, P, A, R>;
    derive(inst: FlowInstanceState<State, P, A, R>): ResolvedDerived<D>;
    can<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): boolean;
    step<K extends keyof Transitions>(inst: FlowInstanceState<State, P, A, R>, action: K, ...opts: OptArgs<Transitions[K]>): FlowInstanceState<State, P, A, R>;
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