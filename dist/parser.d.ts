import * as ts from "typescript";
export type FieldKind = "state" | "int" | "bool";
export interface ParamDef {
    name: string;
    kind: "int" | "bool";
    min?: number;
    max?: number;
}
export interface FieldSpec {
    name: string;
    kind: FieldKind;
    initialExpr?: ts.Expression;
    initialLiteral?: string | number | boolean;
}
export interface ActorGroupSpec {
    name: string;
    count: number;
    fields: FieldSpec[];
}
export interface CtxBindings {
    s?: string;
    args?: string;
    p?: string;
    d?: string;
    actor?: string;
    others?: string;
    actors?: string;
}
export interface LocalBinding {
    name: string;
    init: ts.Expression;
}
export interface ParsedFnBody {
    locals: LocalBinding[];
    returnExpr: ts.Expression;
}
export interface ParsedDerived {
    name: string;
    bindings: CtxBindings;
    fnBody: ParsedFnBody;
    source: string;
}
export interface ParsedInvariant {
    name: string;
    bindings: CtxBindings;
    fnBody: ParsedFnBody;
    source: string;
}
export interface ArgFieldSpec {
    name: string;
    kind: "int" | "bool";
}
export interface ParsedTransition {
    name: string;
    from: string[];
    to?: string;
    actorGroup?: string;
    args: ArgFieldSpec[];
    guard?: {
        bindings: CtxBindings;
        fnBody: ParsedFnBody;
    };
    apply: {
        bindings: CtxBindings;
        locals: LocalBinding[];
        updates: Record<string, ts.Expression>;
    };
    applyActor?: {
        bindings: CtxBindings;
        locals: LocalBinding[];
        updates: Record<string, ts.Expression>;
    };
}
export interface ActionInstance {
    t: ParsedTransition;
    actorIndex?: number;
    label: string;
}
export interface ParsedFlow {
    name: string;
    exportName?: string;
    filePath: string;
    states: string[];
    params: ParamDef[];
    actors: ActorGroupSpec[];
    derived: ParsedDerived[];
    initialParamName?: string;
    fields: FieldSpec[];
    invariants: ParsedInvariant[];
    transitions: ParsedTransition[];
}
export declare function unwrap(expr: ts.Expression): ts.Expression;
export declare function parseFlowsFromSource(sourceText: string, filePath: string): ParsedFlow[];
export declare function parseFlowsFromFile(filePath: string): ParsedFlow[];
//# sourceMappingURL=parser.d.ts.map