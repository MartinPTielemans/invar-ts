import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { shutdownZ3, verifyFlowSource } from "../dist/verifier.js";

describe("invar-ts soundness — Houdini fixed-point induction", () => {
  after(async () => {
    await shutdownZ3();
  });

  it("never lets a violated sibling invariant vacuously prove another violated invariant", async () => {
    const source = `
      import { defineFlow } from "invar-ts";

      export const SiblingSoundnessFlow = defineFlow({
        name: "Sibling Soundness Regression",
        states: ["open"] as const,
        initial: () => ({
          status: "open" as const,
          flag: false,
          compromised: false,
        }),
        invariants: {
          // Violated in 1 step (flipFlag sets flag=true)
          flagNeverSet: ({ s }) => !s.flag,
          // Violated in 2 steps (flipFlag -> exploit).
          // Previously falsely reported PROVEN because 1-induction assumed flagNeverSet!
          neverCompromised: ({ s }) => !s.compromised,
          // Genuinely 1-inductive on its own even without the other two
          alwaysOpen: ({ s }) => s.status === "open",
        },
        transitions: (t) => ({
          flipFlag: t.on({
            from: ["open"],
            guard: ({ s }) => !s.flag,
            apply: ({ s }) => ({ ...s, flag: true }),
          }),
          exploit: t.on({
            from: ["open"],
            guard: ({ s }) => s.flag && !s.compromised,
            apply: ({ s }) => ({ ...s, compromised: true }),
          }),
        }),
      });
    `;

    const [report] = await verifyFlowSource(source, "sibling-soundness.flow.ts");
    assert.ok(report);
    const byName = new Map(report.results.map((r) => [r.name, r]));

    assert.equal(byName.get("flagNeverSet")?.status, "violated");
    assert.equal(byName.get("flagNeverSet")?.trace?.steps.length, 1);

    assert.equal(byName.get("neverCompromised")?.status, "violated");
    assert.equal(byName.get("neverCompromised")?.trace?.steps.length, 2);

    assert.equal(byName.get("alwaysOpen")?.status, "proven");
    assert.equal(byName.get("alwaysOpen")?.proofMethod, "1-induction");
  });

  it("never lets a base-violated invariant vacuously prove a broken sibling invariant", async () => {
    const source = `
      import { defineFlow } from "invar-ts";

      export const BaseSiblingFlow = defineFlow({
        name: "Base Sibling Soundness",
        states: ["open"] as const,
        initial: () => ({
          status: "open" as const,
          badInit: true,
          leaked: false,
        }),
        invariants: {
          initMustBeFalse: ({ s }) => !s.badInit,
          neverLeaked: ({ s }) => !s.leaked,
        },
        transitions: (t) => ({
          leak: t.on({
            from: ["open"],
            guard: ({ s }) => s.badInit && !s.leaked,
            apply: ({ s }) => ({ ...s, leaked: true }),
          }),
        }),
      });
    `;

    const [report] = await verifyFlowSource(source, "base-sibling.flow.ts");
    const byName = new Map(report.results.map((r) => [r.name, r]));
    assert.equal(byName.get("initMustBeFalse")?.status, "violated");
    assert.equal(byName.get("neverLeaked")?.status, "violated");
    assert.equal(byName.get("neverLeaked")?.trace?.steps.length, 1);
  });
});
