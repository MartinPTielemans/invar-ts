import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { MedusaPaymentLedger } from "../examples/medusa-payment-ledger.flow.ts";
import { BullMqJobLease } from "../examples/bullmq-job-lease.flow.ts";
import {
  evaluateCasesInZ3,
  shutdownZ3,
  verifyFlowFiles,
  type StepEvalCase,
} from "invar-ts/verifier";

const root = path.resolve(import.meta.dirname, "..");
after(async () => {
  await shutdownZ3();
});

function makeRng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randInt = (rng: () => number, min: number, max: number) =>
  Math.floor(rng() * (max - min + 1)) + min;
const pick = <T>(rng: () => number, arr: readonly T[]) => arr[Math.floor(rng() * arr.length)];

describe("invar-ts trustworthiness (replay, differential fuzzing, SMT-LIB2)", () => {
  it("automatically replays counterexamples against the real JS runtime", async () => {
    const [buggy] = await verifyFlowFiles([
      path.join(root, "examples/medusa-concurrent-capture.buggy.flow.ts"),
    ]);
    const violated = buggy.results.find((r) => r.name === "capturedWithinAuthorized");
    assert.equal(violated?.status, "violated");
    assert.equal(violated?.replay?.status, "confirmed");
  });

  it("differential fuzz: JS runtime === Z3 across 100 random Medusa ledger states, derived fields, and transitions", async () => {
    const rng = makeRng(0xdecafbad);
    const statuses = ["authorized", "captured", "canceled"] as const;
    const actions = ["capturePayment", "refundPayment", "cancelPayment"] as const;

    const cases: StepEvalCase[] = [];
    for (let i = 0; i < 100; i++) {
      const action = pick(rng, actions);
      cases.push({
        params: { authorizedAmount: randInt(rng, 1, 500) },
        snapshot: {
          s: {
            status: pick(rng, statuses),
            capturedAmount: randInt(rng, -5, 550),
            refundedAmount: randInt(rng, -5, 550),
          },
        },
        action,
        args: action === "cancelPayment" ? undefined : { amount: randInt(rng, -20, 600) },
      });
    }

    const z3Results = await evaluateCasesInZ3(
      path.join(root, "examples/medusa-payment-ledger.flow.ts"),
      cases,
    );

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const z = z3Results[i];
      const inst = { s: { ...c.snapshot.s } as any, p: { ...c.params } as any, actors: {} as any };
      const opts = c.args ? ({ args: c.args } as any) : undefined;
      const jsEnabled = opts
        ? MedusaPaymentLedger.can(inst, c.action as any, opts)
        : MedusaPaymentLedger.can(inst, c.action as any);
      assert.equal(jsEnabled, z.enabled, `Case #${i} (${c.action}) enabled mismatch`);

      if (jsEnabled) {
        const jsNext = opts
          ? MedusaPaymentLedger.stepUnchecked(inst, c.action as any, opts)
          : MedusaPaymentLedger.stepUnchecked(inst, c.action as any);
        assert.deepEqual(jsNext.s, z.nextSnapshot?.s, `Case #${i} (${c.action}) post-state mismatch`);
      }

      const jsInv = MedusaPaymentLedger.checkInvariants(inst);
      const jsViolated = new Set(jsInv.ok ? [] : jsInv.violated);
      for (const [invName, z3Holds] of Object.entries(z.invariants)) {
        assert.equal(!jsViolated.has(invName as any), z3Holds, `Case #${i} invariant "${invName}" mismatch`);
      }
    }
  });

  it("differential fuzz: JS runtime === Z3 across 100 random multi-actor BullMQ lease states & transitions", async () => {
    const rng = makeRng(0x12345678);
    const statuses = ["waiting", "active", "completed", "failed"] as const;
    const actions = ["claimJob", "completeJob", "stallAndRequeue", "failPermanently"] as const;

    const cases: StepEvalCase[] = [];
    for (let i = 0; i < 100; i++) {
      const action = pick(rng, actions);
      const actorIndex = action === "claimJob" || action === "completeJob" ? randInt(rng, 0, 1) : undefined;
      cases.push({
        params: { maxAttempts: randInt(rng, 1, 5) },
        snapshot: {
          s: {
            status: pick(rng, statuses),
            attempts: randInt(rng, 0, 6),
            currentToken: randInt(rng, 0, 4),
            completions: randInt(rng, 0, 2),
          },
          actors: {
            worker: [
              { holding: rng() < 0.5, token: randInt(rng, 0, 4) },
              { holding: rng() < 0.5, token: randInt(rng, 0, 4) },
            ],
          },
        },
        action,
        actorIndex,
      });
    }

    const z3Results = await evaluateCasesInZ3(
      path.join(root, "examples/bullmq-job-lease.flow.ts"),
      cases,
    );

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const z = z3Results[i];
      const inst = {
        s: { ...c.snapshot.s } as any,
        p: { ...c.params } as any,
        actors: { worker: c.snapshot.actors!.worker.map((a) => ({ ...a })) } as any,
      };
      const opts = c.actorIndex !== undefined ? ({ actorIndex: c.actorIndex } as any) : undefined;
      const jsEnabled = opts
        ? BullMqJobLease.can(inst, c.action as any, opts)
        : BullMqJobLease.can(inst, c.action as any);
      assert.equal(jsEnabled, z.enabled, `BullMQ case #${i} (${c.action}) enabled mismatch`);

      if (jsEnabled) {
        const jsNext = opts
          ? BullMqJobLease.stepUnchecked(inst, c.action as any, opts)
          : BullMqJobLease.stepUnchecked(inst, c.action as any);
        assert.deepEqual(jsNext.s, z.nextSnapshot?.s);
        assert.deepEqual(jsNext.actors, z.nextSnapshot?.actors);
      }

      const jsInv = BullMqJobLease.checkInvariants(inst);
      const jsViolated = new Set(jsInv.ok ? [] : jsInv.violated);
      for (const [invName, z3Holds] of Object.entries(z.invariants)) {
        assert.equal(!jsViolated.has(invName as any), z3Holds);
      }
    }
  });

  it("exports valid SMT-LIB2 proof obligations and cross-checks them with external solver if present", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-smt-"));
    try {
      const reports = await verifyFlowFiles(
        [
          path.join(root, "examples/medusa-payment-ledger.flow.ts"),
          path.join(root, "examples/medusa-concurrent-capture.fixed.flow.ts"),
        ],
        { emitSmtDir: tmpDir, checkReachability: false },
      );

      const allFiles = reports.flatMap((r) => r.smtFiles ?? []);
      assert.ok(allFiles.length >= 30, `Expected >=30 SMT-LIB2 files, got ${allFiles.length}`);

      for (const f of allFiles) {
        const text = fs.readFileSync(f, "utf8");
        assert.ok(text.includes("(set-logic QF_NIA)"), `${f} missing set-logic`);
        assert.ok(text.trimEnd().endsWith("(check-sat)"), `${f} missing check-sat`);
      }

      let hasNativeZ3 = false;
      try {
        execFileSync("z3", ["--version"], { stdio: "ignore" });
        hasNativeZ3 = true;
      } catch {
        hasNativeZ3 = false;
      }

      if (hasNativeZ3) {
        const combined = allFiles.map((f) => `(reset)\n${fs.readFileSync(f, "utf8")}`).join("\n");
        const lines = execFileSync("z3", ["-in"], { input: combined, encoding: "utf8" })
          .trim()
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        assert.equal(lines.length, allFiles.length);
        for (let i = 0; i < allFiles.length; i++) {
          assert.equal(lines[i], "unsat", `Independent native z3 disagreed on ${path.basename(allFiles[i])}: ${lines[i]}`);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
