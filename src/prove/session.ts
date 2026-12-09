/**
 * Lazy solver session: `../solver.js` (and therefore Z3) is loaded only when the first SMT
 * obligation is actually checked. Pure finite-set checks never touch it.
 */

import type { BatchQuery, BatchQueryResult, SmtSolverBackend } from "../solver.js";

export interface ProofSessionOptions {
  /** Inject a backend (tests), or `"none"` to disable SMT (obligations come back `unknown`). */
  readonly solver?: SmtSolverBackend | "none";
}

export class ProofSession {
  private backend: SmtSolverBackend | undefined;
  private readonly injected: SmtSolverBackend | "none" | undefined;
  private loadError: string | undefined;
  /** Number of SMT queries sent to the solver. */
  queries = 0;

  constructor(opts: ProofSessionOptions = {}) {
    this.injected = opts.solver;
  }

  get solverUsed(): boolean {
    return this.queries > 0;
  }

  get unavailableReason(): string | undefined {
    if (this.injected === "none") return "SMT solver disabled";
    return this.loadError;
  }

  private async load(): Promise<SmtSolverBackend | undefined> {
    if (this.injected === "none") return undefined;
    if (this.injected) return this.injected;
    if (this.backend || this.loadError) return this.backend;
    try {
      const mod = await import("../solver.js");
      this.backend = mod.getSolverBackend();
    } catch (err) {
      this.loadError = `solver unavailable: ${err instanceof Error ? err.message : String(err)}`;
    }
    return this.backend;
  }

  async check(queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    if (queries.length === 0) return [];
    const b = await this.load();
    if (!b) return queries.map(() => ({ status: "unknown" as const }));
    this.queries += queries.length;
    try {
      return await b.runBatch([], queries);
    } catch (err) {
      this.loadError = `solver error: ${err instanceof Error ? err.message : String(err)}`;
      return queries.map(() => ({ status: "unknown" as const }));
    }
  }
}
