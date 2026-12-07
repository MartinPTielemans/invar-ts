import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { init as initZ3 } from "z3-solver";

export type CheckStatus = "sat" | "unsat" | "unknown";

export interface BatchQuery {
  decls?: string[];
  assertions: string[];
  /** If set, returns values for these symbols when the query is `sat`. */
  getValues?: string[];
}

export interface BatchQueryResult {
  status: CheckStatus;
  values?: Map<string, string>;
}

export interface SmtSolverBackend {
  readonly kind: "native-z3" | "wasm-z3";
  runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]>;
  checkOne(smt2: string, getValues?: string[]): Promise<BatchQueryResult>;
  close(): Promise<void>;
}

/** Parses SMT-LIB2 `(get-value ...)` output like `((x 1) (y (- 5)) (b true))`. */
export function parseGetValueOutput(text: string): Map<string, string> {
  const map = new Map<string, string>();
  const s = text.trim();
  if (!s.startsWith("(")) return map;

  let i = 1; // skip outer '('
  const len = s.length;
  const skipWs = () => {
    while (i < len && /\s/.test(s[i])) i++;
  };
  const readSexps = (): string => {
    skipWs();
    if (s[i] === "(") {
      let depth = 0;
      const start = i;
      while (i < len) {
        if (s[i] === "(") depth++;
        else if (s[i] === ")") {
          depth--;
          if (depth === 0) {
            i++;
            return s.slice(start, i);
          }
        }
        i++;
      }
      return s.slice(start);
    }
    const start = i;
    while (i < len && !/[\s()]/.test(s[i])) i++;
    return s.slice(start, i);
  };

  while (i < len) {
    skipWs();
    if (s[i] === ")") break;
    if (s[i] !== "(") break;
    i++; // enter pair '('
    const key = readSexps();
    const val = readSexps();
    skipWs();
    if (s[i] === ")") i++; // exit pair ')'
    if (key) map.set(key, val);
  }
  return map;
}

let cachedNativeZ3Path: string | null | undefined;

export function detectNativeZ3(): string | null {
  if (process.env.INVAR_SOLVER === "wasm") return null;
  if (cachedNativeZ3Path !== undefined) return cachedNativeZ3Path;
  const bin = process.env.INVAR_Z3_PATH || "z3";
  try {
    execFileSync(bin, ["--version"], { stdio: "ignore" });
    cachedNativeZ3Path = bin;
  } catch {
    cachedNativeZ3Path = null;
  }
  return cachedNativeZ3Path;
}

class NativeZ3Backend implements SmtSolverBackend {
  readonly kind = "native-z3" as const;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private waiter: { marker: string; resolve: (chunk: string) => void; reject: (err: Error) => void } | null = null;
  private seq = 0;
  private queue: Promise<any> = Promise.resolve();
  private bin: string;

  constructor(bin: string) {
    this.bin = bin;
  }

