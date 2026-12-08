import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { init as initZ3 } from "z3-solver";

export type CheckStatus = "sat" | "unsat" | "unknown";
export interface BatchQuery { decls?: string[]; assertions: string[]; getValues?: string[]; }
export interface BatchQueryResult { status: CheckStatus; values?: Map<string, string>; }
export interface SmtSolverBackend {
  readonly kind: "native-z3" | "wasm-z3";
  runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]>;
  runHornQuery?(script: string, timeoutMs?: number): Promise<CheckStatus>;
  close(): Promise<void>;
}

/** Parses SMT-LIB2 `(get-value ...)` output like `((x 1) (y (- 5)) (b true))`. */
export function parseGetValueOutput(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const s = text.trim();
  if (!s.startsWith("(")) return map;
  let i = 1;
  const skipWs = () => { while (i < s.length && /\s/.test(s[i])) i++; };
  const readSexp = (): string => {
    skipWs();
    const start = i;
    if (s[i] === "(") {
      let depth = 0;
      while (i < s.length) {
        if (s[i] === "(") depth++;
        else if (s[i] === ")" && --depth === 0) { i++; break; }
        i++;
      }
      return s.slice(start, i);
    }
    while (i < s.length && !/[\s()]/.test(s[i])) i++;
    return s.slice(start, i);
  };
  while (i < s.length) {
    skipWs();
    if (s[i] !== "(") break;
    i++;
    const key = readSexp();
    const val = readSexp();
    skipWs();
    if (s[i] === ")") i++;
    if (key) map.set(key, val);
  }
  return map;
}

let cachedBin: string | null | undefined;
function detectNativeZ3(): string | null {
  if (process.env.INVAR_SOLVER === "wasm") return null;
  if (cachedBin !== undefined) return cachedBin;
  const bin = process.env.INVAR_Z3_PATH || "z3";
  try { execFileSync(bin, ["--version"], { stdio: "ignore" }); cachedBin = bin; }
  catch { cachedBin = null; }
  return cachedBin;
}

type SmtSender = (script: string) => Promise<string>;

async function executeSmtBatch(send: SmtSender, preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
  if (queries.length === 0) return [];
  const needsModels = queries.some((q) => q.getValues?.length);
  const lines = ["(reset)", ...(needsModels ? ["(set-option :produce-models true)"] : []), "(set-logic QF_NIA)", ...preamble];

  if (queries.length === 1) {
    const q = queries[0];
    if (q.decls) lines.push(...q.decls);
    for (const a of q.assertions) lines.push(`(assert ${a})`);
    lines.push("(check-sat)");
  } else {
    for (const q of queries) {
      lines.push("(push 1)", ...(q.decls ?? []), ...q.assertions.map((a) => `(assert ${a})`), "(check-sat)", "(pop 1)");
    }
  }

  const raw = await send(lines.join("\n"));
  const statuses = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === "sat" || l === "unsat" || l === "unknown") as CheckStatus[];
  if (statuses.length !== queries.length) throw new Error(`Z3 batch mismatch: expected ${queries.length}, got ${statuses.length}`);

  const results: BatchQueryResult[] = statuses.map((status) => ({ status }));
  // Single-query fast path: the model is still active in Z3 (no pop was issued), so fetch values without re-solving.
  if (queries.length === 1 && results[0].status === "sat" && queries[0].getValues?.length) {
    const valRaw = await send(`(get-value (${queries[0].getValues.join(" ")}))`);
    results[0].values = parseGetValueOutput(valRaw);
    return results;
  }

  const satValIdxs = results.map((r, i) => (r.status === "sat" && queries[i].getValues?.length ? i : -1)).filter((i) => i >= 0);
  if (satValIdxs.length > 0) {
    const valLines = ["(reset)", "(set-option :produce-models true)", "(set-logic QF_NIA)", ...preamble];
    for (const idx of satValIdxs) {
      const q = queries[idx];
      valLines.push(
        "(push 1)",
        ...(q.decls ?? []),
        ...q.assertions.map((a) => `(assert ${a})`),
        "(check-sat)",
        `(echo "__V${idx}__")`,
        `(get-value (${q.getValues!.join(" ")}))`,
        `(echo "__E${idx}__")`,
        "(pop 1)",
      );
    }
    const valRaw = await send(valLines.join("\n"));
    for (const idx of satValIdxs) {
      const s = valRaw.indexOf(`__V${idx}__`);
      const e = valRaw.indexOf(`__E${idx}__`);
      if (s !== -1 && e !== -1) results[idx].values = parseGetValueOutput(valRaw.slice(s + `__V${idx}__`.length, e));
    }
  }
  return results;
}

