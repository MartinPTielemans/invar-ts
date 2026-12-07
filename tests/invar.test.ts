import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { QuitsSettlementFlow } from "../examples/quits-settlement.flow.ts";
import { ApplicoCheckoutFixed } from "../examples/applico-checkout.fixed.flow.ts";
import { diffFlowSources, shutdownZ3, verifyFlowFiles } from "invar-ts/verifier";

const root = path.resolve(import.meta.dirname, "..");
after(async () => {
  await shutdownZ3();
});

describe("invar-ts runtime", () => {
  it("executes QuitsSettlementFlow with derived fields and strict args", () => {
    let inst = QuitsSettlementFlow.init({ invoiceTotal: 49900, receiptGross: 60000 });
    assert.equal(QuitsSettlementFlow.derive(inst).available, 60000);
    assert.equal(QuitsSettlementFlow.derive(inst).balanceDue, 49900);

    inst = QuitsSettlementFlow.step(inst, "allocateReceipt", { args: { amount: 49900 } });
    assert.equal(inst.s.status, "paid");
    assert.equal(QuitsSettlementFlow.derive(inst).available, 10100);
    assert.equal(QuitsSettlementFlow.derive(inst).balanceDue, 0);

    inst = QuitsSettlementFlow.step(inst, "refundReceipt", { args: { amount: 10100 } });
    assert.equal(QuitsSettlementFlow.derive(inst).available, 0);
    assert.equal(QuitsSettlementFlow.can(inst, "refundReceipt", { args: { amount: 1 } }), false);
    assert.throws(() => QuitsSettlementFlow.step(inst, "refundReceipt", { args: { amount: 1 } }));
  });

  it("enforces param bounds on init()", () => {
    assert.throws(() => QuitsSettlementFlow.init({ invoiceTotal: 0, receiptGross: 100 }));
  });

  it("executes multi-actor ApplicoCheckoutFixed and blocks concurrent tab#1", () => {
    let inst = ApplicoCheckoutFixed.init();
    inst = ApplicoCheckoutFixed.step(inst, "createSetup", { actorIndex: 0 });
    inst = ApplicoCheckoutFixed.step(inst, "createSetup", { actorIndex: 1 });
    inst = ApplicoCheckoutFixed.step(inst, "startProcessing", { actorIndex: 0 });
    assert.equal(ApplicoCheckoutFixed.can(inst, "startProcessing", { actorIndex: 1 }), false);

    inst = ApplicoCheckoutFixed.step(inst, "stripeCreateSub", { actorIndex: 0 });
    inst = ApplicoCheckoutFixed.step(inst, "completeSucceeded", { actorIndex: 0 });
    assert.equal(inst.s.stripeLiveSubs, 1);
    assert.equal(inst.actors.session[0].stage, 3);
    assert.equal(inst.actors.session[1].stage, 1);
  });
});

describe("invar-ts Z3 verifier", () => {
  it("proves Quits settlement ledger across all symbolic params with zero dead transitions", async () => {
    const [report] = await verifyFlowFiles([
      path.join(root, "examples/quits-settlement.flow.ts"),
    ]);
    assert.equal(report.paramCount, 2);
    assert.equal(report.derivedCount, 3);
    assert.ok(report.results.every((r) => r.status === "proven"));
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  it("catches multi-tab double-subscription race in Applico buggy flow and proves the fix", async () => {
    const [buggy, fixed] = await verifyFlowFiles([
      path.join(root, "examples/applico-checkout.buggy.flow.ts"),
      path.join(root, "examples/applico-checkout.fixed.flow.ts"),
    ]);

    const violated = buggy.results.find((r) => r.name === "atMostOneLiveStripeSub");
    assert.equal(violated?.status, "violated");
    assert.ok(violated?.trace && violated.trace.steps.length >= 2);
    const lastState = violated!.trace!.steps.at(-1)!.snapshot.s;
    assert.equal(lastState.stripeLiveSubs, 2);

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
        path.join(root, "examples/quits-settlement.flow.ts"),
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(out);
    assert.equal(Array.isArray(parsed), true);
    assert.equal(parsed[0].results.every((r: any) => r.status === "proven"), true);
  });
});
