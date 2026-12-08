export type CheckStatus = "sat" | "unsat" | "unknown";
export interface BatchQuery {
    decls?: string[];
    assertions: string[];
    getValues?: string[];
}
export interface BatchQueryResult {
    status: CheckStatus;
    values?: Map<string, string>;
}
export interface SmtSolverBackend {
    readonly kind: "native-z3" | "wasm-z3";
    runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]>;
    runHornQuery?(script: string, timeoutMs?: number): Promise<CheckStatus>;
    close(): Promise<void>;
}
/** Parses SMT-LIB2 `(get-value ...)` output like `((x 1) (y (- 5)) (b true))`. */
export declare function parseGetValueOutput(text: string): Map<string, string>;
export declare function getSolverBackend(): SmtSolverBackend;
export declare function shutdownSolver(): Promise<void>;
//# sourceMappingURL=solver.d.ts.map