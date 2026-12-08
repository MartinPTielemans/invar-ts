import { type ActionInstance, type FieldKind, type ParsedFlow, type ParsedInvariant, type ParsedTransition } from "./parser.js";
export interface SmtSnapshotNames {
    s: Record<string, string>;
    actors: Record<string, Record<string, string>[]>;
    records: Record<string, Record<string, string>[]>;
}
export declare const smtInt: (n: number) => string;
export declare const smtBool: (b: boolean) => "true" | "false";
export declare const smtAnd: (parts: string[]) => string;
export declare const smtOr: (parts: string[]) => string;
export declare const smtLit: (kind: "int" | "bool", v: number | boolean) => string;
export declare function parseSmtInt(raw: string): number;
export declare function createSmtEncoder(flow: ParsedFlow): {
    stateIndex: Map<string, number>;
    symbolIndex: Map<string, number>;
    symbolTable: string[];
    encodeValue: (kind: FieldKind | "index", v: string | number | boolean) => string;
    paramNames: (prefix: string) => {
        [k: string]: string;
    };
    paramDecls: (pNames: Record<string, string>) => string[];
    paramTypedDecls: (pNames: Record<string, string>) => Array<[string, "Bool" | "Int"]>;
    paramAssertions: (pNames: Record<string, string>) => string[];
    paramAssumeAssertions: (pNames: Record<string, string>, assume?: Record<string, string | number | boolean>) => string[];
    snapshotNames: (prefix: string) => SmtSnapshotNames;
    snapshotDecls: (snap: SmtSnapshotNames) => string[];
    snapshotTypedDecls: (snap: SmtSnapshotNames) => Array<[string, "Bool" | "Int"]>;
    domainAssertions: (snap: SmtSnapshotNames) => string[];
    argNames: (t: ParsedTransition, prefix: string) => {
        [k: string]: string;
    };
    argDecls: (t: ParsedTransition, aNames: Record<string, string>) => string[];
    argTypedDecls: (t: ParsedTransition, aNames: Record<string, string>) => Array<[string, "Bool" | "Int"]>;
    argAssertions: (t: ParsedTransition, aNames: Record<string, string>) => string[];
    initialAssertions: (snap: SmtSnapshotNames, pNames: Record<string, string>) => string[];
    immutableAssertions: (snap: SmtSnapshotNames, pNames: Record<string, string>) => string[];
    inferredBoundAssertions: (snap: SmtSnapshotNames) => string[];
    invariantExpr: (inv: ParsedInvariant, snap: SmtSnapshotNames, pNames: Record<string, string>) => string;
    allInvariantsExpr: (snap: SmtSnapshotNames, pNames: Record<string, string>) => string;
    transitionExpr: (inst: ActionInstance, pre: SmtSnapshotNames, aNames: Record<string, string>, pNames: Record<string, string>, post: SmtSnapshotNames) => string;
    snapshotVarList: (snap: SmtSnapshotNames) => string[];
    decodeValuesToParams: (vals: Map<string, string>, pNames: Record<string, string>) => {
        [k: string]: string | number | boolean;
    };
    decodeValuesToSnapshot: (vals: Map<string, string>, snap: SmtSnapshotNames) => {
        s: Record<string, string | number | boolean>;
        actors?: Record<string, Record<string, string | number | boolean>[]>;
        records?: Record<string, Record<string, string | number | boolean>[]>;
    };
    decodeValuesToArgs: (vals: Map<string, string>, t: ParsedTransition, aNames: Record<string, string>) => {
        [k: string]: string | number | boolean;
    } | undefined;
    actionInstances: ActionInstance[];
};
//# sourceMappingURL=smt.d.ts.map