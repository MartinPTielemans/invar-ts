import * as ts from "typescript";
export type FieldKind = "state" | "enum" | "int" | "bool";
export interface ParamDef {
    name: string;
    kind: "int" | "bool" | "enum";
    min?: number;
    max?: number;
    enumValues?: string[];
}
export interface FieldSpec {
    name: string;
    kind: FieldKind;
    enumValues?: string[];
    initialExpr?: ts.Expression;
    initialLiteral?: string | number | boolean;
}
export interface ActorGroupSpec {
    name: string;
    count: number;
    indexParamName?: string;
    initialParamName?: string;
    initialLocals: LocalBinding[];
    fields: FieldSpec[];
}
export interface RecordGroupSpec {
    name: string;
    count: number;
    indexParamName?: string;
    initialParamName?: string;
    initialLocals: LocalBinding[];
    fields: FieldSpec[];
}
export interface CtxBindings {
    s?: string;
    args?: string;
    p?: string;
    d?: string;
    actor?: string;
    actorIndex?: string;
    others?: string;
    actors?: string;
    records?: string;
    record?: string;
    index?: string;
}
export interface ParsedHelper {
    name: string;
    params: string[];
    fnBody: ParsedFnBody;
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
    kind: "int" | "bool" | "enum" | "index";
    enumValues?: string[];
    record?: string;
    min?: number;
    max?: number;
}
export interface ParsedRecordUpdate {
    mode: "at" | "where" | "all";
    at?: {
        bindings: CtxBindings;
        fnBody: ParsedFnBody;
    };
    where?: {
        bindings: CtxBindings;
        fnBody: ParsedFnBody;
    };
    update: {
        bindings: CtxBindings;
        locals: LocalBinding[];
        updates: Record<string, ts.Expression>;
    };
}
export interface ParsedTransition {
    name: string;
    sourceAnchor?: string;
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
    applyRecords?: Record<string, ParsedRecordUpdate>;
}
export interface ActionInstance {
    t: ParsedTransition;
    actorIndex?: number;
    label: string;
}
export interface FlowProtectionSpec {
    table: string;
    columns?: string[];
    allowedFiles?: string[];
}
export interface ParsedFlow {
    name: string;
    sourceAnchor?: string;
    protects?: FlowProtectionSpec[];
    exportName?: string;
    filePath: string;
    sourceFile?: ts.SourceFile;
    states: string[];
    enums: Record<string, string[]>;
    consts: Record<string, string | number | boolean>;
    helpers: Record<string, ParsedHelper>;
    params: ParamDef[];
    paramConstraint?: {
        paramName: string;
        fnBody: ParsedFnBody;
        source: string;
    };
    actors: ActorGroupSpec[];
    records: RecordGroupSpec[];
    derived: ParsedDerived[];
    initialParamName?: string;
    fields: FieldSpec[];
    invariants: ParsedInvariant[];
    transitions: ParsedTransition[];
}
export declare function unwrap(expr: ts.Expression): ts.Expression;
export declare function nodeText(n: ts.Node, sf?: ts.SourceFile): string;
export declare function parseFnBlockBody(body: ts.ConciseBody, sf: ts.SourceFile | undefined, label: string): ParsedFnBody;
export declare function formatNodeLoc(node: ts.Node | undefined, sf?: ts.SourceFile, filePath?: string): string;
export declare function parseFlowsFromSource(sourceText: string, filePath: string): ParsedFlow[];
export declare function parseFlowsFromFile(filePath: string): ParsedFlow[];
//# sourceMappingURL=parser.d.ts.map