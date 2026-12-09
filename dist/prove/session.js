/**
 * Lazy solver session: `../solver.js` (and therefore Z3) is loaded only when the first SMT
 * obligation is actually checked. Pure finite-set checks never touch it.
 */
export class ProofSession {
    backend;
    injected;
    loadError;
    /** Number of SMT queries sent to the solver. */
    queries = 0;
    constructor(opts = {}) {
        this.injected = opts.solver;
    }
    get solverUsed() {
        return this.queries > 0;
    }
    get unavailableReason() {
        if (this.injected === "none")
            return "SMT solver disabled";
        return this.loadError;
    }
    async load() {
        if (this.injected === "none")
            return undefined;
        if (this.injected)
            return this.injected;
        if (this.backend || this.loadError)
            return this.backend;
        try {
            const mod = await import("../solver.js");
            this.backend = mod.getSolverBackend();
        }
        catch (err) {
            this.loadError = `solver unavailable: ${err instanceof Error ? err.message : String(err)}`;
        }
        return this.backend;
    }
    async check(queries) {
        if (queries.length === 0)
            return [];
        const b = await this.load();
        if (!b)
            return queries.map(() => ({ status: "unknown" }));
        this.queries += queries.length;
        try {
            return await b.runBatch([], queries);
        }
        catch (err) {
            this.loadError = `solver error: ${err instanceof Error ? err.message : String(err)}`;
            return queries.map(() => ({ status: "unknown" }));
        }
    }
}
//# sourceMappingURL=session.js.map