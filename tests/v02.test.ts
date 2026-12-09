import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as path from "node:path";
import * as readline from "node:readline";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { defineFlow } from "invar-ts";
import { replayTraceAgainstFlow, shutdownZ3, verifyFlowSource } from "invar-ts/verifier";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("invar-ts v0.2: k-induction, bounded collections, and MCP server", () => {
  after(async () => {
    await shutdownZ3();
  });

  it("proves non-1-inductive invariants automatically via k-induction", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const TwoPhaseFlow = defineFlow({
        name: "Two-Phase Arming",
        states: ["idle", "armed", "fired"] as const,
        initial: { status: "idle" as "idle" | "armed" | "fired", ticks: 0, safe: true as boolean },
        invariants: {
          alwaysSafe: ({ s }) => s.safe === true,
        },
        transitions: (t) => ({
          arm: t.on({ from: ["idle"], to: "armed", apply: ({ s }) => ({ ...s, ticks: 1 }) }),
          fire: t.on({ from: ["armed"], to: "fired", apply: ({ s }) => ({ ...s, safe: s.ticks === 1 }) }),
        }),
      });
    `;

    // Without k-induction (k=1) or Spacer, it cannot close without a helper invariant
    const [r1] = await verifyFlowSource(src, "two-phase.flow.ts", { kInduction: 1, spacer: false });
    assert.equal(r1.results[0].status, "not_inductive");
    assert.ok(r1.results[0].repairHint?.includes("k-induction"));

    // With default k-induction (k<=3), Z3 proves it at k=2 automatically
    const [r2] = await verifyFlowSource(src, "two-phase.flow.ts", { kInduction: 3 });
    assert.equal(r2.results[0].status, "proven");
    assert.equal(r2.results[0].proofMethod, "k-induction");
    assert.equal(r2.results[0].kInductionDepth, 2);
  });

  it("proves and catches bugs over bounded collections using .reduce(), .length, and indexing", async () => {
    const validSrc = `
      import { defineFlow } from "invar-ts";
      export const SplitBudgetFlow = defineFlow({
        name: "Split Budget Ledger",
        states: ["open"] as const,
        params: { budget: { min: 1 } },
        actors: { lines: { count: 3, initial: { amount: 0 } } },
        initial: { status: "open" as const },
        derived: {
          allocated: ({ actors }) => actors.lines.reduce((acc, item) => acc + item.amount, 0),
        },
        invariants: {
          withinBudget: ({ d, p }) => d.allocated <= p.budget,
          nonNegativeLines: ({ actors }) => actors.lines.every((l) => l.amount >= 0),
          firstSlotNonNeg: ({ actors }) => actors.lines[0].amount >= 0 && actors.lines.length === 3,
        },
        transitions: (t) => ({
          allocate: t.on({
            from: ["open"],
            actor: "lines",
            args: { delta: "int" },
            guard: ({ d, p, args }) => args.delta > 0 && d.allocated + args.delta <= p.budget,
            apply: ({ s }) => ({ ...s }),
            applyActor: ({ actor, args }) => ({ ...actor, amount: actor.amount + args.delta }),
          }),
        }),
      });
    `;

    const [okReport] = await verifyFlowSource(validSrc, "split-budget.flow.ts");
    assert.equal(okReport.results.every((r) => r.status === "proven"), true);
    assert.equal(okReport.reachability.every((r) => r.reachable), true);

    // Buggy version: guard forgets to check d.allocated + args.delta <= p.budget
    const buggySrc = validSrc.replace("d.allocated + args.delta <= p.budget", "args.delta <= p.budget");
    const [bugReport] = await verifyFlowSource(buggySrc, "split-budget-buggy.flow.ts");
    const violated = bugReport.results.find((r) => r.name === "withinBudget");
    assert.equal(violated?.status, "violated");
    assert.ok(violated?.trace && violated.trace.steps.length === 2);
    assert.ok(violated?.repairHint?.includes("allocate"));

    // Confirm trace replays cleanly through real JS runtime
    const runtimeFlow = defineFlow({
      name: "Split Budget Ledger",
      states: ["open"] as const,
      params: { budget: { min: 1 } },
      actors: { lines: { count: 3, initial: { amount: 0 } } },
      initial: { status: "open" as const },
      derived: { allocated: ({ actors }) => actors.lines.reduce((acc, item) => acc + item.amount, 0) },
      invariants: { withinBudget: ({ d, p }) => d.allocated <= p.budget },
      transitions: (t) => ({
        allocate: t.on({
          from: ["open"],
          actor: "lines",
          args: { delta: "int" },
          guard: ({ p, args }) => args.delta > 0 && args.delta <= p.budget,
          apply: ({ s }) => ({ ...s }),
          applyActor: ({ actor, args }) => ({ ...actor, amount: actor.amount + args.delta }),
        }),
      }),
    });
    const replay = replayTraceAgainstFlow(runtimeFlow, "withinBudget", violated!.trace!);
    assert.equal(replay.status, "confirmed");
  });

  it("serves invar_list_flows, invar_verify, and invar_diff over stdio MCP", async () => {
    const cli = path.join(ROOT, "dist", "cli.js");
    const child = spawn(process.execPath, [cli, "mcp"], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
    const rl = readline.createInterface({ input: child.stdout });
    const lines: string[] = [];
    const waiters: Array<(line: string) => void> = [];
    rl.on("line", (line) => {
      const w = waiters.shift();
      if (w) w(line);
      else lines.push(line);
    });

    const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      const raw = lines.length > 0 ? lines.shift()! : await new Promise<string>((res) => waiters.push(res));
      return JSON.parse(raw);
    };

    try {
      const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
      assert.equal(init.result.serverInfo.name, "invar-ts");

      const list = await rpc(2, "tools/list");
      assert.deepEqual(
        list.result.tools.map((t: any) => t.name),
        ["invar_verify", "invar_diff", "invar_list_flows", "invar_generate_test", "invar_check_bypasses", "invar_status", "invar_rules", "invar_infer"],
      );

      const discovered = await rpc(3, "tools/call", { name: "invar_list_flows", arguments: { cwd: path.join(ROOT, "examples") } });
      const discPayload = JSON.parse(discovered.result.content[0].text);
      assert.equal(discPayload.ok, true);
      assert.ok(discPayload.count >= 3);

      const verified = await rpc(4, "tools/call", {
        name: "invar_verify",
        arguments: { files: ["examples/medusa-payment-ledger.flow.ts"] },
      });
      const verPayload = JSON.parse(verified.result.content[0].text);
      assert.equal(verPayload.ok, true);
      assert.equal(verPayload.reports[0].results.every((r: any) => r.status === "proven"), true);

      const diffed = await rpc(5, "tools/call", {
        name: "invar_diff",
        arguments: {
          baseSource: `export const F = defineFlow({ name: "F", states: ["a"] as const, initial: { status: "a" as const, x: 0 }, invariants: { nonNeg: ({ s }) => s.x >= 0 }, transitions: { inc: { from: ["a"], apply: ({ s }) => ({ ...s, x: s.x + 1 }) } } });`,
          headSource: `export const F = defineFlow({ name: "F", states: ["a"] as const, initial: { status: "a" as const, x: 0 }, invariants: { nonNeg: ({ s }) => s.x >= -1 }, transitions: { inc: { from: ["a"], apply: ({ s }) => ({ ...s, x: s.x + 1 }) } } });`,
        },
      });
      const diffPayload = JSON.parse(diffed.result.content[0].text);
      assert.equal(diffPayload.ok, false);
      assert.equal(diffPayload.diffs[0].entries.some((e: any) => e.status === "weakened"), true);
    } finally {
      child.stdin.end();
      rl.close();
      child.kill();
    }
  });
});
