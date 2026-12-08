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

  private send(script: string): Promise<string> {
    const task = this.queue.then(
      () => new Promise<string>((resolve, reject) => {
        const proc = this.ensureProc();
        const marker = `__INVAR_END_${++this.seq}__`;
        this.waiter = { marker, resolve, reject };
        proc.stdin.write(`${script}\n(echo "${marker}")\n`);
      }),
    );
    this.queue = task.catch(() => {});
    return task;
  }

  async runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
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

    const raw = await this.send(lines.join("\n"));
    const statuses = raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l === "sat" || l === "unsat" || l === "unknown") as CheckStatus[];
    if (statuses.length !== queries.length) throw new Error(`Z3 batch mismatch: expected ${queries.length}, got ${statuses.length}`);

    const results: BatchQueryResult[] = statuses.map((status) => ({ status }));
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
      const valRaw = await this.send(valLines.join("\n"));
      for (const idx of satValIdxs) {
        const s = valRaw.indexOf(`__V${idx}__`);
        const e = valRaw.indexOf(`__E${idx}__`);
        if (s !== -1 && e !== -1) results[idx].values = parseGetValueOutput(valRaw.slice(s + `__V${idx}__`.length, e));
      }
    }
    return results;
  }

  async runHornQuery(script: string, timeoutMs = 4000): Promise<CheckStatus> {
    const lines = [
      "(reset)",
      `(set-option :timeout ${Math.max(250, Math.round(timeoutMs))})`,
      "(set-logic HORN)",
      script,
      "(check-sat)",
    ];
    try {
      const raw = await this.send(lines.join("\n"));
      const statuses = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l === "sat" || l === "unsat" || l === "unknown") as CheckStatus[];
      return statuses[statuses.length - 1] ?? "unknown";
    } catch {
      return "unknown";
    }
  }

  async close(): Promise<void> {
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.end("(exit)\n"); } catch {}
      this.proc.kill();
      this.proc = null;
    }
  }
}

class WasmZ3Backend implements SmtSolverBackend {
  readonly kind = "wasm-z3" as const;
  private instancePromise: Promise<{ Z3: any; em: any }> | null = null;

  private getInstance(): Promise<{ Z3: any; em: any }> {
    return (this.instancePromise ??= initZ3().then(({ Context, em }) => ({
      Z3: (Context as any)("wasm"),
      em,
    })));
  }

  async runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    if (queries.length === 0) return [];
    const { Z3 } = await this.getInstance();
    const results: BatchQueryResult[] = [];
    for (const q of queries) {
      const solver = new Z3.Solver();
      solver.fromString(["(set-logic QF_NIA)", ...preamble, ...(q.decls ?? []), ...q.assertions.map((a) => `(assert ${a})`)].join("\n"));
      const status = (await solver.check()) as CheckStatus;
      if (status === "sat" && q.getValues?.length) {
        const model = solver.model();
        const values = new Map<string, string>();
        for (const decl of model.decls()) {
          const v = model.get(decl);
          if (v) values.set(decl.name().toString(), v.toString());
        }
        results.push({ status, values });
      } else {
        results.push({ status });
      }
    }
    return results;
  }

  async runHornQuery(_script: string, _timeoutMs = 4000): Promise<CheckStatus> {
    return "unknown";
  }

  async close(): Promise<void> {
    if (!this.instancePromise) return;
    const p = this.instancePromise;
    this.instancePromise = null;
    try {
      const { em } = await p;
      em?.PThread?.terminateAllThreads?.();
    } catch {}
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
