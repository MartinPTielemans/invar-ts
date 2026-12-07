import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { QuitsSettlementFlow } from "../examples/quits-settlement.flow.ts";
import { ApplicoCheckoutFixed } from "../examples/applico-checkout.fixed.flow.ts";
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

/** Deterministic PRNG (Mulberry32) so differential fuzz tests are reproducible. */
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

function randInt(rng: () => number, min: number, max: number): number {
  return Math.floor(rng() * (max - min + 1)) + min;
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rng() * arr.length)];
}

describe("invar-ts trustworthiness (replay, differential fuzzing, SMT-LIB2)", () => {
  it("automatically replays counterexamples against the real JS runtime", async () => {
    const [buggy] = await verifyFlowFiles([
      path.join(root, "examples/applico-checkout.buggy.flow.ts"),
    ]);
    const violated = buggy.results.find((r) => r.name === "atMostOneLiveStripeSub");
    assert.equal(violated?.status, "violated");
    assert.equal(violated?.replay?.status, "confirmed");
  });

  it("differential fuzz: JS runtime === Z3 across 100 random Quits states, derived fields, and transitions", async () => {
    const rng = makeRng(0xdecafbad);
    const statuses = ["sent", "paid", "credited"] as const;
    const actions = [
      "allocateReceipt",
      "issueCreditNote",
      "refundReceipt",
      "reverseAllocation",
      "reverseReceipt",
    ] as const;

    const cases: StepEvalCase[] = [];
    for (let i = 0; i < 100; i++) {
      const invoiceTotal = randInt(rng, 1, 500);
      const receiptGross = randInt(rng, 1, 500);
      const action = pick(rng, actions);
      const amount = randInt(rng, -20, 600);
      cases.push({
        params: { invoiceTotal, receiptGross },
        snapshot: {
          s: {
            status: pick(rng, statuses),
            amountPaid: randInt(rng, -5, 550),
            amountCredited: randInt(rng, -5, 550),
            receiptAllocated: randInt(rng, -5, 550),
            receiptRefunded: randInt(rng, -5, 550),
            receiptReversed: rng() < 0.25,
          },
        },
        action,
        args: action === "reverseReceipt" ? undefined : { amount },
      });
    }

    const z3Results = await evaluateCasesInZ3(
      path.join(root, "examples/quits-settlement.flow.ts"),
      cases,
    );

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const z = z3Results[i];
      const inst = {
        s: { ...c.snapshot.s } as any,
        p: { ...c.params } as any,
        actors: {} as any,
      };

      const opts = c.args ? ({ args: c.args } as any) : undefined;
      const jsEnabled = opts
        ? QuitsSettlementFlow.can(inst, c.action as any, opts)
        : QuitsSettlementFlow.can(inst, c.action as any);

      assert.equal(
        jsEnabled,
        z.enabled,
        `Case #${i} (${c.action}) enabled mismatch: JS=${jsEnabled} vs Z3=${z.enabled}`,
      );

      if (jsEnabled) {
        const jsNext = opts
          ? QuitsSettlementFlow.stepUnchecked(inst, c.action as any, opts)
          : QuitsSettlementFlow.stepUnchecked(inst, c.action as any);
        assert.deepEqual(
          jsNext.s,
          z.nextSnapshot?.s,
          `Case #${i} (${c.action}) post-state mismatch`,
        );
      }

      const jsInv = QuitsSettlementFlow.checkInvariants(inst);
      const jsViolated = new Set(jsInv.ok ? [] : jsInv.violated);
      for (const [invName, z3Holds] of Object.entries(z.invariants)) {
        const jsHolds = !jsViolated.has(invName as any);
        assert.equal(
          jsHolds,
          z3Holds,
          `Case #${i} invariant "${invName}" mismatch: JS=${jsHolds} vs Z3=${z3Holds}`,
        );
      }
    }
  });

  it("differential fuzz: JS runtime === Z3 across 100 random multi-actor Applico states & transitions", async () => {
    const rng = makeRng(0x12345678);
    const statuses = ["idle", "has_sub"] as const;
    const actions = [
      "createSetup",
      "startProcessing",
      "stripeCreateSub",
      "completeSucceeded",
      "markFailed",
      "webhookSyncActive",
    ] as const;

    const cases: StepEvalCase[] = [];
    for (let i = 0; i < 100; i++) {
      const action = pick(rng, actions);
      const actorIndex = action === "webhookSyncActive" ? undefined : randInt(rng, 0, 1);
      cases.push({
        params: {},
        snapshot: {
          s: {
            status: pick(rng, statuses),
            localSubStatus: randInt(rng, 0, 2),
            stripeLiveSubs: randInt(rng, 0, 2),
          },
          actors: {
            session: [
              { stage: randInt(rng, 0, 4), createdInStripe: rng() < 0.5 },
              { stage: randInt(rng, 0, 4), createdInStripe: rng() < 0.5 },
            ],
          },
        },
        action,
        actorIndex,
      });
    }

    const z3Results = await evaluateCasesInZ3(
      path.join(root, "examples/applico-checkout.fixed.flow.ts"),
      cases,
    );

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      const z = z3Results[i];
      const inst = {
        s: { ...c.snapshot.s } as any,
        p: {} as any,
        actors: {
          session: c.snapshot.actors!.session.map((a) => ({ ...a })),
        } as any,
      };

      const opts = c.actorIndex !== undefined ? ({ actorIndex: c.actorIndex } as any) : undefined;
      const jsEnabled = opts
        ? ApplicoCheckoutFixed.can(inst, c.action as any, opts)
        : ApplicoCheckoutFixed.can(inst, c.action as any);

      assert.equal(
        jsEnabled,
        z.enabled,
        `Applico case #${i} (${c.action}) enabled mismatch: JS=${jsEnabled} vs Z3=${z.enabled}`,
      );

      if (jsEnabled) {
        const jsNext = opts
          ? ApplicoCheckoutFixed.stepUnchecked(inst, c.action as any, opts)
          : ApplicoCheckoutFixed.stepUnchecked(inst, c.action as any);
        assert.deepEqual(jsNext.s, z.nextSnapshot?.s);
        assert.deepEqual(jsNext.actors, z.nextSnapshot?.actors);
      }

      const jsInv = ApplicoCheckoutFixed.checkInvariants(inst);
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
          path.join(root, "examples/quits-settlement.flow.ts"),
          path.join(root, "examples/applico-checkout.fixed.flow.ts"),
        ],
        { emitSmtDir: tmpDir, checkReachability: false },
      );

      const allFiles = reports.flatMap((r) => r.smtFiles ?? []);
      assert.ok(allFiles.length >= 40, `Expected >=40 SMT-LIB2 files, got ${allFiles.length}`);

      // Verify well-formed SMT-LIB2 headers & footers
      for (const f of allFiles) {
        const text = fs.readFileSync(f, "utf8");
        assert.ok(text.includes("(set-logic QF_NIA)"), `${f} missing set-logic`);
        assert.ok(text.trimEnd().endsWith("(check-sat)"), `${f} missing check-sat`);
      }

      // If native `z3` binary is available on PATH, independently verify EVERY emitted .smt2 file!
      let hasNativeZ3 = false;
      try {
        execFileSync("z3", ["--version"], { stdio: "ignore" });
        hasNativeZ3 = true;
      } catch {
        hasNativeZ3 = false;
      }

      if (hasNativeZ3) {
        // Cross-check ALL emitted .smt2 files in one independent external native `z3 -in` process
        const combined = allFiles
          .map((f) => `(reset)\n${fs.readFileSync(f, "utf8")}`)
          .join("\n");
        const lines = execFileSync("z3", ["-in"], {
          input: combined,
          encoding: "utf8",
        })
          .trim()
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        assert.equal(lines.length, allFiles.length);
        for (let i = 0; i < allFiles.length; i++) {
          assert.equal(
            lines[i],
            "unsat",
            `Independent native z3 disagreed on ${path.basename(allFiles[i])}: ${lines[i]}`,
          );
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
