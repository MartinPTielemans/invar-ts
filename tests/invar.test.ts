import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { MedusaPaymentLedger } from "../examples/medusa-payment-ledger.flow.ts";
import { MedusaConcurrentCaptureFixed } from "../examples/medusa-concurrent-capture.fixed.flow.ts";
import { diffFlowSources, shutdownZ3, verifyFlowFiles } from "invar-ts/verifier";

const root = path.resolve(import.meta.dirname, "..");
after(async () => {
  await shutdownZ3();
});

describe("invar-ts runtime", () => {
  it("executes MedusaPaymentLedger with derived fields and strict args", () => {
    let inst = MedusaPaymentLedger.init({ authorizedAmount: 49900 });
    assert.equal(MedusaPaymentLedger.derive(inst).remainingToCapture, 49900);
    assert.equal(MedusaPaymentLedger.derive(inst).refundable, 0);

    inst = MedusaPaymentLedger.step(inst, "capturePayment", { args: { amount: 49900 } });
    assert.equal(inst.s.status, "captured");
    assert.equal(MedusaPaymentLedger.derive(inst).remainingToCapture, 0);
    assert.equal(MedusaPaymentLedger.derive(inst).refundable, 49900);

    inst = MedusaPaymentLedger.step(inst, "refundPayment", { args: { amount: 49900 } });
    assert.equal(MedusaPaymentLedger.derive(inst).refundable, 0);
    assert.equal(MedusaPaymentLedger.can(inst, "refundPayment", { args: { amount: 1 } }), false);
    assert.throws(() => MedusaPaymentLedger.step(inst, "refundPayment", { args: { amount: 1 } }));
  });

  it("enforces param bounds on init()", () => {
    assert.throws(() => MedusaPaymentLedger.init({ authorizedAmount: 0 }));
  });

  it("executes multi-actor MedusaConcurrentCaptureFixed and serializes worker#1", () => {
    let inst = MedusaConcurrentCaptureFixed.init({ authorizedAmount: 1000 });
    inst = MedusaConcurrentCaptureFixed.step(inst, "lockAndValidateCapture", { actorIndex: 0, args: { amount: 600 } });
    assert.equal(
      MedusaConcurrentCaptureFixed.can(inst, "lockAndValidateCapture", { actorIndex: 1, args: { amount: 600 } }),
      false,
    );

    inst = MedusaConcurrentCaptureFixed.step(inst, "commitCaptureAndUnlock", { actorIndex: 0 });
    assert.equal(inst.s.capturedAmount, 600);
    assert.equal(
      MedusaConcurrentCaptureFixed.can(inst, "lockAndValidateCapture", { actorIndex: 1, args: { amount: 600 } }),
      false,
    );
    assert.equal(
      MedusaConcurrentCaptureFixed.can(inst, "lockAndValidateCapture", { actorIndex: 1, args: { amount: 400 } }),
      true,
    );
  });
});

describe("invar-ts Z3 verifier", () => {
  it("proves Medusa payment ledger and BullMQ job lease across all symbolic params with zero dead transitions", async () => {
    const [medusa, bullmq] = await verifyFlowFiles([
      path.join(root, "examples/medusa-payment-ledger.flow.ts"),
      path.join(root, "examples/bullmq-job-lease.flow.ts"),
    ]);
    assert.equal(medusa.paramCount, 1);
    assert.equal(medusa.derivedCount, 2);
    assert.ok(medusa.results.every((r) => r.status === "proven"));
    assert.ok(medusa.reachability.every((r) => r.reachable));

    assert.ok(bullmq.results.every((r) => r.status === "proven"));
    assert.ok(bullmq.reachability.every((r) => r.reachable));
  });

  it("catches concurrent over-capture race in Medusa buggy flow and proves the FOR UPDATE fix", async () => {
    const [buggy, fixed] = await verifyFlowFiles([
      path.join(root, "examples/medusa-concurrent-capture.buggy.flow.ts"),
      path.join(root, "examples/medusa-concurrent-capture.fixed.flow.ts"),
    ]);

    const violated = buggy.results.find((r) => r.name === "capturedWithinAuthorized");
    assert.equal(violated?.status, "violated");
    assert.ok(violated?.trace && violated.trace.steps.length >= 2);
    const lastState = violated!.trace!.steps.at(-1)!.snapshot.s;
    assert.ok(Number(lastState.capturedAmount) > Number(violated!.trace!.params.authorizedAmount));

    assert.ok(fixed.results.every((r) => r.status === "proven"));
    assert.ok(fixed.reachability.every((r) => r.reachable));
  });

  it("detects weakened, equivalent, strengthened, added, and removed invariants in semantic diff", async () => {
    const baseSrc = `
      import { defineFlow } from "invar-ts";
      export const F = defineFlow({
        name: "F",
        states: ["open"] as const,
        params: { limit: { min: 1 } },
        initial: { status: "open" as "open", used: 0 },
        invariants: {
          withinLimit: ({ s, p }) => s.used <= p.limit,
          nonNeg: ({ s }) => s.used >= 0,
          tightenMe: ({ s }) => s.used <= 10,
          removedRule: ({ s }) => s.used <= 100,
        },
        transitions: (t) => ({
          noop: t.on({ from: ["open"], apply: ({ s }) => ({ ...s }) }),
        }),
      });
    `;
    const headSrc = `
      import { defineFlow } from "invar-ts";
      export const F = defineFlow({
        name: "F",
        states: ["open"] as const,
        params: { limit: { min: 1 } },
        initial: { status: "open" as "open", used: 0 },
        invariants: {
          withinLimit: ({ s, p }) => s.used <= p.limit + 1,
          nonNeg: ({ s }) => 0 <= s.used,
          tightenMe: ({ s }) => s.used <= 5,
          addedRule: ({ s }) => s.used <= 50,
        },
        transitions: (t) => ({
          noop: t.on({ from: ["open"], apply: ({ s }) => ({ ...s }) }),
        }),
      });
    `;

    const diff = await diffFlowSources(
      { source: baseSrc, label: "base" },
      { source: headSrc, label: "head" },
    );
    const byName = new Map(diff.entries.map((e) => [e.name, e]));
    assert.equal(byName.get("withinLimit")?.status, "weakened");
    assert.ok(byName.get("withinLimit")?.weakeningWitness);
    assert.equal(byName.get("nonNeg")?.status, "equivalent");
    assert.equal(byName.get("tightenMe")?.status, "strengthened");
    assert.equal(byName.get("removedRule")?.status, "removed");
    assert.equal(byName.get("addedRule")?.status, "added");
  });

  it("outputs valid JSON from built CLI", () => {
    const out = execFileSync(
      "node",
      [
        path.join(root, "dist/cli.js"),
        "verify",
        "--json",
        path.join(root, "examples/medusa-payment-ledger.flow.ts"),
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(out);
    assert.equal(Array.isArray(parsed), true);
    assert.equal(parsed[0].results.every((r: any) => r.status === "proven"), true);
  });
});
