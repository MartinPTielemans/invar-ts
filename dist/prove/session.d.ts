/**
 * Lazy solver session: `../solver.js` (and therefore Z3) is loaded only when the first SMT
 * obligation is actually checked. Pure finite-set checks never touch it.
 */
import type { BatchQuery, BatchQueryResult, SmtSolverBackend } from "../solver.js";
export interface ProofSessionOptions {
    /** Inject a backend (tests), or `"none"` to disable SMT (obligations come back `unknown`). */
    readonly solver?: SmtSolverBackend | "none";
}
export declare class ProofSession {
    private backend;
    private readonly injected;
    private loadError;
    /** Number of SMT queries sent to the solver. */
    queries: number;
    constructor(opts?: ProofSessionOptions);
    get solverUsed(): boolean;
    get unavailableReason(): string | undefined;
    private load;
    check(queries: BatchQuery[]): Promise<BatchQueryResult[]>;
}
//# sourceMappingURL=session.d.ts.map