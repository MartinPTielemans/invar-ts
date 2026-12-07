import { type ActionInstance, type ParsedFlow, type ParsedInvariant, type ParsedTransition } from "./parser.js";
export interface SmtSnapshotNames {
    s: Record<string, string>;
    actors: Record<string, Record<string, string>[]>;
}
export declare const smtInt: (n: number) => string;
export declare const smtBool: (b: boolean) => "false" | "true";
export declare const smtAnd: (parts: string[]) => string;
export declare const smtOr: (parts: string[]) => string;
export declare const smtLit: (kind: "int" | "bool", v: number | boolean) => string;
export declare function parseSmtInt(raw: string): number;
export declare function createSmtEncoder(flow: ParsedFlow): {
    stateIndex: Map<string, number>;
    paramNames: (prefix: string) => {
        [k: string]: string;
    };
    paramDecls: (pNames: Record<string, string>) => string[];
    paramAssertions: (pNames: Record<string, string>) => string[];
    snapshotNames: (prefix: string) => SmtSnapshotNames;
    snapshotDecls: (snap: SmtSnapshotNames) => string[];
    domainAssertions: (snap: SmtSnapshotNames) => string[];
    argNames: (t: ParsedTransition, prefix: string) => {
        [k: string]: string;
    };
    argDecls: (t: ParsedTransition, aNames: Record<string, string>) => string[];
    initialAssertions: (snap: SmtSnapshotNames, pNames: Record<string, string>) => string[];
    invariantExpr: (inv: ParsedInvariant, snap: SmtSnapshotNames, pNames: Record<string, string>) => string;
    allInvariantsExpr: (snap: SmtSnapshotNames, pNames: Record<string, string>) => string;
    transitionExpr: (inst: ActionInstance, pre: SmtSnapshotNames, aNames: Record<string, string>, pNames: Record<string, string>, post: SmtSnapshotNames) => string;
    snapshotVarList: (snap: SmtSnapshotNames) => string[];
    decodeValuesToParams: (vals: Map<string, string>, pNames: Record<string, string>) => {
        [k: string]: number | boolean;
    };
    decodeValuesToSnapshot: (vals: Map<string, string>, snap: SmtSnapshotNames) => {
        s: {
            [k: string]: string | number | boolean;
        };
        actors?: undefined;
    } | {
        s: {
            [k: string]: string | number | boolean;
        };
        actors: {
            [k: string]: {
                [k: string]: number | boolean;
            }[];
        };
    };
    decodeValuesToArgs: (vals: Map<string, string>, t: ParsedTransition, aNames: Record<string, string>) => {
        [k: string]: number | boolean;
    } | undefined;
    actionInstances: ActionInstance[];
};
//# sourceMappingURL=smt.d.ts.map