  private ensureProc(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }
    const proc = spawn(this.bin, ["-in"], { stdio: ["pipe", "pipe", "pipe"] });
    proc.unref();
    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");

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
        reject(new Error(`Native z3 exited unexpectedly with code ${code}`));
      }
      this.proc = null;
    });

    this.proc = proc;
    return proc;
  }

  private send(script: string): Promise<string> {
    const task = this.queue.then(
      () =>
        new Promise<string>((resolve, reject) => {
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
    const needsAnyModels = queries.some((q) => q.getValues && q.getValues.length > 0);
    const lines: string[] = [
      "(reset)",
      ...(needsAnyModels ? ["(set-option :produce-models true)"] : []),
      "(set-logic QF_NIA)",
      ...preamble,
    ];

    if (queries.length === 1) {
      const q = queries[0];
      if (q.decls) lines.push(...q.decls);
      for (const a of q.assertions) lines.push(`(assert ${a})`);
      lines.push("(check-sat)");
    } else {
      for (let i = 0; i < queries.length; i++) {
        const q = queries[i];
        lines.push("(push 1)");
        if (q.decls) lines.push(...q.decls);
        for (const a of q.assertions) lines.push(`(assert ${a})`);
        lines.push("(check-sat)");
        lines.push("(pop 1)");
      }
    }

    const raw = await this.send(lines.join("\n"));
    const tokens = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l === "sat" || l === "unsat" || l === "unknown") as CheckStatus[];

    if (tokens.length !== queries.length) {
      throw new Error(
        `Z3 batch response mismatch: expected ${queries.length} statuses, got ${tokens.length}. Raw:\n${raw}`,
      );
    }

    const results: BatchQueryResult[] = tokens.map((status) => ({ status }));

    // Fetch concrete models ONLY for sat queries that requested values (batched in one pass!)
    const satValueIndices = results
      .map((r, i) => (r.status === "sat" && queries[i].getValues?.length ? i : -1))
      .filter((i) => i >= 0);

    if (satValueIndices.length > 0) {
      const valLines: string[] = [
        "(reset)",
        "(set-option :produce-models true)",
        "(set-logic QF_NIA)",
        ...preamble,
      ];
      const sepPrefix = "__INVAR_VAL_";
      for (const idx of satValueIndices) {
        const q = queries[idx];
        valLines.push("(push 1)");
        if (q.decls) valLines.push(...q.decls);
        for (const a of q.assertions) valLines.push(`(assert ${a})`);
        valLines.push("(check-sat)");
        valLines.push(`(echo "${sepPrefix}${idx}__")`);
        valLines.push(`(get-value (${q.getValues!.join(" ")}))`);
        valLines.push(`(echo "${sepPrefix}END_${idx}__")`);
        valLines.push("(pop 1)");
      }
      const valRaw = await this.send(valLines.join("\n"));
      for (const idx of satValueIndices) {
        const startTag = `${sepPrefix}${idx}__`;
        const endTag = `${sepPrefix}END_${idx}__`;
        const sIdx = valRaw.indexOf(startTag);
        const eIdx = valRaw.indexOf(endTag);
        if (sIdx !== -1 && eIdx !== -1) {
          const block = valRaw.slice(sIdx + startTag.length, eIdx).trim();
          results[idx].values = parseGetValueOutput(block);
        }
      }
    }

    return results;
  }

  async checkOne(smt2: string, getValues?: string[]): Promise<BatchQueryResult> {
    const startTag = "__INVAR_ONE_VAL__";
    const script = [
      "(reset)",
      "(set-option :produce-models true)",
      smt2,
      ...(getValues && getValues.length > 0
        ? [`(echo "${startTag}")`, `(get-value (${getValues.join(" ")}))`]
        : []),
    ].join("\n");
    const raw = await this.send(script);
    const firstLine = raw.trim().split(/\r?\n/)[0]?.trim() as CheckStatus;
    const status: CheckStatus =
      firstLine === "sat" || firstLine === "unsat" ? firstLine : "unknown";
    if (status === "sat" && getValues && getValues.length > 0) {
      const idx = raw.indexOf(startTag);
      if (idx !== -1) {
        return { status, values: parseGetValueOutput(raw.slice(idx + startTag.length)) };
      }
    }
    return { status };
  }

  async close(): Promise<void> {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.stdin.end("(exit)\n");
      } catch {
        // ignore
      }
      this.proc.kill();
      this.proc = null;
    }
  }
}

class WasmZ3Backend implements SmtSolverBackend {
  readonly kind = "wasm-z3" as const;

  async runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    const { Context, em } = await initZ3();
    const Z3: any = Context("wasm");
    const results: BatchQueryResult[] = [];

    try {
      for (const q of queries) {
        const smt = [
          "(set-logic QF_NIA)",
          ...preamble,
          ...(q.decls ?? []),
          ...q.assertions.map((a) => `(assert ${a})`),
        ].join("\n");
        const solver = new Z3.Solver();
        solver.fromString(smt);
        const res = (await solver.check()) as CheckStatus;
        if (res === "sat" && q.getValues && q.getValues.length > 0) {
          const model = solver.model();
          const values = new Map<string, string>();
          // Parse model declarations to map symbol names to values
          for (const decl of model.decls()) {
            const name = decl.name().toString();
            const val = model.getConstInterp(decl);
            if (val) values.set(name, val.toString());
          }
          results.push({ status: res, values });
        } else {
          results.push({ status: res });
        }
      }
    } finally {
      if (em?.PThread?.terminateAllThreads) {
        em.PThread.terminateAllThreads();
      }
    }
    return results;
  }

  async checkOne(smt2: string, getValues?: string[]): Promise<BatchQueryResult> {
    const cleaned = smt2.replace(/\(check-sat\)\s*$/m, "");
    const [res] = await this.runBatch([], [{ decls: [cleaned], assertions: [], getValues }]);
    return res;
  }

  async close(): Promise<void> {}
}

let activeBackend: SmtSolverBackend | null = null;

export function getSolverBackend(): SmtSolverBackend {
  if (activeBackend) return activeBackend;
  const nativeBin = detectNativeZ3();
  activeBackend = nativeBin ? new NativeZ3Backend(nativeBin) : new WasmZ3Backend();
  return activeBackend;
}

export async function shutdownSolver(): Promise<void> {
  if (!activeBackend) return;
  const b = activeBackend;
  activeBackend = null;
  await b.close();
}