async function executeSmtHornQuery(send: SmtSender, script: string, timeoutMs = 4000): Promise<CheckStatus> {
  const lines = [
    "(reset)",
    `(set-option :timeout ${Math.max(250, Math.round(timeoutMs))})`,
    "(set-logic HORN)",
    script,
    "(check-sat)",
  ];
  try {
    const raw = await send(lines.join("\n"));
    const statuses = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l === "sat" || l === "unsat" || l === "unknown") as CheckStatus[];
    return statuses[statuses.length - 1] ?? "unknown";
  } catch {
    return "unknown";
  }
}

class NativeZ3Backend implements SmtSolverBackend {
  readonly kind = "native-z3" as const;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private waiter: { marker: string; resolve: (s: string) => void; reject: (e: Error) => void } | null = null;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private bin: string;

  constructor(bin: string) { this.bin = bin; }

  private ensureProc(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) return this.proc;
    const proc = spawn(this.bin, ["-in"], { stdio: ["pipe", "pipe", "pipe"] });
    proc.unref();
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.waiter) {
        const idx = this.buffer.indexOf(this.waiter.marker);
        if (idx !== -1) {
          const body = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + this.waiter.marker.length);
          const { resolve } = this.waiter;
          this.waiter = null;
          resolve(body);
        }
      }
    });
    proc.on("exit", (code) => {
      if (this.waiter) {
        const { reject } = this.waiter;
        this.waiter = null;
        reject(new Error(`Native z3 exited with code ${code}`));
      }
      this.proc = null;
    });
    return (this.proc = proc);
  }

  private sendRaw(script: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const proc = this.ensureProc();
      const marker = `__INVAR_END_${++this.seq}__`;
      this.waiter = { marker, resolve, reject };
      proc.stdin.write(`${script}\n(echo "${marker}")\n`);
    });
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.queue.then(fn);
    this.queue = task.catch(() => {});
    return task;
  }

  runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    return this.serialize(() => executeSmtBatch((s) => this.sendRaw(s), preamble, queries));
  }

  runHornQuery(script: string, timeoutMs = 4000): Promise<CheckStatus> {
    return this.serialize(() => executeSmtHornQuery((s) => this.sendRaw(s), script, timeoutMs));
  }

  async close(): Promise<void> {
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.end("(exit)\n"); } catch {}
      this.proc.kill();
      this.proc = null;
    }
  }
}

/**
 * Z3 WASM backend using the low-level `Z3.eval_smtlib2_string` API directly.
 * Avoids `z3-solver`'s high-level `FinalizationRegistry` GC callbacks, which can call
 * `Z3_dec_ref` / `Z3_solver_dec_ref` on the main thread while Z3's pthread worker is solving.
 */
export class WasmZ3Backend implements SmtSolverBackend {
  readonly kind = "wasm-z3" as const;
  private statePromise: Promise<{ Z3: any; ctx: any; em: any }> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private getState(): Promise<{ Z3: any; ctx: any; em: any }> {
    if (!this.statePromise) {
      this.statePromise = initZ3()
        .then(({ Z3, em }) => {
          const cfg = Z3.mk_config();
          const ctx = Z3.mk_context(cfg);
          Z3.del_config(cfg);
          return { Z3, ctx, em };
        })
        .catch((err) => {
          this.statePromise = null;
          throw err;
        });
    }
    return this.statePromise;
  }

  async warmup(): Promise<void> {
    await this.getState();
  }

  private async resetState(): Promise<void> {
    if (!this.statePromise) return;
    const p = this.statePromise;
    this.statePromise = null;
    try {
      const { Z3, ctx, em } = await p;
      try { Z3.del_context(ctx); } catch {}
      em?.PThread?.terminateAllThreads?.();
    } catch {}
  }

  private async sendRaw(script: string): Promise<string> {
    const { Z3, ctx } = await this.getState();
    return Z3.eval_smtlib2_string(ctx, script);
  }

  private runWithRecovery<T>(fn: (send: SmtSender) => Promise<T>): Promise<T> {
    const task = this.queue.then(async () => {
      try {
        return await fn((s) => this.sendRaw(s));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/aborted|memory access|checkStackCookie|RuntimeError|heap/i.test(msg)) {
          await this.resetState();
          return await fn((s) => this.sendRaw(s));
        }
        throw err;
      }
    });
    this.queue = task.catch(() => {});
    return task;
  }

  runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    if (queries.length === 0) return Promise.resolve([]);
    return this.runWithRecovery((send) => executeSmtBatch(send, preamble, queries));
  }

  runHornQuery(script: string, timeoutMs = 4000): Promise<CheckStatus> {
    return this.runWithRecovery((send) => executeSmtHornQuery(send, script, timeoutMs));
  }

  async close(): Promise<void> {
    await this.resetState();
  }
}

let activeBackend: SmtSolverBackend | null = null;
export function getSolverBackend(): SmtSolverBackend {
  return (activeBackend ??= detectNativeZ3() ? new NativeZ3Backend(detectNativeZ3()!) : new WasmZ3Backend());
}
export async function shutdownSolver(): Promise<void> {
  if (!activeBackend) return;
  const b = activeBackend;
  activeBackend = null;
  await b.close();
}
