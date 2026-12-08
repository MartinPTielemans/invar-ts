import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { defineFlow } from "invar-ts";
import { checkSourceAnchors, computeAnchorHash, fuzzAgainstImpl, replayAgainstImpl } from "invar-ts/test";
import { shutdownZ3, verifyFlowSource } from "invar-ts/verifier";

describe("invar-ts v0.6.0 — Spacer CHC/PDR fallback, model-to-code conformance bridge, & source anchors", () => {
  after(async () => {
    await shutdownZ3();
  });

  test("Z3 Spacer (CHC/PDR) synthesizes arbitrary linear inductive invariants when Houdini stalls", async () => {
    const weightedSrc = `
      import { defineFlow } from "invar-ts";
      export const WeightedCreditsFlow = defineFlow({
        name: "WeightedCreditsFlow",
        states: ["active"] as const,
        initial: () => ({ a: 0, b: 0, credits: 0, bad: false }),
        invariants: {
          neverBad: ({ s }) => !s.bad,
        },
        transitions: (t) => ({
          addA: t.on({ from: "active", apply: ({ s }) => ({ ...s, a: s.a + 1, credits: s.credits + 2 }) }),
          addB: t.on({ from: "active", apply: ({ s }) => ({ ...s, b: s.b + 1, credits: s.credits + 3 }) }),
          check: t.on({ from: "active", apply: ({ s }) => ({ ...s, bad: s.bad || s.credits !== 2 * s.a + 3 * s.b }) }),
        }),
      });
    `;
    // Without Spacer, Houdini's fixed templates do not cover 2*a + 3*b === credits
    const [withoutSpacer] = await verifyFlowSource(weightedSrc, "weighted.flow.ts", {
      replay: false,
      kInduction: 1,
      spacer: false,
    });
    assert.equal(withoutSpacer.results[0].status, "not_inductive");

    // With Spacer enabled (default on native Z3), Z3 synthesizes the exact linear invariant automatically
    const [withSpacer] = await verifyFlowSource(weightedSrc, "weighted.flow.ts", {
      replay: false,
      kInduction: 1,
      spacer: true,
    });
    if (withSpacer.solver === "native-z3") {
      assert.equal(withSpacer.results[0].status, "proven");
      assert.equal(withSpacer.results[0].proofMethod, "spacer-pdr");
    }
  });

  test("Z3 Spacer detects deep violations beyond maxDepth and extracts the full counterexample", async () => {
    const deepBugSrc = `
      import { defineFlow } from "invar-ts";
      export const DeepViolationFlow = defineFlow({
        name: "DeepViolationFlow",
        states: ["active"] as const,
        initial: () => ({ step: 0, leaked: false }),
        invariants: { neverLeaked: ({ s }) => !s.leaked },
        transitions: (t) => ({
          inc: t.on({ from: "active", guard: ({ s }) => s.step < 9, apply: ({ s }) => ({ ...s, step: s.step + 1 }) }),
          boom: t.on({ from: "active", guard: ({ s }) => s.step === 9, apply: ({ s }) => ({ ...s, leaked: true }) }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(deepBugSrc, "deep-bug.flow.ts", {
      maxDepth: 4,
      kInduction: 2,
      replay: false,
      checkReachability: false,
    });
    if (rep.solver === "native-z3") {
      assert.equal(rep.results[0].status, "violated");
      assert.equal(rep.results[0].trace?.steps.length, 10);
    }
  });

  test("replayAgainstImpl verifies Z3 counterexamples against real TS code and detects guard/state drift", async () => {
    const WalletFlow = defineFlow({
      name: "WalletFlow",
      states: ["open"] as const,
      params: { limit: { type: "int", min: 2, max: 5 } },
      initial: () => ({ balance: 0 }),
      invariants: { withinLimit: ({ s, p }) => s.balance <= p.limit },
      transitions: (t) => ({
        deposit: t.on({
          from: "open",
          args: { amt: { type: "int", min: 1, max: 3 } },
          // Deliberate buggy guard: allows deposit whenever balance < limit, overshooting limit!
          guard: ({ s, p }) => s.balance < p.limit,
          apply: ({ s, args }) => ({ ...s, balance: s.balance + args.amt }),
        }),
      }),
    });

    const src = `
      import { defineFlow } from "invar-ts";
      export const WalletFlow = defineFlow({
        name: "WalletFlow",
        states: ["open"] as const,
        params: { limit: { type: "int", min: 2, max: 5 } },
        initial: () => ({ balance: 0 }),
        invariants: { withinLimit: ({ s, p }) => s.balance <= p.limit },
        transitions: (t) => ({
          deposit: t.on({
            from: "open",
            args: { amt: { type: "int", min: 1, max: 3 } },
            guard: ({ s, p }) => s.balance < p.limit,
            apply: ({ s, args }) => ({ ...s, balance: s.balance + args.amt }),
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "wallet.flow.ts", { replay: false });
    assert.equal(rep.results[0].status, "violated");
    const trace = rep.results[0].trace!;

    // 1. Buggy real implementation reproduces the exact Z3 violation
    const buggyRes = await replayAgainstImpl(WalletFlow, trace, {
      setup: (p) => ({ limit: p.limit, balance: 0 }),
      observe: (ctx) => ({ status: "open" as const, balance: ctx.balance }),
      actions: {
        deposit: (ctx, { args }) => {
          if (ctx.balance >= ctx.limit) throw new Error("full");
          ctx.balance += Number(args?.amt ?? 0);
        },
      },
    });
    assert.equal(buggyRes.ok, true);
    assert.equal(buggyRes.reproducedViolation, true);
    assert.deepEqual(buggyRes.violatedInvariants, ["withinLimit"]);

    // 2. Fixed real implementation rejects the overshoot -> model guard mismatch caught immediately
    const fixedRes = await replayAgainstImpl(WalletFlow, trace, {
      setup: (p) => ({ limit: p.limit, balance: 0 }),
      observe: (ctx) => ({ status: "open" as const, balance: ctx.balance }),
      actions: {
        deposit: (ctx, { args }) => {
          const amt = Number(args?.amt ?? 0);
          if (ctx.balance + amt > ctx.limit) throw new Error("exceeds limit");
          ctx.balance += amt;
        },
      },
    });
    assert.equal(fixedRes.ok, false);
    assert.equal(fixedRes.error?.kind, "expected_rejection_but_allowed");

    // 3. Drifting real implementation (wrong arithmetic) -> state_drift caught immediately
    const driftRes = await replayAgainstImpl(WalletFlow, trace, {
      setup: (p) => ({ limit: p.limit, balance: 0 }),
      observe: (ctx) => ({ status: "open" as const, balance: ctx.balance }),
      actions: {
        deposit: (ctx, { args }) => {
          ctx.balance += Number(args?.amt ?? 0) + 1;
        },
      },
    });
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.error?.kind, "state_drift");
  });

  test("fuzzAgainstImpl validates bidirectional guard parity and catches injected implementation bugs", async () => {
    const SafeLedger = defineFlow({
      name: "SafeLedger",
      states: ["open", "closed"] as const,
      params: { cap: { type: "int", min: 3, max: 6 } },
      initial: () => ({ status: "open" as "open" | "closed", total: 0 }),
      invariants: { withinCap: ({ s, p }) => s.total <= p.cap },
      transitions: (t) => ({
        add: t.on({
          from: "open",
          args: { n: { type: "int", min: 1, max: 3 } },
          guard: ({ s, p, args }) => s.total + args.n <= p.cap,
          apply: ({ s, args }) => ({ ...s, total: s.total + args.n }),
        }),
        close: t.on({
          from: "open",
          to: "closed",
          apply: ({ s }) => ({ ...s }),
        }),
      }),
    });

    const okFuzz = await fuzzAgainstImpl(
      SafeLedger,
      {
        setup: (p) => ({ status: "open" as "open" | "closed", cap: p.cap, total: 0 }),
        observe: (ctx) => ({ status: ctx.status, total: ctx.total }),
        actions: {
          add: (ctx, { args }) => {
            const n = Number(args?.n ?? 0);
            if (ctx.status !== "open" || ctx.total + n > ctx.cap) return false;
            ctx.total += n;
          },
          close: (ctx) => {
            if (ctx.status !== "open") return false;
            ctx.status = "closed";
          },
        },
      },
      { seed: 42, traces: 15, maxSteps: 12 },
    );
    assert.equal(okFuzz.ok, true);
    assert.equal(okFuzz.tracesRun, 15);
    assert.ok(okFuzz.rejectionsChecked > 0);

    // Off-by-one bug in real impl: allows add after close -> unexpected_transition caught!
    const badFuzz = await fuzzAgainstImpl(
      SafeLedger,
      {
        setup: (p) => ({ status: "open" as "open" | "closed", cap: p.cap, total: 0 }),
        observe: (ctx) => ({ status: ctx.status, total: ctx.total }),
        actions: {
          add: (ctx, { args }) => {
            const n = Number(args?.n ?? 0);
            if (ctx.total + n > ctx.cap) return false; // forgot ctx.status === "open"!
            ctx.total += n;
          },
          close: (ctx) => {
            if (ctx.status !== "open") return false;
            ctx.status = "closed";
          },
        },
      },
      { seed: 42, traces: 15, maxSteps: 12 },
    );
    assert.equal(badFuzz.ok, false);
    assert.equal(badFuzz.error?.kind, "unexpected_transition");
  });

  test("source-anchor drift checking validates line ranges, symbols, sha256 hashes, and CLI check-anchors", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-anchors-"));
    try {
      const implFile = path.join(tmpDir, "service.ts");
      fs.writeFileSync(
        implFile,
        [
          "export function cancelOrder(id: string) {",
          "  if (!id) throw new Error('missing');",
          "  return true;",
          "}",
        ].join("\n"),
        "utf8",
      );
      const hash8 = computeAnchorHash(implFile, 1, 4).slice(0, 8);
      const flowFile = path.join(tmpDir, "cancel.flow.ts");
      fs.writeFileSync(
        flowFile,
        `import { defineFlow } from "invar-ts";
export const CancelFlow = defineFlow({
  name: "CancelFlow",
  source: "service.ts#L1-L4@sha256:${hash8}",
  states: ["open", "canceled"] as const,
  initial: () => ({ status: "open" as "open" | "canceled" }),
  invariants: { ok: () => true },
  transitions: (t) => ({
    cancel: t.on({ from: "open", to: "canceled", source: "service.ts#cancelOrder", apply: ({ s }) => ({ ...s }) }),
  }),
});
`,
        "utf8",
      );

      const clean = checkSourceAnchors([flowFile], { cwd: tmpDir });
      assert.equal(clean.ok, true);
      assert.equal(clean.checked, 2);
      assert.equal(clean.failed, 0);

      // CLI check-anchors exits 0 when clean
      const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");
      const out = execFileSync(process.execPath, [cliPath, "check-anchors", flowFile, "--cwd", tmpDir, "--json"], {
        encoding: "utf8",
      });
      assert.equal(JSON.parse(out).ok, true);

      // Mutate source file & rename symbol -> detects both hash_mismatch and missing_symbol!
      fs.writeFileSync(implFile, "export function abortOrder() {\n  return false;\n}\n", "utf8");
      const drifted = checkSourceAnchors([flowFile], { cwd: tmpDir });
      assert.equal(drifted.ok, false);
      assert.equal(drifted.failed, 2);
      assert.ok(drifted.items.some((x) => x.status === "hash_mismatch" || x.status === "line_out_of_range"));
      assert.ok(drifted.items.some((x) => x.status === "missing_symbol"));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
