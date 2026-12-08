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
/**
 * Z3 WASM backend using the low-level `Z3.eval_smtlib2_string` API directly.
 * Avoids `z3-solver`'s high-level `FinalizationRegistry` GC callbacks, which can call
 * `Z3_dec_ref` / `Z3_solver_dec_ref` on the main thread while Z3's pthread worker is solving.
 */
export declare class WasmZ3Backend implements SmtSolverBackend {
    readonly kind: "wasm-z3";
    private statePromise;
    private queue;
    private getState;
    warmup(): Promise<void>;
    private resetState;
    private sendRaw;
    private runWithRecovery;
    runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]>;
    runHornQuery(script: string, timeoutMs?: number): Promise<CheckStatus>;
    close(): Promise<void>;
}
export declare function getSolverBackend(): SmtSolverBackend;
export declare function shutdownSolver(): Promise<void>;
//# sourceMappingURL=solver.d.ts.map