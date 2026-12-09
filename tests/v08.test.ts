import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import * as assert from "node:assert/strict";
import {
  checkBypasses,
  createDbInvariantGuard,
  defineFlow,
  defineLaws,
  LawViolationError,
  wrapDbWithInvariantChecks,
} from "../dist/index.js";
import { shutdownZ3, verifyFlowFiles } from "../dist/verifier.js";

const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");

describe("invar-ts v0.8.0 — cross-file pure imports, bindStore, Law Book, test-DB guard, & check-bypasses", () => {
  after(async () => {
    await shutdownZ3();
  });

  test("cross-file relative imports verify real production guard/apply functions and constants directly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v08-imports-"));
    try {
      const domainFile = path.join(tmpDir, "capture.ts");
      fs.writeFileSync(
        domainFile,
        `export const MAX_SINGLE_CAPTURE = 500;
export type LedgerState = { status: "open" | "closed"; captured: number };
export function canCapture({ s, p, args }: { s: LedgerState; p: { authorized: number }; args: { amount: number } }) {
  return args.amount > 0 && s.captured + args.amount <= p.authorized;
}
export const applyCapture = ({ s, p, args }: { s: LedgerState; p: { authorized: number }; args: { amount: number } }) => {
  const next = s.captured + args.amount;
  return { ...s, captured: next, status: (next >= p.authorized ? "closed" : "open") as "open" | "closed" };
};
`,
        "utf8",
      );

      const flowFile = path.join(tmpDir, "capture.flow.ts");
      fs.writeFileSync(
        flowFile,
        `import { defineFlow } from "invar-ts";
import { applyCapture, canCapture, MAX_SINGLE_CAPTURE } from "./capture.js";

export const CaptureFlow = defineFlow({
  name: "ImportedCaptureFlow",
  states: ["open", "closed"] as const,
  params: { authorized: { min: 1 } },
  initial: () => ({ status: "open" as "open" | "closed", captured: 0 }),
  invariants: {
    withinAuthorized: ({ s, p }) => s.captured <= p.authorized,
    nonNegative: ({ s }) => s.captured >= 0,
  },
  transitions: (t) => ({
    capture: t.on({
      from: ["open"],
      args: { amount: { type: "int", min: 1, max: MAX_SINGLE_CAPTURE } },
      guard: canCapture,
      apply: applyCapture,
    }),
  }),
});
`,
        "utf8",
      );

      // Fixed production function proves 2/2 invariants
      const [proven] = await verifyFlowFiles([flowFile], { replay: false });
      assert.equal(proven.results.every((r) => r.status === "proven"), true);
      assert.equal(proven.reachability[0]?.reachable, true);

      // Mutate real production capture.ts to remove the ceiling check -> Z3 catches it immediately!
      fs.writeFileSync(
        domainFile,
        fs.readFileSync(domainFile, "utf8").replace("&& s.captured + args.amount <= p.authorized", ""),
        "utf8",
      );
      const [broken] = await verifyFlowFiles([flowFile], { replay: false });
      assert.equal(broken.results.find((r) => r.name === "withinAuthorized")?.status, "violated");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("flow.bindStore() atomically loads, validates, transitions, and saves persisted records", async () => {
    const Ledger = defineFlow({
      name: "BoundLedger",
      protects: { table: "invoices", columns: ["status", "paidMinor"] },
      states: ["issued", "paid"] as const,
      params: { totalMinor: { min: 1 } },
      initial: () => ({ status: "issued" as "issued" | "paid", paidMinor: 0 }),
      derived: { remainingMinor: ({ s, p }) => p.totalMinor - s.paidMinor },
      invariants: { paidWithinTotal: ({ s, p }) => s.paidMinor >= 0 && s.paidMinor <= p.totalMinor },
      transitions: (t) => ({
        pay: t.on({
          from: ["issued"],
          args: { amount: "int" },
          guard: ({ s, p, args }) => args.amount > 0 && s.paidMinor + args.amount <= p.totalMinor,
          apply: ({ s, p, args }) => {
            const nextPaid = s.paidMinor + args.amount;
            return { ...s, paidMinor: nextPaid, status: (nextPaid === p.totalMinor ? "paid" : "issued") as "issued" | "paid" };
          },
        }),
      }),
    });

    const rows = new Map<string, { totalMinor: number; status: "issued" | "paid"; paidMinor: number }>([
      ["inv-1", { totalMinor: 1000, status: "issued", paidMinor: 200 }],
      ["inv-corrupt", { totalMinor: 1000, status: "issued", paidMinor: 1500 }],
    ]);
    let txCount = 0;

    const store = Ledger.bindStore<string, number, { txId: number }>({
      transaction: async (fn) => {
        txCount++;
        return fn({ txId: txCount });
      },
      load: (id) => {
        const r = rows.get(id);
        return r ? { p: { totalMinor: r.totalMinor }, s: { status: r.status, paidMinor: r.paidMinor } } : null;
      },
      save: (id, next, tx) => {
        rows.set(id, { totalMinor: next.p.totalMinor, status: next.s.status, paidMinor: next.s.paidMinor });
        return tx.txId;
      },
    });

    // Missing record returns not_found
    const missing = await store.exec("inv-404", "pay", { args: { amount: 100 } });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.reason, "not_found");

    // Corrupted persisted row fails hydration before mutating
    const corrupt = await store.exec("inv-corrupt", "pay", { args: { amount: 100 } });
    assert.equal(corrupt.ok, false);
    if (!corrupt.ok) assert.equal(corrupt.reason, "hydrated_invariant_violated");

    // Overpayment rejected without writing
    const over = await store.exec("inv-1", "pay", { args: { amount: 900 } });
    assert.equal(over.ok, false);
    if (!over.ok) assert.equal(over.reason, "guard_rejected");
    assert.equal(rows.get("inv-1")?.paidMinor, 200);

    // Valid payment commits and updates status to paid
    const ok = await store.execOrThrow("inv-1", "pay", { args: { amount: 800 } });
    assert.equal(ok.next.s.status, "paid");
    assert.equal(ok.derived.remainingMinor, 0);
    assert.equal(rows.get("inv-1")?.status, "paid");
    assert.equal(rows.get("inv-1")?.paidMinor, 1000);
    assert.equal(txCount, 4);
  });

  test("defineLaws() + createDbInvariantGuard() + wrapDbWithInvariantChecks() catch live DB violations", async () => {
    const laws = defineLaws({
      name: "BillingLaws",
      tables: {
        invoices: {
          columns: ["status", "paidMinor", "totalMinor"],
          invariants: {
            paidWithinTotal: (r: { paidMinor: number; totalMinor: number }) => r.paidMinor <= r.totalMinor,
            nonNegative: (r: { paidMinor: number }) => r.paidMinor >= 0,
          },
        },
      },
    });

    const data: Array<{ id: string; status: string; paidMinor: number; totalMinor: number }> = [
      { id: "1", status: "issued", paidMinor: 100, totalMinor: 500 },
    ];

    const guard = createDbInvariantGuard({ laws, readRows: () => data });
    await guard.checkAll("initial");

    // Drizzle-style query builder proxy
    const fakeDrizzle = {
      update: (_table: string) => ({
        set: (patch: Partial<(typeof data)[number]>) => ({
          where: async (id: string) => {
            const row = data.find((r) => r.id === id)!;
            Object.assign(row, patch);
            return [row];
          },
        }),
      }),
    };
    const db = wrapDbWithInvariantChecks(fakeDrizzle, { laws, readRows: () => data });

    // Valid write passes automatically
    await db.update("invoices").set({ paidMinor: 400 }).where("1");
    assert.equal(data[0].paidMinor, 400);

    // Overpayment immediately throws LawViolationError!
    await assert.rejects(
      () => db.update("invoices").set({ paidMinor: 600 }).where("1"),
      (err: unknown) => err instanceof LawViolationError && err.table === "invoices" && err.violated.includes("paidWithinTotal"),
    );
  });

  test("checkBypasses + CLI + SARIF + MCP catch unguarded DB writes while allowing verified transitions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v08-bypass-"));
    try {
      const flowFile = path.join(tmpDir, "milestones.flow.ts");
      fs.writeFileSync(
        flowFile,
        `import { defineFlow } from "invar-ts";
export const MilestoneFlow = defineFlow({
  name: "MilestoneFlow",
  protects: { table: "milestones", columns: ["status"], allowedFiles: ["src/seed.ts"] },
  states: ["invoiced", "paid"] as const,
  initial: () => ({ status: "invoiced" as "invoiced" | "paid" }),
  invariants: { valid: ({ s }) => s.status === "invoiced" || s.status === "paid" },
  transitions: (t) => ({
    markPaid: t.on({ from: ["invoiced"], to: "paid", apply: ({ s }) => ({ ...s }) }),
  }),
});
`,
        "utf8",
      );

      fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "src/seed.ts"),
        `export async function seed(db: any, schema: any) {
  await db.insert(schema.milestones).values({ status: "invoiced" });
}
`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(tmpDir, "src/service.ts"),
        `import { MilestoneFlow } from "../milestones.flow.js";
export async function settle(db: any, schema: any, okPath: boolean) {
  // Non-protected column update should be ignored
  await db.update(schema.milestones).set({ notes: "touched" }).where("id=1");

  // Verified transition via tryStep dataflow
  const msStep = MilestoneFlow.tryStep(MilestoneFlow.init(), "markPaid");
  if (msStep.ok) {
    await db.update(schema.milestones).set({ status: msStep.next.s.status }).where("id=1");
  }

  // Verified transition via bindStore.save
  const store = MilestoneFlow.bindStore({
    load: () => ({ s: { status: "invoiced" as const } }),
    save: (_id, next) => db.update(schema.milestones).set({ status: next.s.status }),
  });

  // Explicit opt-out
  // @invar-verified
  await db.update(schema.milestones).set({ status: "invoiced" }).where("id=2");

  // REAL BYPASS: raw status mutation outside any verified transition!
  if (!okPath) {
    await db.update(schema.milestones).set({ status: "paid" }).where("id=1");
  }
  return store;
}
`,
        "utf8",
      );

      const report = checkBypasses({ cwd: tmpDir, flowFiles: [flowFile] });
      assert.equal(report.ok, false);
      assert.equal(report.bypasses, 1);
      assert.equal(report.verifiedSites, 4); // seed.ts + tryStep + bindStore.save + @invar-verified
      const bypass = report.items.find((i) => i.status === "bypass");
      assert.equal(bypass?.relPath, "src/service.ts");
      assert.equal(bypass?.enclosingFunction, "settle");
      assert.deepEqual(bypass?.touchedColumns, ["status"]);
      assert.ok(report.wiredCalls.some((w) => w.flowName === "MilestoneFlow" && w.transition === "markPaid"));

      // CLI `verify --check-bypasses --sarif` exits 1 and emits invar/unguarded-write-bypass SARIF
      const sarifPath = path.join(tmpDir, "report.sarif");
      let exitedNonZero = false;
      try {
        execFileSync(
          process.execPath,
          [cliPath, "verify", flowFile, "--check-bypasses", "--cwd", tmpDir, "--sarif", sarifPath],
          { encoding: "utf8", stdio: "pipe" },
        );
      } catch {
        exitedNonZero = true;
      }
      assert.equal(exitedNonZero, true);
      const sarif = JSON.parse(fs.readFileSync(sarifPath, "utf8"));
      assert.ok(sarif.runs[0].results.some((r: any) => r.ruleId === "invar/unguarded-write-bypass"));

      // MCP `invar_check_bypasses` returns the exact bypass over stdio
      const mcpRes = await new Promise<any>((resolve, reject) => {
        const proc = spawn(process.execPath, [cliPath, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
        let buf = "";
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (chunk: string) => {
          buf += chunk;
          for (const line of buf.split("\n")) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line);
            if (msg.id === 2) {
              proc.kill();
              resolve(JSON.parse(msg.result.content[0].text));
            }
          }
        });
        proc.on("error", reject);
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
        proc.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "invar_check_bypasses", arguments: { cwd: tmpDir, files: [flowFile] } },
          }) + "\n",
        );
      });
      assert.equal(mcpRes.ok, false);
      assert.equal(mcpRes.bypasses, 1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
