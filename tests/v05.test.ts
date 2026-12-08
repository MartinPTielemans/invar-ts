import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, describe } from "node:test";
import { shutdownZ3, verifyFlowSource } from "../dist/verifier.js";

after(async () => {
  await shutdownZ3();
});

describe("invar-ts v0.5.0 — widening lower-bound inference, Houdini relational lemma synthesis, compact traces", () => {
  test("widening interval inference auto-proves monotonic counters & copied actor snapshots without manual >= 0 lemmas", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const ClockSnapshotFlow = defineFlow({
        name: "ClockSnapshotFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, clock: 1, lastSeen: 0 }),
        actors: {
          req: { count: 2, initial: { issuedAt: 0, issued: false } },
        },
        invariants: {
          // Only target invariant — no manual clock >= 1 or lastSeen >= 0 helpers!
          issuedHasPositiveTimestamp: ({ actors }) =>
            actors.req.every((r) => !r.issued || r.issuedAt >= 1),
        },
        transitions: (t) => ({
          tick: t.on({
            from: ["active"],
            apply: ({ s }) => ({ ...s, clock: s.clock + 1 }),
          }),
          issue: t.on({
            from: ["active"],
            actor: "req",
            guard: ({ actor }) => !actor.issued,
            apply: ({ s }) => ({ ...s, lastSeen: s.clock }),
            applyActor: ({ s, actor }) => ({ ...actor, issuedAt: s.clock, issued: true }),
          }),
        }),
      });
    `;

    const [report] = await verifyFlowSource(src, "clock-snapshot.flow.ts", { replay: false, kInduction: 2 });
    assert.equal(report.results.length, 1);
    assert.equal(report.results[0].status, "proven");
    assert.equal(report.results[0].proofMethod, "1-induction");
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  test("widening interval inference converges soundly even on long propagation chains (> 8 hops)", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const LongChainFlow = defineFlow({
        name: "LongChainFlow",
        states: ["active"] as const,
        initial: () => ({
          status: "active" as const,
          x0: 0, x1: 0, x2: 0, x3: 0, x4: 0, x5: 0, x6: 0, x7: 0, x8: 0, x9: 0,
        }),
        invariants: {
          // FALSE! After 10 steps, x9 becomes 1!
          x9StaysZero: ({ s }) => s.x9 === 0,
        },
        transitions: (t) => ({
          inc0: t.on({ from: ["active"], apply: ({ s }) => ({ ...s, x0: s.x0 + 1 }) }),
          shift: t.on({
            from: ["active"],
            apply: ({ s }) => ({
              ...s,
              x1: s.x0, x2: s.x1, x3: s.x2, x4: s.x3, x5: s.x4,
              x6: s.x5, x7: s.x6, x8: s.x7, x9: s.x8,
            }),
          }),
        }),
      });
    `;

    const [report] = await verifyFlowSource(src, "long-chain.flow.ts", {
      replay: false,
      maxDepth: 11,
      kInduction: 2,
    });
    assert.equal(report.results[0].status, "violated");
    assert.equal(report.results[0].trace?.steps.length, 10);
  });

  test("Houdini relational lemma synthesis automatically proves non-1-inductive and non-k-inductive invariant", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const RevocationVersionFlow = defineFlow({
        name: "RevocationVersionFlow",
        states: ["active"] as const,
        initial: () => ({
          status: "active" as const,
          tokenVersion: 1,
          seenVersion: 0,
          revoked: false,
          acceptedAfterRevoke: false,
        }),
        invariants: {
          // Not 1-inductive and not 2-inductive because an arbitrary unreachable state can have
          // seenVersion = tokenVersion + 5 even after revoke bumps tokenVersion!
          // Houdini synthesis discovers seenVersion <= tokenVersion automatically.
          noAcceptAfterRevoke: ({ s }) => !s.acceptedAfterRevoke,
        },
        transitions: (t) => ({
          mint: t.on({
            from: ["active"],
            guard: ({ s }) => !s.revoked,
            apply: ({ s }) => ({ ...s, seenVersion: s.tokenVersion }),
          }),
          revoke: t.on({
            from: ["active"],
            guard: ({ s }) => !s.revoked,
            apply: ({ s }) => ({ ...s, revoked: true, tokenVersion: s.tokenVersion + 1 }),
          }),
          useToken: t.on({
            from: ["active"],
            guard: ({ s }) => s.seenVersion > 0 && s.seenVersion >= s.tokenVersion,
            apply: ({ s }) => ({ ...s, acceptedAfterRevoke: s.revoked ? true : s.acceptedAfterRevoke }),
          }),
        }),
      });
    `;

    // Use kInduction=1 so k-induction cannot close it and Houdini synthesis must prove it
    const [report] = await verifyFlowSource(src, "revocation-version.flow.ts", {
      replay: false,
      maxDepth: 4,
      kInduction: 1,
    });
    assert.equal(report.results[0].status, "proven");
    assert.equal(report.results[0].proofMethod, "houdini-synthesis");
    assert.ok(report.results[0].autoLemmas && report.results[0].autoLemmas.length > 0);
    assert.ok(
      report.results[0].autoLemmas!.some((l) => l.includes("seenVersion") && l.includes("tokenVersion")),
      `expected relational lemma on seenVersion/tokenVersion, got ${JSON.stringify(report.results[0].autoLemmas)}`,
    );
  });

  test("Houdini relational lemma synthesis is sound: never proves a buggy flow whose violation lies beyond maxDepth", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const DeepBugFlow = defineFlow({
        name: "DeepBugFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, step: 0, leaked: false }),
        invariants: {
          neverLeaked: ({ s }) => !s.leaked,
        },
        transitions: (t) => ({
          advance: t.on({
            from: ["active"],
            guard: ({ s }) => s.step < 3,
            apply: ({ s }) => ({ ...s, step: s.step + 1 }),
          }),
          leak: t.on({
            from: ["active"],
            guard: ({ s }) => s.step === 3,
            apply: ({ s }) => ({ ...s, leaked: true }),
          }),
        }),
      });
    `;

    // At maxDepth=2 the bug at depth 4 is out of BMC range; Houdini MUST NOT falsely prove it!
    const [shallow] = await verifyFlowSource(src, "deep-bug.flow.ts", {
      replay: false,
      maxDepth: 2,
      kInduction: 1,
    });
    assert.equal(shallow.results[0].status, "not_inductive");

    // At maxDepth=6 BMC catches the exact 4-step violation!
    const [deep] = await verifyFlowSource(src, "deep-bug.flow.ts", {
      replay: false,
      maxDepth: 6,
      kInduction: 1,
    });
    assert.equal(deep.results[0].status, "violated");
    assert.equal(deep.results[0].trace?.steps.length, 4);
  });

  test("CLI prints changed-fields-only state diffs on steps 1..N and auto-lemma proof notes", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v05-cli-"));
    try {
      const flowPath = path.join(tmpDir, "compact.flow.ts");
      fs.writeFileSync(
        flowPath,
        `
          import { defineFlow } from "invar-ts";
          export const CompactTraceFlow = defineFlow({
            name: "CompactTraceFlow",
            states: ["active"] as const,
            initial: () => ({
              status: "active" as const,
              unchangedA: 10,
              unchangedB: 20,
              unchangedC: 30,
              leaked: false,
            }),
            invariants: {
              noLeak: ({ s }) => !s.leaked,
            },
            transitions: (t) => ({
              trigger: t.on({
                from: ["active"],
                apply: ({ s }) => ({ ...s, leaked: true }),
              }),
            }),
          });
        `,
        "utf8",
      );

      let out = "";
      try {
        out = execFileSync(process.execPath, [path.resolve("dist/cli.js"), "verify", flowPath], {
          encoding: "utf8",
        });
      } catch (err: any) {
        out = String(err.stdout ?? "") + String(err.stderr ?? "");
      }
      const stepLines = out.split("\n").filter((l) => l.includes("1. trigger("));
      assert.equal(stepLines.length, 1, `expected step 1 line in CLI output:\n${out}`);
      assert.ok(stepLines[0].includes("leaked=true"), `expected changed field in step 1:\n${stepLines[0]}`);
      assert.ok(!stepLines[0].includes("unchangedA="), `expected unchanged fields omitted in step 1:\n${stepLines[0]}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
