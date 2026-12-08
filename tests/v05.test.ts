import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test, describe } from "node:test";
import { shutdownZ3, verifyFlowFiles, verifyFlowSource } from "../dist/verifier.js";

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
      spacer: false,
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

  test("v0.5.1: state-guarded (status !== x || a < b) and sum (a + b <= p.limit) Houdini synthesis", async () => {
    const trashSrc = `
      import { defineFlow } from "invar-ts";
      export const TrashCountFlow = defineFlow({
        name: "TrashCountFlow",
        states: ["active", "trashed"] as const,
        initial: () => ({ status: "active" as "active" | "trashed", trashes: 0, restores: 0 }),
        invariants: {
          restoresWithinTrashes: ({ s }) => s.restores <= s.trashes,
        },
        transitions: (t) => ({
          trash: t.on({
            from: ["active"],
            apply: ({ s }) => ({ ...s, status: "trashed" as const, trashes: s.trashes + 1 }),
          }),
          restore: t.on({
            from: ["trashed"],
            apply: ({ s }) => ({ ...s, status: "active" as const, restores: s.restores + 1 }),
          }),
        }),
      });
    `;
    const [trashRep] = await verifyFlowSource(trashSrc, "trash-count.flow.ts", {
      replay: false,
      kInduction: 1,
    });
    assert.equal(trashRep.results[0].status, "proven");
    assert.equal(trashRep.results[0].proofMethod, "houdini-synthesis");

    const quotaSrc = `
      import { defineFlow } from "invar-ts";
      export const QuotaSumFlow = defineFlow({
        name: "QuotaSumFlow",
        states: ["active"] as const,
        params: { limit: { min: 1 } },
        initial: () => ({ status: "active" as const, used: 0, reserved: 0 }),
        invariants: {
          usedWithinLimit: ({ s, p }) => s.used <= p.limit,
        },
        transitions: (t) => ({
          reserve: t.on({
            from: ["active"],
            guard: ({ s, p }) => s.used + s.reserved < p.limit,
            apply: ({ s }) => ({ ...s, reserved: s.reserved + 1 }),
          }),
          commit: t.on({
            from: ["active"],
            guard: ({ s }) => s.reserved > 0,
            apply: ({ s }) => ({ ...s, reserved: s.reserved - 1, used: s.used + 1 }),
          }),
        }),
      });
    `;
    const [quotaRep] = await verifyFlowSource(quotaSrc, "quota-sum.flow.ts", {
      replay: false,
      kInduction: 1,
    });
    assert.equal(quotaRep.results[0].status, "proven");
    assert.equal(quotaRep.results[0].proofMethod, "houdini-synthesis");
    assert.ok(quotaRep.results[0].autoLemmas?.some((l) => l.includes("+") && l.includes("p.limit")));
  });

  test("v0.5.1: Houdini auto-lemmas & newly proven invariants propagate across sibling invariants regardless of order", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const SiblingPropagationFlow = defineFlow({
        name: "SiblingPropagationFlow",
        states: ["active"] as const,
        initial: () => ({
          status: "active" as const,
          tokenRev: 1,
          stolenRev: 0,
          resetDone: false,
          postResetCalls: 0,
          intruderEvicted: true,
        }),
        invariants: {
          // Declared FIRST, depends on the lemma synthesized for the second invariant!
          noPostResetCalls: ({ s }) => s.postResetCalls === 0,
          resetEvictsIntruder: ({ s }) => !s.resetDone || s.intruderEvicted,
        },
        transitions: (t) => ({
          steal: t.on({
            from: ["active"],
            guard: ({ s }) => !s.resetDone,
            apply: ({ s }) => ({ ...s, stolenRev: s.tokenRev }),
          }),
          resetPassword: t.on({
            from: ["active"],
            guard: ({ s }) => !s.resetDone,
            apply: ({ s }) => ({ ...s, resetDone: true, tokenRev: s.tokenRev + 1, intruderEvicted: true }),
          }),
          callWithStolen: t.on({
            from: ["active"],
            guard: ({ s }) => s.stolenRev > 0 && s.stolenRev >= s.tokenRev,
            apply: ({ s }) => ({
              ...s,
              postResetCalls: s.resetDone ? s.postResetCalls + 1 : s.postResetCalls,
              intruderEvicted: s.resetDone ? false : s.intruderEvicted,
            }),
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "sibling-prop.flow.ts", {
      replay: false,
      kInduction: 1,
    });
    assert.equal(rep.results[0].status, "proven");
    assert.equal(rep.results[1].status, "proven");
  });

  test("v0.5.1: records.initial(index, p) supports symbolic params in Z3 and JS runtime", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const ParamRecordInitFlow = defineFlow({
        name: "ParamRecordInitFlow",
        states: ["active"] as const,
        params: {
          initRole: { enum: ["admin", "member"] as const },
          quota: { min: 1, max: 5 },
        },
        records: {
          users: {
            count: 2,
            initial: (i, p) => ({
              role: (i === 0 ? p.initRole : "member") as "admin" | "member",
              credits: p.quota,
            }),
          },
        },
        initial: () => ({ status: "active" as const, spent: 0 }),
        invariants: {
          neverOverspend: ({ records }) => records.users.every((u) => u.credits >= 0),
          user1NeverAdmin: ({ records }) => records.users[1].role === "member",
        },
        transitions: (t) => ({
          spend: t.on({
            from: ["active"],
            args: { uid: { type: "index", record: "users" } },
            guard: ({ records, args }) => records.users[args.uid].credits > 0,
            apply: ({ s }) => ({ ...s, spent: s.spent + 1 }),
            applyRecords: {
              users: {
                at: ({ args }) => args.uid,
                update: ({ record }) => ({ ...record, credits: record.credits - 1 }),
              },
            },
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "param-record-init.flow.ts", { replay: false });
    assert.equal(rep.results[0].status, "proven");
    assert.equal(rep.results[1].status, "proven");
    assert.ok(rep.reachability.every((r) => r.reachable));
  });

  test("v0.5.2: paramConstraints constrains relational params and rejects unsatisfiable paramConstraints/--assume", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const SeatParamConstraintFlow = defineFlow({
        name: "SeatParamConstraintFlow",
        states: ["active"] as const,
        params: {
          preInvited: { min: 0, max: 5 },
          seatLimit: { min: 1, max: 5 },
        },
        paramConstraints: (p) => p.preInvited + 1 <= p.seatLimit,
        initial: (p) => ({ status: "active" as const, active: 1, pending: p.preInvited }),
        invariants: {
          withinSeats: ({ s, p }) => s.active + s.pending <= p.seatLimit,
        },
        transitions: (t) => ({
          activate: t.on({
            from: ["active"],
            guard: ({ s }) => s.pending > 0,
            apply: ({ s }) => ({ ...s, pending: s.pending - 1, active: s.active + 1 }),
          }),
        }),
      });
    `;
    const [okRep] = await verifyFlowSource(src, "seat-param-constraint.flow.ts", { replay: false });
    assert.equal(okRep.results[0].status, "proven");
    assert.ok(okRep.reachability.every((r) => r.reachable));

    // Unsatisfiable --assume violating paramConstraints must throw instead of vacuously proving!
    await assert.rejects(
      () => verifyFlowSource(src, "seat-param-constraint.flow.ts", {
        replay: false,
        assume: { preInvited: 4, seatLimit: 4 },
      }),
      /Unsatisfiable paramConstraints/,
    );
  });

  test("v0.5.2: symmetric sum (c <= a + b) and positive-polarity enum (flag || e !== x) Houdini synthesis", async () => {
    const sumSrc = `
      import { defineFlow } from "invar-ts";
      export const SymSumFlow = defineFlow({
        name: "SymSumFlow",
        states: ["active"] as const,
        params: { limit: { min: 1 } },
        initial: () => ({ status: "active" as const, triedA: 0, triedB: 0, totalWrong: 0 }),
        invariants: {
          wrongWithinDoubleLimit: ({ s, p }) => s.totalWrong <= p.limit + p.limit,
        },
        transitions: (t) => ({
          tryA: t.on({
            from: ["active"],
            guard: ({ s, p }) => s.triedA < p.limit,
            apply: ({ s }) => ({ ...s, triedA: s.triedA + 1, totalWrong: s.totalWrong + 1 }),
          }),
          tryB: t.on({
            from: ["active"],
            guard: ({ s, p }) => s.triedB < p.limit,
            apply: ({ s }) => ({ ...s, triedB: s.triedB + 1, totalWrong: s.totalWrong + 1 }),
          }),
        }),
      });
    `;
    const [sumRep] = await verifyFlowSource(sumSrc, "sym-sum.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(sumRep.results[0].status, "proven");
    assert.equal(sumRep.results[0].proofMethod, "houdini-synthesis");
  });

  test("v0.5.3: record row local aliases (const u = records.users[args.uid]), syntax diagnostics, and bool-implies-zero synthesis", async () => {
    const aliasSrc = `
      import { defineFlow } from "invar-ts";
      export const RowAliasFlow = defineFlow({
        name: "RowAliasFlow",
        states: ["active"] as const,
        records: {
          users: {
            count: 2,
            initial: (i) => ({ role: (i === 0 ? "admin" : "member") as "admin" | "member", active: true }),
          },
        },
        initial: () => ({ status: "active" as const, adminOps: 0 }),
        invariants: {
          memberNeverAdmin: ({ records }) => {
            const m = records.users[1];
            return m.role === "member";
          },
        },
        transitions: (t) => ({
          runAdminOp: t.on({
            from: ["active"],
            args: { uid: { type: "index", record: "users" } },
            guard: ({ records, args }) => {
              const u = records.users[args.uid];
              return u.active && u.role === "admin";
            },
            apply: ({ s }) => ({ ...s, adminOps: s.adminOps + 1 }),
          }),
        }),
      });
    `;
    const [aliasRep] = await verifyFlowSource(aliasSrc, "row-alias.flow.ts", { replay: false });
    assert.equal(aliasRep.results[0].status, "proven");
    assert.ok(aliasRep.reachability.every((r) => r.reachable));

    // Malformed TS should throw SyntaxError with file:line:col instead of internal crash
    await assert.rejects(
      () => verifyFlowSource("export const Bad = defineFlow({ name: 'Bad', states: ['a', ", "broken.flow.ts", { replay: false }),
      (err: any) => err instanceof SyntaxError && err.message.includes("broken.flow.ts:"),
    );

    // Bool-implies-zero Houdini synthesis: used || issued === 0
    const codeSrc = `
      import { defineFlow } from "invar-ts";
      export const SingleUseCodeFlow = defineFlow({
        name: "SingleUseCodeFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, used: false, issued: 0 }),
        invariants: {
          atMostOneToken: ({ s }) => s.issued <= 1,
        },
        transitions: (t) => ({
          redeem: t.on({
            from: ["active"],
            guard: ({ s }) => !s.used,
            apply: ({ s }) => ({ ...s, used: true, issued: s.issued + 1 }),
          }),
        }),
      });
    `;
    const [codeRep] = await verifyFlowSource(codeSrc, "single-use.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(codeRep.results[0].status, "proven");
    assert.equal(codeRep.results[0].proofMethod, "houdini-synthesis");
  });

  test("v0.5.4: bool ternary record init (i === 0 ? p.a : p.b), block-bodied quantifier callbacks, and !b1 || !b2 synthesis", async () => {
    const boolTernarySrc = `
      import { defineFlow } from "invar-ts";
      export const BoolTernaryInitFlow = defineFlow({
        name: "BoolTernaryInitFlow",
        states: ["active"] as const,
        params: {
          a: { type: "bool" },
          b: { type: "bool" },
        },
        records: {
          slots: {
            count: 2,
            initial: (i, p) => ({ enabled: i === 0 ? p.a : p.b, touched: false }),
          },
        },
        initial: () => ({ status: "active" as const, ops: 0 }),
        invariants: {
          onlyEnabledTouched: ({ records }) =>
            records.slots.every((row) => {
              const ok = !row.touched || row.enabled;
              return ok;
            }),
        },
        transitions: (t) => ({
          touch: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "slots" } },
            guard: ({ records, args }) => records.slots[args.id].enabled,
            apply: ({ s }) => ({ ...s, ops: s.ops + 1 }),
            applyRecords: {
              slots: {
                at: ({ args }) => args.id,
                update: ({ record }) => ({ ...record, touched: true }),
              },
            },
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(boolTernarySrc, "bool-ternary-init.flow.ts", { replay: false });
    assert.equal(rep.results[0].status, "proven");
    assert.ok(rep.reachability.every((r) => r.reachable));

    // !b1 || !b2 Houdini synthesis
    const mutualExclSrc = `
      import { defineFlow } from "invar-ts";
      export const RemovedCodeFlow = defineFlow({
        name: "RemovedCodeFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, removed: false, codeKnown: true, rejoined: false }),
        invariants: {
          removedNeverRejoins: ({ s }) => !s.rejoined,
        },
        transitions: (t) => ({
          removeAndRotate: t.on({
            from: ["active"],
            guard: ({ s }) => !s.removed,
            apply: ({ s }) => ({ ...s, removed: true, codeKnown: false }),
          }),
          rejoinWithCode: t.on({
            from: ["active"],
            guard: ({ s }) => s.removed && s.codeKnown,
            apply: ({ s }) => ({ ...s, rejoined: true }),
          }),
        }),
      });
    `;
    const [mRep] = await verifyFlowSource(mutualExclSrc, "removed-code.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(mRep.results[0].status, "proven");
    assert.equal(mRep.results[0].proofMethod, "houdini-synthesis");
  });

  test("v0.5.5: universally quantified per-table Houdini synthesis (records.T.every(...)) proves 5-row authz flow unaided", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const QuantifiedRecordAuthzFlow = defineFlow({
        name: "QuantifiedRecordAuthzFlow",
        states: ["active"] as const,
        records: {
          docs: {
            count: 5,
            initial: (i) => ({ exists: i < 2, authoredByBuilder: i < 2 }),
          },
        },
        initial: () => ({ status: "active" as const, ranUntrusted: false }),
        invariants: {
          neverRunsUntrustedDoc: ({ s }) => !s.ranUntrusted,
        },
        transitions: (t) => ({
          builderCreate: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "docs" } },
            guard: ({ records, args }) => !records.docs[args.id].exists,
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              docs: {
                at: ({ args }) => args.id,
                update: ({ record }) => ({ ...record, exists: true, authoredByBuilder: true }),
              },
            },
          }),
          runDoc: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "docs" } },
            guard: ({ records, args }) => records.docs[args.id].exists,
            apply: ({ s, records, args }) => ({
              ...s,
              ranUntrusted: !records.docs[args.id].authoredByBuilder ? true : s.ranUntrusted,
            }),
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "quantified-authz.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(rep.results[0].status, "proven");
    assert.equal(rep.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      rep.results[0].autoLemmas?.some((l) => l.includes("records.docs.every(") && l.includes("authoredByBuilder")),
      `expected quantified auto-lemma, got ${JSON.stringify(rep.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.6: quantified bool-guarded int equality (!r.hasCred || r.credWs === r.ws) and minimal auto-lemmas", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const QuantifiedIntEqFlow = defineFlow({
        name: "QuantifiedIntEqFlow",
        states: ["active"] as const,
        records: {
          bots: {
            count: 3,
            initial: (i) => ({ ws: i, hasCred: false, credWs: -1 }),
          },
        },
        initial: () => ({ status: "active" as const, crossTenantLeak: false }),
        invariants: {
          noCrossTenantLeak: ({ s }) => !s.crossTenantLeak,
        },
        transitions: (t) => ({
          attachSameWsCred: t.on({
            from: ["active"],
            args: { botId: { type: "index", record: "bots" }, ws: { type: "int", min: 0, max: 2 } },
            guard: ({ records, args }) => records.bots[args.botId].ws === args.ws,
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              bots: {
                at: ({ args }) => args.botId,
                update: ({ record, args }) => ({ ...record, hasCred: true, credWs: args.ws }),
              },
            },
          }),
          runBot: t.on({
            from: ["active"],
            args: { botId: { type: "index", record: "bots" } },
            guard: ({ records, args }) => records.bots[args.botId].hasCred,
            apply: ({ s, records, args }) => {
              const b = records.bots[args.botId];
              return { ...s, crossTenantLeak: b.credWs !== b.ws ? true : s.crossTenantLeak };
            },
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "quantified-int-eq.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(rep.results[0].status, "proven");
    assert.equal(rep.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      rep.results[0].autoLemmas?.some((l) => l.includes("records.bots.every(") && l.includes("===")),
      `expected quantified int-eq auto-lemma, got ${JSON.stringify(rep.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.7: mutual-induction Houdini, mined helper predicates, full-grammar fallback, and vacuousByAssume", async () => {
    // 1. Mutual-induction quantified Houdini: removedStaysOut <-> !removed || !knowsCode
    const mutualSrc = `
      import { defineFlow } from "invar-ts";
      export const MutualRejoinFlow = defineFlow({
        name: "MutualRejoinFlow",
        states: ["active"] as const,
        records: {
          users: {
            count: 3,
            initial: () => ({ member: false, knowsCode: false, removed: false }),
          },
        },
        initial: () => ({ status: "active" as const }),
        invariants: {
          removedStaysOut: ({ records }) => records.users.every((u) => !u.removed || !u.member),
        },
        transitions: (t) => ({
          invite: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "users" } },
            guard: ({ records, args }) => !records.users[args.id].member,
            apply: ({ s }) => ({ ...s }),
            applyRecords: { users: { at: ({ args }) => args.id, update: ({ record }) => ({ ...record, knowsCode: true, removed: false }) } },
          }),
          readCode: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "users" } },
            guard: ({ records, args }) => records.users[args.id].member,
            apply: ({ s }) => ({ ...s }),
            applyRecords: { users: { at: ({ args }) => args.id, update: ({ record }) => ({ ...record, knowsCode: true }) } },
          }),
          join: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "users" } },
            guard: ({ records, args }) => !records.users[args.id].member && records.users[args.id].knowsCode,
            apply: ({ s }) => ({ ...s }),
            applyRecords: { users: { at: ({ args }) => args.id, update: ({ record }) => ({ ...record, member: true }) } },
          }),
          removeAndRotate: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "users" } },
            guard: ({ records, args }) => records.users[args.id].member,
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              users: {
                all: true,
                update: ({ record, index, args }) => ({
                  ...record,
                  member: index === args.id ? false : record.member,
                  removed: index === args.id ? true : record.removed,
                  knowsCode: false,
                }),
              },
            },
          }),
        }),
      });
    `;
    const [mutRep] = await verifyFlowSource(mutualSrc, "mutual-rejoin.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(mutRep.results[0].status, "proven");
    assert.equal(mutRep.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      mutRep.results[0].autoLemmas?.some((l) => l.includes("records.users.every(") && l.includes("knowsCode")),
      `expected quantified mutual auto-lemma, got ${JSON.stringify(mutRep.results[0].autoLemmas)}`,
    );

    // 2. Mined helper predicate + vacuousByAssume
    const minedSrc = `
      import { defineFlow } from "invar-ts";
      type Role = "none" | "member" | "owner";
      const canInvite = (creator: Role, teamAdmin: boolean, target: Role): boolean =>
        creator === "owner" || (creator === "member" && teamAdmin && target === "member");
      export const MinedHelperFlow = defineFlow({
        name: "MinedHelperFlow",
        states: ["active"] as const,
        params: { withExtra: { type: "bool" } },
        initial: () => ({
          status: "active" as const,
          creator: "owner" as Role,
          teamAdmin: true,
          invState: "absent" as "absent" | "live" | "expired",
          invRole: "member" as Role,
          badGrant: false,
        }),
        invariants: {
          noBadGrant: ({ s }) => !s.badGrant,
          gatedHelper: ({ s, p }) => !p.withExtra || s.invState !== "live" || canInvite(s.creator, s.teamAdmin, s.invRole),
        },
        transitions: (t) => ({
          create: t.on({
            from: ["active"],
            args: { role: ["member", "owner"] as const },
            guard: ({ s, args }) => s.invState === "absent" && canInvite(s.creator, s.teamAdmin, args.role),
            apply: ({ s, args }) => ({ ...s, invState: "live" as "absent" | "live" | "expired", invRole: args.role as Role }),
          }),
          demote: t.on({
            from: ["active"],
            guard: ({ s }) => s.creator === "owner",
            apply: ({ s }) => ({
              ...s,
              creator: "member" as Role,
              invState: s.invState === "live" && !canInvite("member", s.teamAdmin, s.invRole) ? ("expired" as "absent" | "live" | "expired") : s.invState,
            }),
          }),
          accept: t.on({
            from: ["active"],
            guard: ({ s }) => s.invState === "live",
            apply: ({ s }) => ({
              ...s,
              invState: "absent" as "absent" | "live" | "expired",
              badGrant: s.badGrant || !canInvite(s.creator, s.teamAdmin, s.invRole),
            }),
          }),
        }),
      });
    `;
    const [minedRep] = await verifyFlowSource(minedSrc, "mined-helper.flow.ts", {
      replay: false, kInduction: 1, assume: { withExtra: false },
    });
    assert.equal(minedRep.results[0].status, "proven");
    assert.equal(minedRep.results[0].proofMethod, "houdini-synthesis");
    assert.equal(minedRep.results[0].vacuousByAssume, undefined);
    assert.ok(
      minedRep.results[0].autoLemmas?.some((l) => l.includes("canInvite(")),
      `expected mined helper auto-lemma, got ${JSON.stringify(minedRep.results[0].autoLemmas)}`,
    );
    assert.equal(minedRep.results[1].status, "proven");
    assert.equal(minedRep.results[1].vacuousByAssume, true);
  });

  test("v0.5.8: cross-table foreign-key quantified Houdini synthesis and --exclude transition filtering", async () => {
    const fkSrc = `
      import { defineFlow } from "invar-ts";
      export const ForeignKeyRevokeFlow = defineFlow({
        name: "ForeignKeyRevokeFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" } },
        records: {
          users: { count: 3, initial: (i) => ({ isAdmin: i === 0 }) },
          tokens: { count: 2, initial: () => ({ live: false, creator: 0 }) },
        },
        initial: () => ({ status: "active" as const, badUse: false }),
        invariants: {
          noBadUse: ({ s }) => !s.badUse,
        },
        transitions: (t) => ({
          mint: t.on({
            from: ["active"],
            args: { u: { type: "index", record: "users" }, tok: { type: "index", record: "tokens" } },
            guard: ({ records, args }) => records.users[args.u].isAdmin && !records.tokens[args.tok].live,
            apply: ({ s }) => ({ ...s }),
            applyRecords: { tokens: { at: ({ args }) => args.tok, update: ({ args }) => ({ live: true, creator: args.u }) } },
          }),
          demote: t.on({
            from: ["active"],
            args: { u: { type: "index", record: "users" } },
            guard: ({ records, args }) => records.users[args.u].isAdmin,
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              users: { at: ({ args }) => args.u, update: () => ({ isAdmin: false }) },
              tokens: { where: ({ record, args, p }) => p.fixEnabled && record.creator === args.u, update: ({ record }) => ({ ...record, live: false }) },
            },
          }),
          useToken: t.on({
            from: ["active"],
            args: { tok: { type: "index", record: "tokens" } },
            guard: ({ records, args }) => records.tokens[args.tok].live,
            apply: ({ s, records, args }) => ({
              ...s,
              badUse: s.badUse || !records.users[records.tokens[args.tok].creator].isAdmin,
            }),
          }),
        }),
      });
    `;
    const [fixedRep] = await verifyFlowSource(fkSrc, "fk-revoke.flow.ts", {
      replay: false, kInduction: 1, assume: { fixEnabled: true },
    });
    assert.equal(fixedRep.results[0].status, "proven");
    assert.equal(fixedRep.results[0].proofMethod, "houdini-synthesis");
    assert.deepEqual(fixedRep.assumedParams, { fixEnabled: true });
    assert.ok(
      fixedRep.results[0].autoLemmas?.some((l) => l.includes("records.tokens.every(") && l.includes("records.users[r.creator].isAdmin")),
      `expected cross-table FK auto-lemma, got ${JSON.stringify(fixedRep.results[0].autoLemmas)}`,
    );

    const [exclRep] = await verifyFlowSource(fkSrc, "fk-revoke.flow.ts", {
      replay: false, assume: { fixEnabled: false }, excludeTransitions: ["demote"],
    });
    assert.equal(exclRep.results[0].status, "proven");
    assert.deepEqual(exclRep.excludedTransitions, ["demote"]);
    assert.equal(exclRep.reachability.find((r) => r.transition === "demote")?.disabledByExclude, true);
  });

  test("v0.5.9: helpers taking record tables/rows, bool-param & 3-lit FK enum synthesis, and transitive disabledByExclude", async () => {
    // 1. Pure helper taking record table & record row + bool-param Houdini synthesis
    const helperAndBoolParamSrc = `
      import { defineFlow } from "invar-ts";
      const countMembers = (rows: ReadonlyArray<{ isMember: boolean }>) => rows.filter((r) => r.isMember).length;
      const isTrusted = (row: { isMember: boolean }) => row.isMember;
      export const HelperTableAndBoolParamFlow = defineFlow({
        name: "HelperTableAndBoolParamFlow",
        states: ["active"] as const,
        params: { controlsDomain: { type: "bool" } },
        records: {
          users: { count: 3, initial: (i) => ({ isMember: i === 0 }) },
        },
        initial: () => ({ status: "active" as const, verified: false, claimed: false }),
        invariants: {
          claimedRequiresControl: ({ s, p }) => !s.claimed || p.controlsDomain,
          atLeastOneMember: ({ records }) => countMembers(records.users) >= 1,
        },
        transitions: (t) => ({
          verify: t.on({
            from: ["active"],
            guard: ({ p }) => p.controlsDomain,
            apply: ({ s }) => ({ ...s, verified: true }),
          }),
          claim: t.on({
            from: ["active"],
            guard: ({ s, records }) => s.verified && isTrusted(records.users[0]),
            apply: ({ s }) => ({ ...s, claimed: true }),
          }),
        }),
      });
    `;
    const [rep1] = await verifyFlowSource(helperAndBoolParamSrc, "helper-boolparam.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(rep1.results[0].status, "proven");
    assert.equal(rep1.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      rep1.results[0].autoLemmas?.some((l) => l.includes("p.controlsDomain")),
      `expected bool-param auto-lemma, got ${JSON.stringify(rep1.results[0].autoLemmas)}`,
    );
    assert.equal(rep1.results[1].status, "proven");

    // Transitive unreachableDueToExclude: excluding verify makes claim unreachable -> unreachableDueToExclude: true (not dead)
    const [repExcl] = await verifyFlowSource(helperAndBoolParamSrc, "helper-boolparam.flow.ts", {
      replay: false, excludeTransitions: ["verify"],
    });
    assert.equal(repExcl.reachability.find((r) => r.transition === "verify")?.disabledByExclude, true);
    assert.equal(repExcl.reachability.find((r) => r.transition === "claim")?.unreachableDueToExclude, true);

    // 2. 3-literal cross-table FK enum-pair synthesis: !r.live || r.role !== "admin" || records.users[r.inviter].role !== "member"
    const fkEnumSrc = `
      import { defineFlow } from "invar-ts";
      type Role = "none" | "member" | "admin";
      export const FkEnumRankFlow = defineFlow({
        name: "FkEnumRankFlow",
        states: ["active"] as const,
        records: {
          users: { count: 2, initial: (i) => ({ role: (i === 0 ? "admin" : "member") as Role }) },
          invites: { count: 2, initial: () => ({ live: false, inviter: 0, role: "member" as Role }) },
        },
        initial: () => ({ status: "active" as const, badAccept: false }),
        invariants: {
          noEscalation: ({ s }) => !s.badAccept,
        },
        transitions: (t) => ({
          createInvite: t.on({
            from: ["active"],
            args: { u: { type: "index", record: "users" }, slot: { type: "index", record: "invites" }, role: ["member", "admin"] as const },
            guard: ({ records, args }) =>
              !records.invites[args.slot].live &&
              (records.users[args.u].role === "admin" || (records.users[args.u].role === "member" && args.role === "member")),
            apply: ({ s }) => ({ ...s }),
            applyRecords: { invites: { at: ({ args }) => args.slot, update: ({ args }) => ({ live: true, inviter: args.u, role: args.role as Role }) } },
          }),
          demote: t.on({
            from: ["active"],
            args: { u: { type: "index", record: "users" } },
            guard: ({ records, args }) => records.users[args.u].role === "admin",
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              users: { at: ({ args }) => args.u, update: () => ({ role: "member" as Role }) },
              invites: { where: ({ record, args }) => record.inviter === args.u && record.role === "admin", update: ({ record }) => ({ ...record, live: false }) },
            },
          }),
          accept: t.on({
            from: ["active"],
            args: { slot: { type: "index", record: "invites" } },
            guard: ({ records, args }) => records.invites[args.slot].live,
            apply: ({ s, records, args }) => {
              const inv = records.invites[args.slot];
              const inviterRole = records.users[inv.inviter].role;
              const ok = inviterRole === "admin" || (inviterRole === "member" && inv.role === "member");
              return { ...s, badAccept: s.badAccept || !ok };
            },
            applyRecords: { invites: { at: ({ args }) => args.slot, update: ({ record }) => ({ ...record, live: false }) } },
          }),
        }),
      });
    `;
    const [fkRep] = await verifyFlowSource(fkEnumSrc, "fk-enum-rank.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(fkRep.results[0].status, "proven");
    assert.equal(fkRep.results[0].proofMethod, "houdini-synthesis");
  });

  test("v0.5.10: cross-table FK int-eq & FK bool+enum synthesis and helpers accepting global state s", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      type Role = "none" | "viewer" | "editor";
      const isClean = (st: { leaked: boolean; wrote: boolean }) => !st.leaked && !st.wrote;
      export const FkTokenSocketFlow = defineFlow({
        name: "FkTokenSocketFlow",
        states: ["active"] as const,
        records: {
          tokens: { count: 2, initial: () => ({ minted: false, docId: 0, readOnly: true }) },
          sockets: { count: 1, initial: () => ({ open: false, tok: 0, docId: 0, role: "none" as Role }) },
        },
        initial: () => ({ status: "active" as const, leaked: false, wrote: false }),
        invariants: {
          cleanState: ({ s }) => isClean(s),
        },
        transitions: (t) => ({
          mint: t.on({
            from: ["active"],
            args: { tid: { type: "index", record: "tokens" }, docId: { type: "int", min: 0, max: 1 }, ro: { type: "bool" } },
            guard: ({ records, args }) => !records.tokens[args.tid].minted,
            apply: ({ s }) => ({ ...s }),
            applyRecords: { tokens: { at: ({ args }) => args.tid, update: ({ args }) => ({ minted: true, docId: args.docId, readOnly: args.ro }) } },
          }),
          openSock: t.on({
            from: ["active"],
            args: { tid: { type: "index", record: "tokens" }, docId: { type: "int", min: 0, max: 1 } },
            guard: ({ records, args }) =>
              !records.sockets[0].open && records.tokens[args.tid].minted && records.tokens[args.tid].docId === args.docId,
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              sockets: {
                at: () => 0,
                update: ({ records, args }) => ({
                  open: true,
                  tok: args.tid,
                  docId: args.docId,
                  role: (records.tokens[args.tid].readOnly ? "viewer" : "editor") as Role,
                }),
              },
            },
          }),
          readOrWrite: t.on({
            from: ["active"],
            guard: ({ records }) => records.sockets[0].open,
            apply: ({ s, records }) => {
              const k = records.sockets[0];
              const tok = records.tokens[k.tok];
              return {
                ...s,
                leaked: s.leaked || tok.docId !== k.docId,
                wrote: s.wrote || (tok.readOnly && k.role === "editor"),
              };
            },
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "fk-token-socket.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(rep.results[0].status, "proven");
    assert.equal(rep.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      rep.results[0].autoLemmas?.some((l) => l.includes("records.tokens[r.tok].docId === r.docId")),
      `expected FK int-eq auto-lemma, got ${JSON.stringify(rep.results[0].autoLemmas)}`,
    );
    assert.ok(
      rep.results[0].autoLemmas?.some((l) => l.includes("records.tokens[r.tok].readOnly") && l.includes("editor")),
      `expected FK bool+enum auto-lemma, got ${JSON.stringify(rep.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.11: minimization prefers quantified .every(...) lemmas over unrolled per-index clauses", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const QuantOverUnrolledFlow = defineFlow({
        name: "QuantOverUnrolledFlow",
        states: ["active"] as const,
        records: {
          items: { count: 2, initial: () => ({ active: false, authorized: false }) },
        },
        initial: () => ({ status: "active" as const, badUse: false }),
        invariants: {
          noBadUse: ({ s }) => !s.badUse,
        },
        transitions: (t) => ({
          activate: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "items" } },
            guard: ({ records, args }) => !records.items[args.id].active,
            apply: ({ s }) => ({ ...s }),
            applyRecords: { items: { at: ({ args }) => args.id, update: () => ({ active: true, authorized: true }) } },
          }),
          useItem: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "items" } },
            guard: ({ records, args }) => records.items[args.id].active,
            apply: ({ s, records, args }) => ({
              ...s,
              badUse: s.badUse || !records.items[args.id].authorized,
            }),
          }),
        }),
      });
    `;
    const [rep] = await verifyFlowSource(src, "quant-over-unrolled.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(rep.results[0].status, "proven");
    assert.equal(rep.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      rep.results[0].autoLemmas?.length === 1 && rep.results[0].autoLemmas[0].includes("records.items.every("),
      `expected single quantified auto-lemma, got ${JSON.stringify(rep.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.12: helpers accepting p/d/args, reduce index, bool-disjunction + state-guarded-zero + param-offset synthesis, and provedJointlyWith", async () => {
    // 1. Pure helpers taking p, d, and args objects + .reduce((acc, r, i) => ...)
    const helperParamsSrc = `
      import { defineFlow } from "invar-ts";
      const allows = (params: { enabled: boolean; cap: number }, a: { delta: number }) =>
        params.enabled && a.delta <= params.cap;
      const underCap = (der: { total: number }, params: { cap: number }) => der.total <= params.cap;
      export const HelperParamsAndReduceFlow = defineFlow({
        name: "HelperParamsAndReduceFlow",
        states: ["active"] as const,
        params: { enabled: { type: "bool" }, cap: { min: 2, max: 10 } },
        records: {
          slots: { count: 2, initial: () => ({ amt: 0 }) },
        },
        initial: () => ({ status: "active" as const }),
        derived: {
          total: ({ records }) => records.slots.reduce((acc, r, i) => acc + (i >= 0 ? r.amt : 0), 0),
        },
        invariants: {
          withinCap: ({ d, p }) => underCap(d, p),
        },
        transitions: (t) => ({
          add: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "slots" }, delta: { type: "int", min: 1, max: 5 } },
            guard: ({ d, p, args }) => allows(p, args) && d.total + args.delta <= p.cap,
            apply: ({ s }) => ({ ...s }),
            applyRecords: {
              slots: { at: ({ args }) => args.id, update: ({ record, args }) => ({ amt: record.amt + args.delta }) },
            },
          }),
        }),
      });
    `;
    const [repP] = await verifyFlowSource(helperParamsSrc, "helper-params-reduce.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repP.results[0].status, "proven");

    // 2. Witness bool-disjunction (a || b) + provedJointlyWith attribution
    const jointSrc = `
      import { defineFlow } from "invar-ts";
      type Who = "none" | "victim" | "attacker";
      export const JointTotpFlow = defineFlow({
        name: "JointTotpFlow",
        states: ["active"] as const,
        initial: () => ({
          status: "active" as const,
          totpEnabled: true,
          secretOwner: "victim" as Who,
          recoveryOwner: "victim" as Who,
          victimEverDisabled: false,
          attackerPassed: false,
        }),
        invariants: {
          enrolledOwner: ({ s }) => !s.totpEnabled || s.secretOwner === "victim" || s.victimEverDisabled,
          recoveryOwnerOk: ({ s }) => !s.totpEnabled || s.recoveryOwner === "victim" || s.victimEverDisabled,
          noAttackerPass: ({ s }) => !s.attackerPassed || s.victimEverDisabled,
        },
        transitions: (t) => ({
          setup: t.on({
            from: ["active"],
            args: { caller: ["victim", "attacker"] as const },
            guard: ({ s }) => !s.totpEnabled,
            apply: ({ s, args }) => ({ ...s, secretOwner: args.caller as Who }),
          }),
          enable: t.on({
            from: ["active"],
            args: { caller: ["victim", "attacker"] as const },
            guard: ({ s, args }) => s.secretOwner === args.caller,
            apply: ({ s, args }) => ({ ...s, totpEnabled: true, recoveryOwner: args.caller as Who }),
          }),
          disable: t.on({
            from: ["active"],
            args: { caller: ["victim", "attacker"] as const },
            guard: ({ s, args }) => s.secretOwner === args.caller || s.recoveryOwner === args.caller,
            apply: ({ s, args }) => ({
              ...s,
              totpEnabled: false,
              secretOwner: "none" as Who,
              recoveryOwner: "none" as Who,
              victimEverDisabled: s.victimEverDisabled || args.caller === "victim",
            }),
          }),
          attackerLogin: t.on({
            from: ["active"],
            guard: ({ s }) => s.totpEnabled && (s.secretOwner === "attacker" || s.recoveryOwner === "attacker"),
            apply: ({ s }) => ({ ...s, attackerPassed: true }),
          }),
        }),
      });
    `;
    const [repJ] = await verifyFlowSource(jointSrc, "joint-totp.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repJ.results.filter((r) => r.status === "proven").length, 3);
    assert.ok(
      repJ.results[0].autoLemmas?.length === 1 && repJ.results[0].autoLemmas[0].includes("||"),
      `expected single bool-disjunction auto-lemma, got ${JSON.stringify(repJ.results[0].autoLemmas)}`,
    );
    assert.ok(
      repJ.results[2].provedJointlyWith?.includes("enrolledOwner"),
      `expected provedJointlyWith to include enrolledOwner, got ${JSON.stringify(repJ.results[2].provedJointlyWith)}`,
    );

    // 3. State-guarded zero (s.status !== "Draft" || s.paid === 0) + bool-switched param offset + paid <= total
    const couponSrc = `
      import { defineFlow } from "invar-ts";
      export const DraftCouponOrderFlow = defineFlow({
        name: "DraftCouponOrderFlow",
        states: ["Draft", "Paying", "Settled"] as const,
        params: {
          listTotal: { min: 2, max: 100 },
          discount: { min: 1, max: 100 },
        },
        paramConstraints: (p) => p.discount < p.listTotal,
        initial: (p) => ({
          status: "Draft" as const,
          total: p.listTotal,
          paid: 0,
          coupon: false,
        }),
        invariants: {
          settledNotOverpaid: ({ s }) => s.status !== "Settled" || s.paid <= s.total,
        },
        transitions: (t) => ({
          applyCoupon: t.on({
            from: ["Draft"],
            guard: ({ s }) => !s.coupon,
            apply: ({ s, p }) => ({ ...s, coupon: true, total: s.total - p.discount }),
          }),
          removeCoupon: t.on({
            from: ["Draft"],
            guard: ({ s }) => s.coupon,
            apply: ({ s, p }) => ({ ...s, coupon: false, total: s.total + p.discount }),
          }),
          checkout: t.on({ from: ["Draft"], to: "Paying", apply: ({ s }) => s }),
          pay: t.on({
            from: ["Paying"],
            guard: ({ s }) => s.paid < s.total,
            apply: ({ s }) => ({ ...s, paid: s.total }),
          }),
          settle: t.on({
            from: ["Paying"],
            to: "Settled",
            guard: ({ s }) => s.paid >= s.total,
            apply: ({ s }) => s,
          }),
        }),
      });
    `;
    const [repC] = await verifyFlowSource(couponSrc, "draft-coupon-order.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repC.results[0].status, "proven");
    assert.equal(repC.results[0].proofMethod, "houdini-synthesis");
  });

  test("v0.5.13: unary quantified bool (records.T.every(!r.b)) and 3-literal bool-param (!p.bp || !b1 || b2) synthesis", async () => {
    // 1. Unary quantified bool synthesis on records
    const unaryQuantSrc = `
      import { defineFlow } from "invar-ts";
      export const UnaryQuantBoolFlow = defineFlow({
        name: "UnaryQuantBoolFlow",
        states: ["active"] as const,
        records: {
          providers: { count: 2, initial: () => ({ owner: 0, shared: false, tainted: false }) },
        },
        initial: () => ({ status: "active" as const, leaked: false }),
        invariants: {
          noLeak: ({ s }) => !s.leaked,
        },
        transitions: (t) => ({
          share: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "providers" }, shared: { type: "bool" } },
            apply: ({ s }) => s,
            applyRecords: { providers: { at: ({ args }) => args.id, update: ({ record, args }) => ({ ...record, shared: args.shared }) } },
          }),
          safeUpdate: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "providers" } },
            guard: ({ records, args }) => records.providers[args.id].owner === 0,
            apply: ({ s }) => s,
            applyRecords: { providers: { at: ({ args }) => args.id, update: ({ record }) => ({ ...record, tainted: false }) } },
          }),
          useProvider: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "providers" } },
            apply: ({ s, records, args }) => ({ ...s, leaked: s.leaked || records.providers[args.id].tainted }),
          }),
        }),
      });
    `;
    const [repU] = await verifyFlowSource(unaryQuantSrc, "unary-quant-bool.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repU.results[0].status, "proven");
    assert.deepEqual(repU.results[0].autoLemmas, ["records.providers.every((r) => !r.tainted)"]);

    // 2. 3-literal bool-param + 2-bool implication (!p.ruleOn || !s.issued || s.hasRule)
    const paramBoolSrc = `
      import { defineFlow } from "invar-ts";
      export const ParamBoolImplicationFlow = defineFlow({
        name: "ParamBoolImplicationFlow",
        states: ["active"] as const,
        params: { ruleOn: { type: "bool" }, limit: { min: 1, max: 3 } },
        initial: () => ({ status: "active" as const, issued: false, enabled: false, hasRule: false, idle: 0, escaped: false }),
        invariants: {
          noEscape: ({ s, p }) => !p.ruleOn || !s.escaped,
        },
        transitions: (t) => ({
          issue: t.on({
            from: ["active"],
            guard: ({ s }) => !s.issued,
            apply: ({ s, p }) => ({ ...s, issued: true, enabled: true, hasRule: p.ruleOn, idle: 0 }),
          }),
          sweep: t.on({
            from: ["active"],
            guard: ({ s }) => s.issued,
            apply: ({ s, p }) => ({
              ...s,
              idle: s.idle + 1,
              enabled: s.enabled && !(s.hasRule && s.idle + 1 >= p.limit),
              escaped: s.escaped || (s.enabled && !(s.hasRule && s.idle + 1 >= p.limit) && s.idle + 1 > p.limit),
            }),
          }),
        }),
      });
    `;
    const [repP] = await verifyFlowSource(paramBoolSrc, "param-bool-implication.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repP.results[0].status, "proven");
    assert.ok(
      repP.results[0].autoLemmas?.includes("!p.ruleOn || !s.issued || s.hasRule"),
      `expected 3-lit bool-param auto-lemma, got ${JSON.stringify(repP.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.14: unconditional quantified/FK int-eq synthesis, equality-over-inequality minimization, and counterexample arg shrinking", async () => {
    // 1. Shuffled-prefix cross-table FK unconditional equality (r.fileObj !== r.team)
    const shuffledFkSrc = `
      import { defineFlow } from "invar-ts";
      export const ShuffledFkEqFlow = defineFlow({
        name: "ShuffledFkEqFlow",
        states: ["active"] as const,
        records: {
          objects: { count: 2, initial: (i) => ({ prefixTeam: 1 - i }) },
          documents: { count: 2, initial: (i) => ({ team: i, exists: false, fileObj: 1 - i }) },
        },
        initial: () => ({ status: "active" as const, crossTeamRead: false }),
        invariants: {
          noCrossTeamRead: ({ s }) => !s.crossTeamRead,
        },
        transitions: (t) => ({
          createDoc: t.on({
            from: ["active"],
            args: { callerTeam: { type: "int", min: 0, max: 1 }, docId: { type: "index", record: "documents" }, objId: { type: "index", record: "objects" } },
            guard: ({ records, args }) =>
              records.documents[args.docId].team === args.callerTeam &&
              !records.documents[args.docId].exists &&
              records.objects[args.objId].prefixTeam === args.callerTeam,
            apply: ({ s }) => s,
            applyRecords: { documents: { at: ({ args }) => args.docId, update: ({ record, args }) => ({ ...record, exists: true, fileObj: args.objId }) } },
          }),
          downloadDoc: t.on({
            from: ["active"],
            args: { callerTeam: { type: "int", min: 0, max: 1 }, docId: { type: "index", record: "documents" }, objId: { type: "index", record: "objects" } },
            guard: ({ records, args }) =>
              records.documents[args.docId].exists &&
              records.documents[args.docId].team === args.callerTeam &&
              records.documents[args.docId].fileObj === args.objId,
            apply: ({ s, records, args }) => ({
              ...s,
              crossTeamRead: s.crossTeamRead || records.objects[args.objId].prefixTeam !== args.callerTeam,
            }),
          }),
        }),
      });
    `;
    const [repFk] = await verifyFlowSource(shuffledFkSrc, "shuffled-fk-eq.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repFk.results[0].status, "proven");
    assert.equal(repFk.results[0].proofMethod, "houdini-synthesis");
    assert.ok(
      repFk.results[0].autoLemmas?.length === 1 && repFk.results[0].autoLemmas[0].includes("==="),
      `expected single FK equality auto-lemma, got ${JSON.stringify(repFk.results[0].autoLemmas)}`,
    );

    // 2. Counterexample arg shrinking via JS replay (irrelevant args shrink to canonical defaults)
    const shrinkSrc = `
      import { defineFlow } from "invar-ts";
      export const ArgShrinkFlow = defineFlow({
        name: "ArgShrinkFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, leaked: false }),
        invariants: {
          noLeak: ({ s }) => !s.leaked,
        },
        transitions: (t) => ({
          act: t.on({
            from: ["active"],
            args: {
              phone: ["none", "victim"] as const,
              email: ["none", "victim"] as const,
              extra: { type: "bool" },
            },
            guard: ({ args }) => args.email === "victim",
            apply: ({ s }) => ({ ...s, leaked: true }),
          }),
        }),
      });
    `;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v0514-"));
    try {
      const shrinkFile = path.join(tmpDir, "arg-shrink.flow.ts");
      fs.writeFileSync(shrinkFile, shrinkSrc, "utf8");
      const [repS] = await verifyFlowFiles([shrinkFile], { replay: true });
      assert.equal(repS.results[0].status, "violated");
      assert.equal(repS.results[0].replay?.status, "confirmed");
      assert.deepEqual(repS.results[0].trace?.steps[0].args, { phone: "none", email: "victim", extra: false });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("v0.5.15: self-ref nullable-sentinel FK, enum cardinality <= 1 + quantified-to-global enum synthesis, and per-arg --exclude", async () => {
    // 1. Self-referential nullable-sentinel FK equality: r.parent < 0 || records.envs[r.parent].org === r.org
    const selfFkSrc = `
      import { defineFlow } from "invar-ts";
      type Org = "victim" | "attacker";
      export const SelfRefFkFlow = defineFlow({
        name: "SelfRefFkFlow",
        states: ["active"] as const,
        records: {
          envs: {
            count: 3,
            initial: (i) => ({ org: (i === 0 ? "attacker" : "victim") as Org, parent: i === 2 ? 1 : -1, leaked: false }),
          },
        },
        initial: () => ({ status: "active" as const }),
        invariants: {
          noLeak: ({ records }) => records.envs.every((e) => !e.leaked),
        },
        transitions: (t) => ({
          setParent: t.on({
            from: ["active"],
            args: { caller: ["victim", "attacker"] as const, envId: { type: "index", record: "envs" }, parentId: { type: "index", record: "envs" } },
            guard: ({ records, args }) =>
              records.envs[args.envId].org === args.caller &&
              records.envs[args.parentId].org === args.caller &&
              args.parentId !== args.envId,
            apply: ({ s }) => s,
            applyRecords: { envs: { at: ({ args }) => args.envId, update: ({ record, args }) => ({ ...record, parent: args.parentId }) } },
          }),
          promote: t.on({
            from: ["active"],
            args: { caller: ["victim", "attacker"] as const, src: { type: "index", record: "envs" } },
            guard: ({ records, args }) => records.envs[args.src].org === args.caller && records.envs[args.src].parent === -1,
            apply: ({ s }) => s,
            applyRecords: {
              envs: {
                where: ({ record, args }) => record.parent === args.src,
                update: ({ record, args }) => ({ ...record, leaked: record.leaked || record.org !== args.caller }),
              },
            },
          }),
        }),
      });
    `;
    const [repFk] = await verifyFlowSource(selfFkSrc, "self-ref-fk.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repFk.results[0].status, "proven");
    assert.ok(
      repFk.results[0].autoLemmas?.some((l) => l.includes("r.parent < 0") && l.includes("records.envs[r.parent].org === r.org")),
      `expected self-ref sentinel FK auto-lemma, got ${JSON.stringify(repFk.results[0].autoLemmas)}`,
    );

    // 2. Enum cardinality (<= 1) + mixed quantified-to-global enum implication
    const cardSrc = `
      import { defineFlow } from "invar-ts";
      type GState = "purchased" | "redeemed" | "consumed" | "refunded";
      type MState = "free" | "gift" | "paid";
      export const GiftCardFlow = defineFlow({
        name: "GiftCardFlow",
        states: ["live"] as const,
        records: {
          gifts: { count: 2, initial: () => ({ status: "purchased" as GState, refunded: false }) },
        },
        initial: () => ({ status: "live" as const, member: "free" as MState }),
        invariants: {
          liveGiftKeepsAccess: ({ s, records }) => records.gifts.every((g) => g.status !== "redeemed") || s.member !== "free",
        },
        transitions: (t) => ({
          redeem: t.on({
            from: ["live"],
            args: { g: { type: "index", record: "gifts" } },
            guard: ({ s, records, args }) => records.gifts[args.g].status === "purchased" && s.member === "free",
            apply: ({ s }) => ({ ...s, member: "gift" as MState }),
            applyRecords: { gifts: { at: ({ args }) => args.g, update: ({ record }) => ({ ...record, status: "redeemed" as GState }) } },
          }),
          consume: t.on({
            from: ["live"],
            args: { g: { type: "index", record: "gifts" } },
            guard: ({ records, args }) => records.gifts[args.g].status === "redeemed",
            apply: ({ s }) => ({ ...s, member: (s.member === "gift" ? "free" : s.member) as MState }),
            applyRecords: { gifts: { at: ({ args }) => args.g, update: ({ record }) => ({ ...record, status: "consumed" as GState }) } },
          }),
          goPaid: t.on({
            from: ["live"],
            guard: ({ s }) => s.member !== "paid",
            apply: ({ s }) => ({ ...s, member: "paid" as MState }),
            applyRecords: { gifts: { where: ({ record }) => record.status === "redeemed", update: ({ record }) => ({ ...record, status: "consumed" as GState }) } },
          }),
          refund: t.on({
            from: ["live"],
            args: { g: { type: "index", record: "gifts" } },
            guard: ({ records, args }) => !records.gifts[args.g].refunded,
            apply: ({ s, records, args }) => ({
              ...s,
              member: (records.gifts[args.g].status === "redeemed" && s.member === "gift" ? "free" : s.member) as MState,
            }),
            applyRecords: { gifts: { at: ({ args }) => args.g, update: () => ({ status: "refunded" as GState, refunded: true }) } },
          }),
        }),
      });
    `;
    const [repCard] = await verifyFlowSource(cardSrc, "gift-card.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repCard.results[0].status, "proven");
    assert.ok(
      repCard.results[0].autoLemmas?.some((l) => l.includes(".length <= 1")),
      `expected cardinality <= 1 auto-lemma, got ${JSON.stringify(repCard.results[0].autoLemmas)}`,
    );

    // 3. Per-arg --exclude: request[route=r1] suppresses r1 and surfaces r2
    const argExclSrc = `
      import { defineFlow } from "invar-ts";
      export const ArgExcludeFlow = defineFlow({
        name: "ArgExcludeFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, bad: false }),
        invariants: { noBad: ({ s }) => !s.bad },
        transitions: (t) => ({
          request: t.on({
            from: ["active"],
            args: { route: ["r1", "r2", "safe"] as const },
            apply: ({ s, args }) => ({ ...s, bad: s.bad || args.route !== "safe" }),
          }),
        }),
      });
    `;
    const [repEx1] = await verifyFlowSource(argExclSrc, "arg-exclude.flow.ts", {
      replay: false,
      excludeTransitions: ["request[route=r1]"],
    });
    assert.equal(repEx1.results[0].status, "violated");
    assert.equal(repEx1.results[0].trace?.steps[0].args?.route, "r2");
    assert.deepEqual(repEx1.excludedTransitions, ["request[route=r1]"]);

    const [repEx2] = await verifyFlowSource(argExclSrc, "arg-exclude.flow.ts", {
      replay: false,
      excludeTransitions: ["request[route=r1]", "request[route=r2]"],
    });
    assert.equal(repEx2.results[0].status, "proven");
    assert.equal(repEx2.reachability[0].reachable, true);
  });

  test("v0.5.16: strict unknown keys, arg-exclude shrinking, quantified enum-eq/param-eq/global-enum-bool synthesis", async () => {
    // 1. Strict unknown-key rejection on transitions (e.g. applyActors typo), defineFlow, and applyRecords
    const badTransitionKeySrc = `
      import { defineFlow } from "invar-ts";
      export const BadKeyFlow = defineFlow({
        name: "BadKeyFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const }),
        invariants: { ok: () => true },
        transitions: (t) => ({
          step: t.on({
            from: ["active"],
            apply: ({ s }) => s,
            applyActors: {},
          } as any),
        }),
      });
    `;
    await assert.rejects(
      () => verifyFlowSource(badTransitionKeySrc, "bad-key.flow.ts", { replay: false }),
      /Unknown property "applyActors"/,
    );

    const badTopKeySrc = `
      import { defineFlow } from "invar-ts";
      export const BadTopKeyFlow = defineFlow({
        name: "BadTopKeyFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const }),
        invariants: { ok: () => true },
        transitions: (t) => ({ step: t.on({ from: ["active"], apply: ({ s }) => s }) }),
        bogusConfig: true,
      } as any);
    `;
    await assert.rejects(
      () => verifyFlowSource(badTopKeySrc, "bad-top-key.flow.ts", { replay: false }),
      /Unknown property "bogusConfig"/,
    );

    // 2. Counterexample arg shrinking must never revert an arg to a value excluded by --exclude t[arg=val]
    const shrinkExclSrc = `
      import { defineFlow } from "invar-ts";
      export const ShrinkExcludeFlow = defineFlow({
        name: "ShrinkExcludeFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, leaked: false }),
        invariants: { noLeak: ({ s }) => !s.leaked },
        transitions: (t) => ({
          update: t.on({
            from: ["active"],
            args: { role: ["admin", "editor", "viewer"] as const },
            guard: ({ args }) => args.role !== "viewer",
            apply: ({ s }) => ({ ...s, leaked: true }),
          }),
        }),
      });
    `;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v0516-"));
    try {
      const tmpFile = path.join(tmpDir, "shrink-excl.flow.ts");
      fs.writeFileSync(tmpFile, shrinkExclSrc, "utf8");
      const [repShrink] = await verifyFlowFiles([tmpFile], {
        replay: true,
        excludeTransitions: ["update[role=admin]"],
      });
      assert.equal(repShrink.results[0].status, "violated");
      assert.equal(repShrink.results[0].trace?.steps[0].args?.role, "editor");
      assert.equal(repShrink.results[0].replay?.status, "confirmed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. Same-row quantified enum equality (records.addons.every(r => r.boundTo === r.dest))
    const enumEqSrc = `
      import { defineFlow } from "invar-ts";
      type Dest = "vendor" | "other";
      export const AddonRetargetFlow = defineFlow({
        name: "AddonRetargetFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" } },
        records: {
          addons: { count: 2, initial: () => ({ dest: "vendor" as Dest, boundTo: "vendor" as Dest }) },
        },
        initial: () => ({ status: "active" as const, leaked: false }),
        invariants: { noLeak: ({ s }) => !s.leaked },
        transitions: (t) => ({
          update: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "addons" }, newDest: ["vendor", "other"] as const, retyped: { type: "bool" } },
            guard: ({ p, args, records }) => !p.fixEnabled || args.retyped || args.newDest === records.addons[args.id].dest,
            apply: ({ s }) => s,
            applyRecords: {
              addons: {
                at: ({ args }) => args.id,
                update: ({ record, args }) => ({
                  dest: args.newDest as Dest,
                  boundTo: args.retyped ? (args.newDest as Dest) : record.boundTo,
                }),
              },
            },
          }),
          fire: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "addons" } },
            apply: ({ s, records, args }) => ({
              ...s,
              leaked: s.leaked || records.addons[args.id].dest !== records.addons[args.id].boundTo,
            }),
          }),
        }),
      });
    `;
    const [repEnumEq] = await verifyFlowSource(enumEqSrc, "enum-eq.flow.ts", {
      replay: false,
      kInduction: 1,
      assume: { fixEnabled: true },
    });
    assert.equal(repEnumEq.results[0].status, "proven");
    assert.ok(
      repEnumEq.results[0].autoLemmas?.some((l) => l.includes("records.addons.every(") && l.includes("boundTo") && l.includes("dest")),
      `expected quantified same-row enum-eq auto-lemma, got ${JSON.stringify(repEnumEq.results[0].autoLemmas)}`,
    );

    // 4. Quantified bool-guarded param bound (!r.live || r.role <= p.cap) & global-enum-to-record-bool (s.plan !== "free" || !r.perk)
    const paramAndGlobalSrc = `
      import { defineFlow } from "invar-ts";
      type Plan = "pro" | "free";
      export const PlanAndCapFlow = defineFlow({
        name: "PlanAndCapFlow",
        states: ["active"] as const,
        params: { cap: { type: "int", min: 1, max: 3 } },
        records: {
          items: { count: 2, initial: () => ({ live: false, role: 1, perk: false }) },
        },
        initial: () => ({ status: "active" as const, plan: "pro" as Plan, badRole: false, badPerk: false }),
        invariants: {
          noBadRole: ({ s }) => !s.badRole,
          noBadPerk: ({ s }) => !s.badPerk,
        },
        transitions: (t) => ({
          mint: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "items" } },
            apply: ({ s }) => s,
            applyRecords: {
              items: {
                at: ({ args }) => args.id,
                update: ({ record, p }) => ({ ...record, live: true, role: p.cap }),
              },
            },
          }),
          enablePerk: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "items" } },
            guard: ({ s }) => s.plan === "pro",
            apply: ({ s }) => s,
            applyRecords: {
              items: { at: ({ args }) => args.id, update: ({ record }) => ({ ...record, perk: true }) },
            },
          }),
          downgrade: t.on({
            from: ["active"],
            guard: ({ s }) => s.plan === "pro",
            apply: ({ s }) => ({ ...s, plan: "free" as Plan }),
            applyRecords: {
              items: { all: true, update: ({ record }) => ({ ...record, perk: false }) },
            },
          }),
          use: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "items" } },
            apply: ({ s, p, records, args }) => ({
              ...s,
              badRole: s.badRole || (records.items[args.id].live && records.items[args.id].role > p.cap),
              badPerk: s.badPerk || (s.plan === "free" && records.items[args.id].perk),
            }),
          }),
        }),
      });
    `;
    const [repPG] = await verifyFlowSource(paramAndGlobalSrc, "param-global.flow.ts", {
      replay: false,
      kInduction: 1,
    });
    assert.equal(repPG.results[0].status, "proven");
    assert.equal(repPG.results[1].status, "proven");
    assert.ok(
      repPG.results[0].autoLemmas?.some((l) => l.includes("records.items.every(") && l.includes("p.cap")),
      `expected quantified bool-guarded param auto-lemma, got ${JSON.stringify(repPG.results[0].autoLemmas)}`,
    );
    assert.ok(
      repPG.results[1].autoLemmas?.some((l) => l.includes("records.items.every(") && l.includes('s.plan !== "free"')),
      `expected quantified global-enum-to-record-bool auto-lemma, got ${JSON.stringify(repPG.results[1].autoLemmas)}`,
    );
  });

  test("v0.5.17: strict string enums, malformed defineFlow diagnostic, early-return if blocks, state-conditioned --exclude, and actor-to-record FK synthesis", async () => {
    // 1. Numeric enum args/params rejected loudly instead of stringified
    const numEnumSrc = `
      import { defineFlow } from "invar-ts";
      export const NumEnumFlow = defineFlow({
        name: "NumEnumFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, bits: 0 }),
        invariants: { ok: () => true },
        transitions: (t) => ({
          set: t.on({
            from: ["active"],
            args: { newBits: { enum: [0, 1, 15] as const } },
            apply: ({ s, args }) => ({ ...s, bits: args.newBits as any }),
          }),
        }),
      });
    `;
    await assert.rejects(
      () => verifyFlowSource(numEnumSrc, "num-enum.flow.ts", { replay: false }),
      /Enum values in args\.newBits\.enum must be string literals/,
    );

    // 2. Malformed defineFlow("name", { ... }) rejected loudly instead of returning []
    const badCallSrc = `
      import { defineFlow } from "invar-ts";
      export const BadCall = (defineFlow as any)("WrongArity", { states: ["a"] });
    `;
    await assert.rejects(
      () => verifyFlowSource(badCallSrc, "bad-call.flow.ts", { replay: false }),
      /defineFlow\(\.\.\.\) expects a single config object literal/,
    );

    // 3. Early-return if / else-if statements inside guard & apply block bodies + state-conditioned --exclude
    const ifAndStateExclSrc = `
      import { defineFlow } from "invar-ts";
      type Stage = "idle" | "deleted" | "published";
      export const EarlyReturnAndStateExcludeFlow = defineFlow({
        name: "EarlyReturnAndStateExcludeFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, stage: "idle" as Stage, pending: false, bad: false }),
        invariants: { noBad: ({ s }) => !s.bad },
        transitions: (t) => ({
          startFlow: t.on({
            from: ["active"],
            guard: ({ s }) => {
              if (s.pending) return false;
              if (s.stage === "published") {
                return false;
              }
              return true;
            },
            apply: ({ s }) => {
              if (s.stage === "deleted") {
                return { ...s, pending: true, bad: true };
              } else {
                return { ...s, pending: true };
              }
            },
          }),
          retargetDelete: t.on({
            from: ["active"],
            guard: ({ s }) => s.stage === "idle",
            apply: ({ s }) => ({ ...s, stage: "deleted" as Stage }),
          }),
          finish: t.on({
            from: ["active"],
            guard: ({ s }) => s.pending && s.stage === "deleted",
            apply: ({ s }) => ({ ...s, pending: false, bad: true }),
          }),
        }),
      });
    `;
    const [repIfDefault] = await verifyFlowSource(ifAndStateExclSrc, "early-return.flow.ts", { replay: false });
    assert.equal(repIfDefault.results[0].status, "violated");
    assert.equal(repIfDefault.results[0].trace?.steps[0].action, "retargetDelete");
    assert.equal(repIfDefault.results[0].trace?.steps[1].action, "startFlow");

    const [repIfExcl] = await verifyFlowSource(ifAndStateExclSrc, "early-return.flow.ts", {
      replay: false,
      excludeTransitions: ["startFlow[s.stage=deleted]"],
    });
    assert.equal(repIfExcl.results[0].status, "violated");
    // Secondary trace starts in idle, then retargetDelete, then finish!
    assert.equal(repIfExcl.results[0].trace?.steps[0].action, "startFlow");
    assert.equal(repIfExcl.results[0].trace?.steps[1].action, "retargetDelete");
    assert.equal(repIfExcl.results[0].trace?.steps[2].action, "finish");
    assert.equal(repIfExcl.reachability.find((r) => r.transition === "startFlow")?.reachable, true);

    // 4. Quantified enum-to-zero + actor-to-record FK Houdini synthesis (Jackson DSync lock/batch pattern)
    const actorFkSrc = `
      import { defineFlow } from "invar-ts";
      type WStage = "idle" | "acquired" | "fetched";
      type BStatus = "pending" | "processing" | "delivered" | "failed";
      export const ActorBatchQueueFlow = defineFlow({
        name: "ActorBatchQueueFlow",
        states: ["active"] as const,
        initial: () => ({ status: "active" as const, lockHolder: -1, running: false }),
        actors: {
          worker: { count: 2, initial: { stage: "idle" as WStage, heldBatch: 0 } },
        },
        records: {
          batches: { count: 2, initial: () => ({ status: "pending" as BStatus, deliveries: 0 }) },
        },
        invariants: {
          atMostOnce: ({ records }) => records.batches.every((b) => b.deliveries <= 1),
        },
        transitions: (t) => ({
          acquire: t.on({
            from: ["active"],
            actor: "worker",
            guard: ({ s, actor }) => actor.stage === "idle" && !s.running && s.lockHolder === -1,
            apply: ({ s, actorIndex }) => ({ ...s, lockHolder: actorIndex, running: true }),
            applyActor: ({ actor }) => ({ ...actor, stage: "acquired" as WStage }),
          }),
          fetch: t.on({
            from: ["active"],
            actor: "worker",
            args: { bid: { type: "index", record: "batches" } },
            guard: ({ actor, records, args }) =>
              actor.stage === "acquired" && (records.batches[args.bid].status === "pending" || records.batches[args.bid].status === "failed"),
            apply: ({ s }) => s,
            applyActor: ({ actor, args }) => ({ ...actor, stage: "fetched" as WStage, heldBatch: args.bid }),
            applyRecords: { batches: { at: ({ args }) => args.bid, update: ({ record }) => ({ ...record, status: "processing" as BStatus }) } },
          }),
          deliver: t.on({
            from: ["active"],
            actor: "worker",
            guard: ({ actor }) => actor.stage === "fetched",
            apply: ({ s, actorIndex }) => ({ ...s, lockHolder: s.lockHolder === actorIndex ? -1 : s.lockHolder, running: false }),
            applyActor: ({ actor }) => ({ ...actor, stage: "idle" as WStage }),
            applyRecords: { batches: { at: ({ actor }) => actor.heldBatch, update: ({ record }) => ({ status: "delivered" as BStatus, deliveries: record.deliveries + 1 }) } },
          }),
          fail: t.on({
            from: ["active"],
            actor: "worker",
            guard: ({ actor }) => actor.stage === "fetched",
            apply: ({ s, actorIndex }) => ({ ...s, lockHolder: s.lockHolder === actorIndex ? -1 : s.lockHolder, running: false }),
            applyActor: ({ actor }) => ({ ...actor, stage: "idle" as WStage }),
            applyRecords: { batches: { at: ({ actor }) => actor.heldBatch, update: ({ record }) => ({ ...record, status: "failed" as BStatus }) } },
          }),
        }),
      });
    `;
    const [repAFk] = await verifyFlowSource(actorFkSrc, "actor-fk.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repAFk.results[0].status, "proven");
    assert.ok(
      repAFk.results[0].autoLemmas?.some((l) => l.includes("records.batches.every(") && l.includes("deliveries === 0")),
      `expected quantified enum-to-zero auto-lemma, got ${JSON.stringify(repAFk.results[0].autoLemmas)}`,
    );
    assert.ok(
      repAFk.results[0].autoLemmas?.some((l) => l.includes("actors.worker.every(") && l.includes("records.batches[a.heldBatch]")),
      `expected actor-to-record FK auto-lemma, got ${JSON.stringify(repAFk.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.18: nested early-return if, callback if-blocks, counter===filter.length & state-to-enum synthesis", async () => {
    // 1. Nested early-return `if` without else + early-return `if` inside `.filter(...)` callback
    const nestedIfAndCbSrc = `
      import { defineFlow } from "invar-ts";
      export const NestedIfAndCbFlow = defineFlow({
        name: "NestedIfAndCbFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" } },
        records: {
          members: { count: 2, initial: () => ({ active: true }) },
        },
        initial: () => ({ status: "active" as const, tag: "sub_b" as "sub_a" | "sub_b", clobbered: false }),
        invariants: {
          noClobber: ({ s }) => !s.clobbered,
          atLeastOneActive: ({ records }) =>
            records.members.filter((m) => {
              if (!m.active) return false;
              return true;
            }).length >= 1,
        },
        transitions: (t) => ({
          staleWebhook: t.on({
            from: ["active"],
            apply: ({ s, p }) => {
              if (p.fixEnabled) {
                if (s.tag !== "sub_a") {
                  return { ...s };
                }
              }
              return { ...s, clobbered: true };
            },
          }),
          deactivate: t.on({
            from: ["active"],
            args: { uid: { type: "index", record: "members" } },
            guard: ({ records, args }) =>
              records.members.filter((m, idx) => {
                if (idx === args.uid) return false;
                return m.active;
              }).length >= 1,
            apply: ({ s }) => s,
            applyRecords: { members: { at: ({ args }) => args.uid, update: () => ({ active: false }) } },
          }),
        }),
      });
    `;
    const [repNestedBug] = await verifyFlowSource(nestedIfAndCbSrc, "nested-if.flow.ts", {
      replay: false, assume: { fixEnabled: false },
    });
    assert.equal(repNestedBug.results[0].status, "violated");
    assert.equal(repNestedBug.results[1].status, "proven");

    const [repNestedFix] = await verifyFlowSource(nestedIfAndCbSrc, "nested-if.flow.ts", {
      replay: false, assume: { fixEnabled: true },
    });
    assert.equal(repNestedFix.results[0].status, "proven");
    assert.equal(repNestedFix.results[1].status, "proven");

    // 2. Global counter === actors.G.filter(a => a.stage === "awaiting").length + sum bound
    const rateLimitSrc = `
      import { defineFlow } from "invar-ts";
      type RStage = "idle" | "awaiting";
      export const InflightRateLimitFlow = defineFlow({
        name: "InflightRateLimitFlow",
        states: ["active"] as const,
        params: { limit: { type: "int", min: 1, max: 3 } },
        actors: { req: { count: 3, initial: { stage: "idle" as RStage } } },
        initial: () => ({ status: "active" as const, fails: 0, inflight: 0, evaluated: 0 }),
        invariants: { withinLimit: ({ s, p }) => s.evaluated <= p.limit },
        transitions: (t) => ({
          start: t.on({
            from: ["active"],
            actor: "req",
            guard: ({ s, p, actor }) => actor.stage === "idle" && s.fails + s.inflight < p.limit,
            apply: ({ s }) => ({ ...s, inflight: s.inflight + 1 }),
            applyActor: () => ({ stage: "awaiting" as RStage }),
          }),
          fail: t.on({
            from: ["active"],
            actor: "req",
            guard: ({ actor }) => actor.stage === "awaiting",
            apply: ({ s }) => ({ ...s, inflight: s.inflight - 1, fails: s.fails + 1, evaluated: s.evaluated + 1 }),
            applyActor: () => ({ stage: "idle" as RStage }),
          }),
        }),
      });
    `;
    const [repRate] = await verifyFlowSource(rateLimitSrc, "inflight-rate.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repRate.results[0].status, "proven");
    assert.ok(
      repRate.results[0].autoLemmas?.some((l) => l.includes("s.inflight === actors.req.filter(")),
      `expected counter === filter.length auto-lemma, got ${JSON.stringify(repRate.results[0].autoLemmas)}`,
    );

    // 3. State-to-enum implication: s.status !== "ready" || s.policy === "bound"
    const stateEnumSrc = `
      import { defineFlow } from "invar-ts";
      type Pol = "none" | "open" | "bound";
      export const StateToEnumFlow = defineFlow({
        name: "StateToEnumFlow",
        states: ["init", "ready"] as const,
        initial: () => ({ status: "init" as "init" | "ready", policy: "none" as Pol, bad: false }),
        invariants: { noBad: ({ s }) => !s.bad },
        transitions: (t) => ({
          createBound: t.on({
            from: ["init"],
            to: "ready",
            apply: ({ s }) => ({ ...s, policy: "bound" as Pol }),
          }),
          use: t.on({
            from: ["ready"],
            apply: ({ s }) => ({ ...s, bad: s.bad || s.policy !== "bound" }),
          }),
        }),
      });
    `;
    const [repSE] = await verifyFlowSource(stateEnumSrc, "state-enum.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repSE.results[0].status, "proven");
    assert.ok(
      repSE.results[0].autoLemmas?.some((l) => l.includes('s.status !== "ready"') && l.includes('s.policy === "bound"')),
      `expected state-to-enum auto-lemma, got ${JSON.stringify(repSE.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.19: invariant early-return if, trailing const after nested if, record-field --exclude, sentinel-count & zero-guarded eq synthesis", async () => {
    // 1. Early-return if in invariants + trailing const after nested if without else + record-field --exclude
    const ifAndRecExclSrc = `
      import { defineFlow } from "invar-ts";
      export const InvIfAndRecExclFlow = defineFlow({
        name: "InvIfAndRecExclFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" } },
        records: {
          items: { count: 2, initial: (i) => ({ locked: i === 0 }) },
        },
        initial: () => ({ status: "active" as const, flagA: true, flagB: false, leaked: false }),
        invariants: {
          noLeak: ({ s }) => {
            if (!s.leaked) return true;
            return false;
          },
        },
        transitions: (t) => ({
          act: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "items" } },
            apply: ({ s, p, records, args }) => {
              if (p.fixEnabled) {
                if (s.flagA) {
                  return s;
                }
              }
              const hitLocked = records.items[args.id].locked;
              return { ...s, leaked: s.leaked || hitLocked || !hitLocked };
            },
          }),
          unlock0: t.on({
            from: ["active"],
            apply: ({ s }) => s,
            applyRecords: { items: { at: () => 0, update: () => ({ locked: false }) } },
          }),
        }),
      });
    `;
    const [repInvFix] = await verifyFlowSource(ifAndRecExclSrc, "inv-if.flow.ts", {
      replay: false, assume: { fixEnabled: true },
    });
    assert.equal(repInvFix.results[0].status, "proven");

    const [repRecExcl] = await verifyFlowSource(ifAndRecExclSrc, "inv-if.flow.ts", {
      replay: false,
      assume: { fixEnabled: false },
      excludeTransitions: ["act[records.items[0].locked=true]"],
    });
    assert.equal(repRecExcl.results[0].status, "violated");
    // Must unlock0 first because act is excluded while records.items[0].locked === true
    assert.equal(repRecExcl.results[0].trace?.steps[0].action, "unlock0");
    assert.equal(repRecExcl.results[0].trace?.steps[1].action, "act");

    // 2. Sentinel-int count conservation: s.registered === records.slots.filter(r => r.owner >= 0).length
    const sentinelCountSrc = `
      import { defineFlow } from "invar-ts";
      export const SentinelCountFlow = defineFlow({
        name: "SentinelCountFlow",
        states: ["active"] as const,
        records: { slots: { count: 2, initial: () => ({ owner: -1 }) } },
        initial: () => ({ status: "active" as const, registered: 0 }),
        invariants: { bounded: ({ s }) => s.registered <= 2 && s.registered >= 0 },
        transitions: (t) => ({
          claim: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "slots" }, ws: { type: "int", min: 0, max: 1 } },
            guard: ({ records, args }) => records.slots[args.id].owner === -1,
            apply: ({ s }) => ({ ...s, registered: s.registered + 1 }),
            applyRecords: { slots: { at: ({ args }) => args.id, update: ({ args }) => ({ owner: args.ws }) } },
          }),
        }),
      });
    `;
    const [repSC] = await verifyFlowSource(sentinelCountSrc, "sentinel-count.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repSC.results[0].status, "proven");
    assert.ok(
      repSC.results[0].autoLemmas?.some((l) => l.includes("s.registered === records.slots.filter(")),
      `expected sentinel-count auto-lemma, got ${JSON.stringify(repSC.results[0].autoLemmas)}`,
    );

    // 3. Zero-guarded int equality: s.submits === 0 || s.dbWin === s.curWin
    const zeroEqSrc = `
      import { defineFlow } from "invar-ts";
      export const ZeroGuardedEqFlow = defineFlow({
        name: "ZeroGuardedEqFlow",
        states: ["active"] as const,
        params: { cap: { type: "int", min: 1, max: 3 } },
        initial: () => ({ status: "active" as const, curWin: 1, dbWin: 0, dbCount: 0, submits: 0 }),
        invariants: { withinCap: ({ s, p }) => s.submits <= p.cap },
        transitions: (t) => ({
          advance: t.on({
            from: ["active"],
            apply: ({ s }) => ({ ...s, curWin: s.curWin + 1, submits: 0 }),
          }),
          submit: t.on({
            from: ["active"],
            guard: ({ s, p }) => s.dbWin < s.curWin || s.dbCount < p.cap,
            apply: ({ s }) =>
              s.dbWin < s.curWin
                ? { ...s, dbWin: s.curWin, dbCount: 1, submits: s.submits + 1 }
                : { ...s, dbCount: s.dbCount + 1, submits: s.submits + 1 },
          }),
        }),
      });
    `;
    const [repZE] = await verifyFlowSource(zeroEqSrc, "zero-eq.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repZE.results[0].status, "proven");
    assert.ok(
      repZE.results[0].autoLemmas?.some((l) => l.includes("s.submits === 0") && l.includes("s.curWin") && l.includes("s.dbWin")),
      `expected zero-guarded eq auto-lemma, got ${JSON.stringify(repZE.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.20: fail-fast status/state validation, single-string from, branch-scoped const, & record-vs-global Houdini synthesis", async () => {
    // 1. Fail loudly when multi-state initial omits status or uses an undeclared state in initial/from/to
    const missingStatusSrc = `
      import { defineFlow } from "invar-ts";
      export const BadMissingStatus = defineFlow({
        name: "BadMissingStatus",
        states: ["ready", "done"] as const,
        initial: () => ({ x: 0 }) as any,
        invariants: { ok: ({ s }) => s.x >= 0 },
        transitions: { noop: { from: ["ready"], apply: ({ s }) => s } },
      });
    `;
    await assert.rejects(
      () => verifyFlowSource(missingStatusSrc, "missing-status.flow.ts", { replay: false }),
      /Missing "status" field in \[BadMissingStatus\]\.initial/,
    );

    const badFromSrc = `
      import { defineFlow } from "invar-ts";
      export const BadFromState = defineFlow({
        name: "BadFromState",
        states: ["ready"] as const,
        initial: () => ({ status: "ready" as const, x: 0 }),
        invariants: { ok: ({ s }) => s.x >= 0 },
        transitions: { noop: { from: "typo" as any, apply: ({ s }) => s } },
      });
    `;
    await assert.rejects(
      () => verifyFlowSource(badFromSrc, "bad-from.flow.ts", { replay: false }),
      /Unknown state "typo" in noop\.from/,
    );

    // 2. Single-string from: "active" + branch-scoped const inside if/else branches (including callbacks & same-name siblings)
    const branchConstSrc = `
      import { defineFlow } from "invar-ts";
      export const BranchConstFlow = defineFlow({
        name: "BranchConstFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" } },
        records: { items: { count: 2, initial: () => ({ active: false }) } },
        initial: () => ({ status: "active" as const, limit: 1 }),
        invariants: {
          withinLimit: ({ s, records }) => records.items.filter((m) => m.active).length <= s.limit,
        },
        transitions: (t) => ({
          activate: t.on({
            from: "active",
            args: { id: { type: "index", record: "items" } },
            guard: ({ s, p, records, args }) => {
              if (records.items[args.id].active) return false;
              if (p.fixEnabled) {
                const activeCount = records.items.filter((m) => m.active).length;
                if (activeCount + 1 > s.limit) return false;
              } else {
                const activeCount = 0;
                if (activeCount < 0) return false;
              }
              return true;
            },
            apply: ({ s }) => s,
            applyRecords: { items: { at: ({ args }) => args.id, update: () => ({ active: true }) } },
          }),
        }),
      });
    `;
    const [repBCBug] = await verifyFlowSource(branchConstSrc, "branch-const.flow.ts", {
      replay: false, assume: { fixEnabled: false },
    });
    assert.equal(repBCBug.results[0].status, "violated");
    const [repBCFix] = await verifyFlowSource(branchConstSrc, "branch-const.flow.ts", {
      replay: false, assume: { fixEnabled: true },
    });
    assert.equal(repBCFix.results[0].status, "proven");

    // 3. Record-bool-guarded record-int vs global-int (!r.alive || r.issuedAt > s.revokedAt) & 3-literal (!s.totp || !r.alive || r.passedTotp)
    const epochTotpSrc = `
      import { defineFlow } from "invar-ts";
      export const EpochTotpFlow = defineFlow({
        name: "EpochTotpFlow",
        states: ["active"] as const,
        records: {
          sessions: { count: 2, initial: () => ({ alive: false, issuedAt: 0, passedTotp: false }) },
        },
        initial: () => ({
          status: "active" as const,
          clock: 1,
          revokedAt: 0,
          totp: false,
          usedStale: false,
          usedPreTotp: false,
        }),
        invariants: {
          noStale: ({ s }) => !s.usedStale,
          noPreTotp: ({ s }) => !s.usedPreTotp,
        },
        transitions: (t) => ({
          login: t.on({
            from: "active",
            args: { sid: { type: "index", record: "sessions" } },
            guard: ({ s, records, args }) => !records.sessions[args.sid].alive && s.clock < 10,
            apply: ({ s }) => ({ ...s, clock: s.clock + 1 }),
            applyRecords: {
              sessions: {
                at: ({ args }) => args.sid,
                update: ({ s }) => ({ alive: true, issuedAt: s.clock, passedTotp: s.totp }),
              },
            },
          }),
          revokeAll: t.on({
            from: "active",
            guard: ({ s }) => s.clock < 10,
            apply: ({ s }) => ({ ...s, revokedAt: s.clock, clock: s.clock + 1 }),
            applyRecords: {
              sessions: { all: true, update: ({ record }) => ({ ...record, alive: false }) },
            },
          }),
          enableTotp: t.on({
            from: "active",
            args: { sid: { type: "index", record: "sessions" } },
            guard: ({ s, records, args }) => !s.totp && records.sessions[args.sid].alive && s.clock < 10,
            apply: ({ s }) => ({ ...s, totp: true, clock: s.clock + 1 }),
            applyRecords: {
              sessions: {
                all: true,
                update: ({ record, index, args }) =>
                  index === args.sid ? { ...record, passedTotp: true } : { ...record, alive: false },
              },
            },
          }),
          useSession: t.on({
            from: "active",
            args: { sid: { type: "index", record: "sessions" } },
            guard: ({ records, args }) => records.sessions[args.sid].alive,
            apply: ({ s, records, args }) => {
              const sess = records.sessions[args.sid];
              return {
                ...s,
                usedStale: s.usedStale || sess.issuedAt <= s.revokedAt,
                usedPreTotp: s.usedPreTotp || (s.totp && !sess.passedTotp),
              };
            },
          }),
        }),
      });
    `;
    const [repET] = await verifyFlowSource(epochTotpSrc, "epoch-totp.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repET.results[0].status, "proven");
    assert.equal(repET.results[1].status, "proven");
    assert.ok(
      repET.results[0].autoLemmas?.some((l) => l.includes("r.issuedAt") && l.includes("s.revokedAt")),
      `expected record-int vs global-int auto-lemma, got ${JSON.stringify(repET.results[0].autoLemmas)}`,
    );
    assert.ok(
      repET.results[1].autoLemmas?.some((l) => l.includes("!s.totp") && l.includes("!r.alive") && l.includes("r.passedTotp")),
      `expected 3-literal global-bool + record-bool auto-lemma, got ${JSON.stringify(repET.results[1].autoLemmas)}`,
    );
  });

  test("v0.5.21: 1-state status auto-defaulting (Z3 + JS runtime) & whole-records/actors pure helper arguments", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v0521-"));
    try {
      const flowFile = path.join(tmpDir, "whole-records-helper.flow.ts");
      const src = `
        import { defineFlow } from "invar-ts";
        const canGrant = (
          recs: { roles: readonly { admin: boolean }[]; teams: readonly { roleId: number }[] },
          acts: { req: readonly { authed: boolean }[] },
          teamId: number,
        ) => acts.req.some((a) => a.authed) && recs.roles[recs.teams[teamId].roleId].admin;

        export const WholeRecordsHelperFlow = defineFlow({
          name: "WholeRecordsHelperFlow",
          states: ["active"] as const,
          params: { fixEnabled: { type: "bool" } },
          actors: { req: { count: 1, initial: { authed: true } } },
          records: {
            roles: { count: 2, initial: (i) => ({ admin: i === 0 }) },
            teams: { count: 2, initial: (i) => ({ roleId: i }) },
          },
          // status intentionally omitted on 1-state flow!
          initial: () => ({ escalated: false }),
          invariants: {
            noEscalation: ({ s }) => !s.escalated,
          },
          transitions: (t) => ({
            grant: t.on({
              from: "active",
              args: { tid: { type: "index", record: "teams" } },
              guard: ({ p, records, actors, args }) => !p.fixEnabled || canGrant(records, actors, args.tid),
              apply: ({ s, records, actors, args }) => ({
                ...s,
                escalated: s.escalated || !canGrant(records, actors, args.tid),
              }),
            }),
          }),
        });
      `;
      fs.writeFileSync(flowFile, src, "utf8");
      const [repBug] = await verifyFlowFiles([flowFile], {
        replay: true,
        assume: { fixEnabled: false },
      });
      assert.equal(repBug.results[0].status, "violated");
      assert.equal(repBug.results[0].replay?.status, "confirmed");

      const [repFix] = await verifyFlowFiles([flowFile], {
        replay: true,
        assume: { fixEnabled: true },
      });
      assert.equal(repFix.results[0].status, "proven");
      assert.ok(repFix.reachability.every((r) => r.reachable), "expected grant to remain reachable");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("v0.5.22: SSA let lowering across if/else, multi-actor default maxDepth=8, & CLI --expect-violated", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v0522-"));
    try {
      const flowFile = path.join(tmpDir, "ssa-let-and-depth.flow.ts");
      const src = `
        import { defineFlow } from "invar-ts";
        export const SsaLetFlow = defineFlow({
          name: "SsaLetFlow",
          states: ["active"] as const,
          params: { fixEnabled: { type: "bool" }, naiveFix: { type: "bool" } },
          actors: { req: { count: 1, initial: { busy: false } } },
          initial: () => ({ leaked: false, count: 0 }),
          invariants: {
            neverLeaked: ({ s }) => !s.leaked,
          },
          transitions: (t) => ({
            rescope: t.on({
              from: "active",
              actor: "req",
              args: { role: ["project_admin", "super_admin"] as const },
              apply: ({ s, p, args }) => {
                let redacted = false;
                let bonus = 1;
                if (p.fixEnabled) {
                  redacted = true;
                  bonus += 1;
                } else if (p.naiveFix) {
                  redacted = false;
                }
                const isLeaked = args.role === "project_admin" && !redacted;
                return { ...s, leaked: s.leaked || isLeaked, count: s.count + bonus };
              },
            }),
          }),
        });
      `;
      fs.writeFileSync(flowFile, src, "utf8");

      const [repBug] = await verifyFlowFiles([flowFile], {
        replay: true,
        assume: { fixEnabled: false, naiveFix: true },
      });
      assert.equal(repBug.maxDepth, 8, "multi-actor flows should default to maxDepth=8");
      assert.equal(repBug.results[0].status, "violated");
      assert.equal(repBug.results[0].replay?.status, "confirmed");

      const [repFix] = await verifyFlowFiles([flowFile], {
        replay: true,
        assume: { fixEnabled: true, naiveFix: false },
      });
      assert.equal(repFix.results[0].status, "proven");

      // CLI --expect-violated exits 0 when violated and 1 when proven
      const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");
      const okOut = execFileSync(process.execPath, [
        cliPath, "verify", flowFile, "--assume", "fixEnabled=false,naiveFix=false", "--expect-violated",
      ], { encoding: "utf8" });
      assert.match(okOut, /--expect-violated satisfied/);
      assert.match(okOut, /max-depth 8/);

      assert.throws(() => {
        execFileSync(process.execPath, [
          cliPath, "verify", flowFile, "--assume", "fixEnabled=true,naiveFix=false", "--expect-violated",
        ], { encoding: "utf8", stdio: "pipe" });
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("v0.5.23: anti-vacuity --assume + --exclude attribution & enum-FK / affine-actor / sentinel-lock Houdini templates", async () => {
    // 1. 3-term affine conservation with actor-stage count + accurate --assume + partial --exclude attribution
    const rateLimitSrc = `
      import { defineFlow } from "invar-ts";
      export const RateLimitAffineFlow = defineFlow({
        name: "RateLimitAffineFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" }, quota: { type: "int", min: 1, max: 3 } },
        actors: { req: { count: 2, initial: { stage: "idle" as "idle" | "verifying" } } },
        initial: (p) => ({ tokens: p.quota, completed: 0 }),
        invariants: {
          withinQuota: ({ s, p }) => s.completed <= p.quota,
        },
        transitions: (t) => ({
          enter: t.on({
            from: "active",
            actor: "req",
            guard: ({ s, p, actor }) => actor.stage === "idle" && (p.fixEnabled ? s.tokens >= 1 : s.tokens >= 0),
            apply: ({ s, p }) => ({ ...s, tokens: p.fixEnabled ? s.tokens - 1 : s.tokens }),
            applyActor: ({ actor }) => ({ ...actor, stage: "verifying" }),
          }),
          finish: t.on({
            from: "active",
            actor: "req",
            guard: ({ actor }) => actor.stage === "verifying",
            apply: ({ s, p }) => ({ ...s, tokens: p.fixEnabled ? s.tokens : s.tokens - 1, completed: s.completed + 1 }),
            applyActor: ({ actor }) => ({ ...actor, stage: "idle" }),
          }),
          fixOnly: t.on({
            from: "active",
            guard: ({ p }) => p.fixEnabled,
          }),
        }),
      });
    `;
    const [repRateFix] = await verifyFlowSource(rateLimitSrc, "rate-limit-affine.flow.ts", {
      replay: false,
      kInduction: 1,
      assume: { fixEnabled: true },
    });
    assert.equal(repRateFix.results[0].status, "proven");
    assert.ok(
      repRateFix.results[0].autoLemmas?.some((l) => l.includes("s.tokens + s.completed + actors.req.filter")),
      `expected 3-term affine actor-count auto-lemma, got ${JSON.stringify(repRateFix.results[0].autoLemmas)}`,
    );

    const [repAttrib] = await verifyFlowSource(rateLimitSrc, "rate-limit-affine.flow.ts", {
      replay: false,
      kInduction: 1,
      assume: { fixEnabled: false, quota: 1 },
      excludeTransitions: ["enter[s.tokens=1]"],
    });
    const byName = new Map(repAttrib.reachability.map((r) => [r.transition, r]));
    assert.equal(byName.get("enter")?.unreachableDueToExclude, true, "enter should be attributed to --exclude, not --assume");
    assert.equal(byName.get("enter")?.disabledByAssume, undefined);
    assert.equal(byName.get("finish")?.unreachableDueToExclude, true, "finish should be attributed to --exclude, not --assume");
    assert.equal(byName.get("fixOnly")?.disabledByAssume, true, "fixOnly should still be attributed to --assume");

    // 2. Enum-guarded cross-table FK liveness + optional apply
    const enumFkSrc = `
      import { defineFlow } from "invar-ts";
      export const EnumFkSocketFlow = defineFlow({
        name: "EnumFkSocketFlow",
        states: ["active"] as const,
        records: {
          sessions: { count: 2, initial: () => ({ alive: true }) },
          sockets: { count: 2, initial: () => ({ kind: "none" as "none" | "cookie", credId: -1 }) },
        },
        initial: () => ({ staleUse: false }),
        invariants: { noStaleUse: ({ s }) => !s.staleUse },
        transitions: (t) => ({
          connect: t.on({
            from: "active",
            args: { sock: { type: "index", record: "sockets" }, sess: { type: "index", record: "sessions" } },
            guard: ({ records, args }) => records.sockets[args.sock].kind === "none" && records.sessions[args.sess].alive,
            applyRecords: {
              sockets: { at: ({ args }) => args.sock, update: ({ args }) => ({ kind: "cookie" as "none" | "cookie", credId: args.sess }) },
            },
          }),
          revoke: t.on({
            from: "active",
            args: { sess: { type: "index", record: "sessions" } },
            guard: ({ records, args }) => records.sessions[args.sess].alive,
            applyRecords: {
              sessions: { at: ({ args }) => args.sess, update: () => ({ alive: false }) },
              sockets: {
                where: ({ record, args }) => record.kind === "cookie" && record.credId === args.sess,
                update: () => ({ kind: "none" as "none" | "cookie", credId: -1 }),
              },
            },
          }),
          useSock: t.on({
            from: "active",
            args: { sock: { type: "index", record: "sockets" } },
            guard: ({ records, args }) => records.sockets[args.sock].kind === "cookie",
            apply: ({ s, records, args }) => ({
              ...s,
              staleUse: s.staleUse || !records.sessions[records.sockets[args.sock].credId].alive,
            }),
          }),
        }),
      });
    `;
    const [repFk] = await verifyFlowSource(enumFkSrc, "enum-fk-socket.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repFk.results[0].status, "proven");
    assert.ok(
      repFk.results[0].autoLemmas?.some((l) => l.includes('r.kind !== "cookie"') && l.includes("records.sessions[r.credId].alive")),
      `expected enum-guarded cross-table FK auto-lemma, got ${JSON.stringify(repFk.results[0].autoLemmas)}`,
    );

    // 3. Sentinel-lock progress + per-symbol actor enum -> global bool
    const sentinelSrc = `
      import { defineFlow } from "invar-ts";
      export const SentinelMigrationFlow = defineFlow({
        name: "SentinelMigrationFlow",
        states: ["active"] as const,
        actors: { req: { count: 2, initial: { stage: "idle" as "idle" | "creating" | "ready" } } },
        initial: () => ({ credExists: false, twofaReady: false, lockHolder: -1, bypassed: false }),
        invariants: { noBypass: ({ s }) => !s.bypassed },
        transitions: (t) => ({
          enter: t.on({
            from: "active",
            actor: "req",
            guard: ({ s, actor }) => actor.stage === "idle" && s.lockHolder === -1,
            apply: ({ s, actorIndex }) => (s.credExists ? s : { ...s, lockHolder: actorIndex }),
            applyActor: ({ s, actor }) => ({ ...actor, stage: s.credExists ? "ready" : "creating" }),
          }),
          createCred: t.on({
            from: "active",
            actor: "req",
            guard: ({ s, actor, actorIndex }) => actor.stage === "creating" && !s.credExists && s.lockHolder === actorIndex,
            apply: ({ s }) => ({ ...s, credExists: true }),
          }),
          finish2fa: t.on({
            from: "active",
            actor: "req",
            guard: ({ s, actor, actorIndex }) => actor.stage === "creating" && s.credExists && s.lockHolder === actorIndex,
            apply: ({ s }) => ({ ...s, twofaReady: true, lockHolder: -1 }),
            applyActor: ({ actor }) => ({ ...actor, stage: "ready" }),
          }),
          signIn: t.on({
            from: "active",
            actor: "req",
            guard: ({ s, actor }) => actor.stage === "ready" && s.credExists,
            apply: ({ s }) => ({ ...s, bypassed: s.bypassed || !s.twofaReady }),
            applyActor: ({ actor }) => ({ ...actor, stage: "idle" }),
          }),
        }),
      });
    `;
    const [repSent] = await verifyFlowSource(sentinelSrc, "sentinel-migration.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repSent.results[0].status, "proven");
    assert.ok(
      repSent.results[0].autoLemmas?.some((l) => l.includes('a.stage !== "ready" || s.twofaReady')),
      `expected per-symbol actor enum -> global bool auto-lemma, got ${JSON.stringify(repSent.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.24: unstarved cross-table FK bool liveness & multi-credential bool-guarded scalar ordering Houdini synthesis", async () => {
    // 1. Multi-table cross-table FK bool liveness must not be starved by xA === xB candidates
    const multiTableFkSrc = `
      import { defineFlow } from "invar-ts";
      export const MultiTableFkBoolFlow = defineFlow({
        name: "MultiTableFkBoolFlow",
        states: ["active"] as const,
        records: {
          objects: { count: 3, initial: (i) => ({ exists: i === 0, ownerWs: i === 0 ? -1 : i === 1 ? 0 : 1 }) },
          data: { count: 2, initial: (i) => ({ exists: i === 0, filename: i === 0 ? 0 : -1 }) },
          blobs: { count: 3, initial: (i) => ({ ws: i === 0 || i === 2 ? 1 : 0, live: i === 0, dataIdx: i === 0 ? 0 : -1 }) },
        },
        initial: () => ({}),
        invariants: {
          victimBlobsResolvable: ({ records }) =>
            records.blobs.every(
              (b) =>
                !(b.live && b.ws === 1) ||
                (b.dataIdx >= 0 &&
                  records.data[b.dataIdx].exists &&
                  records.data[b.dataIdx].filename >= 0 &&
                  records.objects[records.data[b.dataIdx].filename].exists),
            ),
        },
        transitions: (t) => ({
          uploadObj: t.on({
            from: "active",
            args: { k: { type: "int", min: 1, max: 2 } },
            guard: ({ records, args }) => !records.objects[args.k].exists,
            applyRecords: {
              objects: { at: ({ args }) => args.k, update: ({ record }) => ({ ...record, exists: true }) },
            },
          }),
          createData: t.on({
            from: "active",
            args: { ws: { type: "int", min: 0, max: 1 }, k: { type: "index", record: "objects" }, slot: { type: "index", record: "blobs" } },
            guard: ({ records, args }) =>
              records.objects[args.k].exists &&
              records.objects[args.k].ownerWs === args.ws &&
              records.blobs[args.slot].ws === args.ws,
            applyRecords: {
              objects: {
                at: ({ args }) => args.k,
                update: ({ record, records, args }) =>
                  records.data[1].exists && records.data[1].filename !== args.k ? { ...record, exists: false } : record,
              },
              data: {
                at: () => 1,
                update: ({ record, args }) => (record.exists ? record : { exists: true, filename: args.k }),
              },
              blobs: {
                at: ({ args }) => args.slot,
                update: ({ record }) => ({ ...record, live: true, dataIdx: 1 }),
              },
            },
          }),
        }),
      });
    `;
    const [repFk] = await verifyFlowSource(multiTableFkSrc, "multi-table-fk-bool.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repFk.results[0].status, "proven");
    assert.ok(
      repFk.results[0].autoLemmas?.some((l) => l.includes("records.data.every") && l.includes("records.objects[r.filename].exists")),
      `expected cross-table FK bool auto-lemma, got ${JSON.stringify(repFk.results[0].autoLemmas)}`,
    );

    // 2. Multi-credential delete-epoch lifecycle: 4 bools x 5 ints must not starve later bool-guarded <= lemmas
    const multiCredSrc = `
      import { defineFlow } from "invar-ts";
      export const MultiCredEpochFlow = defineFlow({
        name: "MultiCredEpochFlow",
        states: ["active"] as const,
        initial: () => ({
          deleteEpoch: 0,
          hasApp: true,
          appEpoch: 0,
          hasOAuth: true,
          oauthEpoch: 0,
          hasDevice: true,
          deviceEpoch: 0,
          staleUse: false,
        }),
        invariants: {
          noStaleUse: ({ s }) => !s.staleUse,
        },
        transitions: (t) => ({
          mint: t.on({
            from: "active",
            apply: ({ s }) => ({
              ...s,
              hasApp: true,
              appEpoch: s.deleteEpoch,
              hasOAuth: true,
              oauthEpoch: s.deleteEpoch,
              hasDevice: true,
              deviceEpoch: s.deleteEpoch,
            }),
          }),
          deleteAccount: t.on({
            from: "active",
            guard: ({ s }) => s.deleteEpoch < 4,
            apply: ({ s }) => ({
              ...s,
              deleteEpoch: s.deleteEpoch + 1,
              hasApp: false,
              hasOAuth: false,
              hasDevice: false,
            }),
          }),
          useApp: t.on({
            from: "active",
            guard: ({ s }) => s.hasApp,
            apply: ({ s }) => ({ ...s, staleUse: s.staleUse || s.appEpoch < s.deleteEpoch }),
          }),
          useOAuth: t.on({
            from: "active",
            guard: ({ s }) => s.hasOAuth,
            apply: ({ s }) => ({ ...s, staleUse: s.staleUse || s.oauthEpoch < s.deleteEpoch }),
          }),
          useDevice: t.on({
            from: "active",
            guard: ({ s }) => s.hasDevice,
            apply: ({ s }) => ({ ...s, staleUse: s.staleUse || s.deviceEpoch < s.deleteEpoch }),
          }),
        }),
      });
    `;
    const [repCred] = await verifyFlowSource(multiCredSrc, "multi-cred-epoch.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repCred.results[0].status, "proven");
    assert.ok(
      repCred.results[0].autoLemmas?.some((l) => l.includes("s.deleteEpoch <=")),
      `expected bool-guarded epoch <= auto-lemma, got ${JSON.stringify(repCred.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.25: witness sentinel FK >= 0 + FK enum inequality, stage-gated 3-term sum bound, & dynamic-pointer ownership Houdini templates", async () => {
    // 1. Sentinel FK >= 0 paired with cross-table FK enum inequality (!r.alive || records.sessions[r.sid].state !== "revoked")
    const fkEnumSrc = `
      import { defineFlow } from "invar-ts";
      export const SentinelFkEnumFlow = defineFlow({
        name: "SentinelFkEnumFlow",
        states: ["active"] as const,
        records: {
          sessions: { count: 2, initial: () => ({ state: "empty" as "empty" | "active" | "revoked" }) },
          tokens: { count: 2, initial: () => ({ alive: false, sid: -1 }) },
        },
        initial: () => ({ badUse: false }),
        invariants: { noBadUse: ({ s }) => !s.badUse },
        transitions: (t) => ({
          login: t.on({
            from: "active",
            args: { sIdx: { type: "index", record: "sessions" } },
            guard: ({ records, args }) => records.sessions[args.sIdx].state === "empty",
            applyRecords: { sessions: { at: ({ args }) => args.sIdx, update: () => ({ state: "active" as const }) } },
          }),
          mintTok: t.on({
            from: "active",
            args: { sIdx: { type: "index", record: "sessions" }, tIdx: { type: "index", record: "tokens" } },
            guard: ({ records, args }) => records.sessions[args.sIdx].state === "active" && !records.tokens[args.tIdx].alive,
            applyRecords: { tokens: { at: ({ args }) => args.tIdx, update: ({ args }) => ({ alive: true, sid: args.sIdx }) } },
          }),
          revoke: t.on({
            from: "active",
            args: { sIdx: { type: "index", record: "sessions" } },
            guard: ({ records, args }) => records.sessions[args.sIdx].state === "active",
            applyRecords: {
              sessions: { at: ({ args }) => args.sIdx, update: () => ({ state: "revoked" as const }) },
              tokens: { where: ({ record, args }) => record.alive && record.sid === args.sIdx, update: ({ record }) => ({ ...record, alive: false }) },
            },
          }),
          useTok: t.on({
            from: "active",
            args: { tIdx: { type: "index", record: "tokens" } },
            guard: ({ records, args }) => records.tokens[args.tIdx].alive,
            apply: ({ s, records, args }) => {
              const sid = records.tokens[args.tIdx].sid;
              return { ...s, badUse: s.badUse || (sid >= 0 && records.sessions[sid].state === "revoked") };
            },
          }),
        }),
      });
    `;
    const [repFkEnum] = await verifyFlowSource(fkEnumSrc, "sentinel-fk-enum.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repFkEnum.results[0].status, "proven");
    assert.ok(
      repFkEnum.results[0].autoLemmas?.some((l) => l.includes('records.sessions[r.sid].state !== "revoked"')),
      `expected cross-table FK enum auto-lemma, got ${JSON.stringify(repFkEnum.results[0].autoLemmas)}`,
    );

    // 2. Stage-gated 3-term linear sum bound (actors.upload.every(a => a.stage !== "completing" || s.used + a.size < p.quota))
    const stageSumSrc = `
      import { defineFlow } from "invar-ts";
      export const StageSumQuotaFlow = defineFlow({
        name: "StageSumQuotaFlow",
        states: ["active"] as const,
        params: { quota: { type: "int", min: 2, max: 5 } },
        actors: { upload: { count: 2, initial: { stage: "idle" as "idle" | "completing", size: 0 } } },
        initial: () => ({ used: 0, lockHolder: -1 }),
        invariants: { withinQuota: ({ s, p }) => s.used < p.quota },
        transitions: (t) => ({
          begin: t.on({
            from: "active",
            actor: "upload",
            args: { size: { type: "int", min: 1, max: 4 } },
            guard: ({ s, p, actor, args }) => actor.stage === "idle" && s.lockHolder === -1 && s.used + args.size < p.quota,
            apply: ({ s, actorIndex }) => ({ ...s, lockHolder: actorIndex }),
            applyActor: ({ args }) => ({ stage: "completing" as const, size: args.size }),
          }),
          commit: t.on({
            from: "active",
            actor: "upload",
            guard: ({ actor }) => actor.stage === "completing",
            apply: ({ s, actor, actorIndex }) => ({
              ...s,
              used: s.used + actor.size,
              lockHolder: s.lockHolder === actorIndex ? -1 : s.lockHolder,
            }),
            applyActor: () => ({ stage: "idle" as const, size: 0 }),
          }),
        }),
      });
    `;
    const [repStageSum] = await verifyFlowSource(stageSumSrc, "stage-sum-quota.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repStageSum.results[0].status, "proven");
    assert.ok(
      repStageSum.results[0].autoLemmas?.some((l) => l.includes('a.stage !== "completing" || s.used + a.size < p.quota')),
      `expected stage-gated 3-term sum auto-lemma, got ${JSON.stringify(repStageSum.results[0].autoLemmas)}`,
    );

    // 3. Cross-record dynamic-pointer ownership equality (records.accounts.every((r, i) => !r.knowsKey || records.channels[s.ch].owner === i))
    const dynOwnerSrc = `
      import { defineFlow } from "invar-ts";
      export const DynPointerOwnerFlow = defineFlow({
        name: "DynPointerOwnerFlow",
        states: ["active"] as const,
        records: {
          accounts: { count: 2, initial: (i) => ({ knowsKey: i === 0 }) },
          channels: { count: 2, initial: (i) => ({ owner: i }) },
        },
        initial: () => ({ ch: 0, badBroadcast: false }),
        invariants: { noBadBroadcast: ({ s }) => !s.badBroadcast },
        transitions: (t) => ({
          moveVideo: t.on({
            from: "active",
            args: { nextCh: { type: "index", record: "channels" } },
            apply: ({ s, args }) => ({ ...s, ch: args.nextCh }),
            applyRecords: {
              accounts: {
                all: true,
                update: ({ index, records, args }) => ({ knowsKey: index === records.channels[args.nextCh].owner }),
              },
            },
          }),
          transferChannel: t.on({
            from: "active",
            args: { ch: { type: "index", record: "channels" }, nextOwner: { type: "index", record: "accounts" } },
            applyRecords: {
              channels: { at: ({ args }) => args.ch, update: ({ args }) => ({ owner: args.nextOwner }) },
              accounts: {
                all: true,
                update: ({ index, s, record, args }) => ({
                  knowsKey: args.ch === s.ch ? index === args.nextOwner : record.knowsKey,
                }),
              },
            },
          }),
          broadcast: t.on({
            from: "active",
            args: { who: { type: "index", record: "accounts" } },
            guard: ({ records, args }) => records.accounts[args.who].knowsKey,
            apply: ({ s, records, args }) => ({
              ...s,
              badBroadcast: s.badBroadcast || args.who !== records.channels[s.ch].owner,
            }),
          }),
        }),
      });
    `;
    const [repDyn] = await verifyFlowSource(dynOwnerSrc, "dyn-pointer-owner.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repDyn.results[0].status, "proven");
    assert.ok(
      repDyn.results[0].autoLemmas?.some((l) => l.includes("records.channels[s.ch].owner === i")),
      `expected dynamic-pointer ownership auto-lemma, got ${JSON.stringify(repDyn.results[0].autoLemmas)}`,
    );
  });

  test("v0.5.26: Math.floor(a/b) SMT div, actors.initial(i, p), multi-condition --exclude, & lock/conservation Houdini templates", async () => {
    // 1. Math.floor(a / b) + Math.abs: reproduces Buy-X-Get-Y over-discount bug & proves fixed divisor
    const floorDivSrc = `
      import { defineFlow } from "invar-ts";
      export const BuyXGetYFlow = defineFlow({
        name: "BuyXGetYFlow",
        states: ["active"] as const,
        params: { fixEnabled: { type: "bool" }, buyQty: { type: "int", min: 1, max: 3 }, getQty: { type: "int", min: 1, max: 2 } },
        initial: () => ({ qty: 0, freeUnits: 0 }),
        invariants: {
          neverAllFree: ({ s }) => s.qty === 0 || s.freeUnits < s.qty,
        },
        transitions: (t) => ({
          applyCoupon: t.on({
            from: "active",
            args: { qty: { type: "int", min: 2, max: 6 } },
            guard: ({ p, args }) => args.qty >= p.buyQty + p.getQty,
            apply: ({ p, args }) => ({
              qty: args.qty,
              freeUnits: p.fixEnabled
                ? Math.floor(args.qty / (p.buyQty + p.getQty)) * p.getQty
                : Math.floor(args.qty / p.buyQty) * p.getQty,
            }),
          }),
        }),
      });
    `;
    const [repFloorBug] = await verifyFlowSource(floorDivSrc, "floor-div.flow.ts", { replay: false, assume: { fixEnabled: false } });
    assert.equal(repFloorBug.results[0].status, "violated");
    const [repFloorFix] = await verifyFlowSource(floorDivSrc, "floor-div.flow.ts", { replay: false, assume: { fixEnabled: true } });
    assert.equal(repFloorFix.results[0].status, "proven");

    // 2. actors.<group>.initial function syntax (index, p) => ({ ... }) in Z3 + JS runtime
    const actorInitFnSrc = `
      import { defineFlow } from "invar-ts";
      export const ActorInitFnFlow = defineFlow({
        name: "ActorInitFnFlow",
        states: ["active"] as const,
        params: { baseCap: { type: "int", min: 1, max: 3 } },
        actors: {
          worker: { count: 2, initial: (i, p) => ({ slot: i, cap: p.baseCap + i, used: 0 }) },
        },
        initial: () => ({}),
        invariants: {
          withinCap: ({ actors }) => actors.worker.every((a) => a.used <= a.cap),
          slotPreserved: ({ actors }) => actors.worker.every((a, i) => a.slot === i),
        },
        transitions: (t) => ({
          work: t.on({
            from: "active",
            actor: "worker",
            guard: ({ actor }) => actor.used < actor.cap,
            applyActor: ({ actor }) => ({ ...actor, used: actor.used + 1 }),
          }),
        }),
      });
    `;
    const [repActorFn] = await verifyFlowSource(actorInitFnSrc, "actor-init-fn.flow.ts", { replay: false });
    assert.equal(repActorFn.results[0].status, "proven");
    assert.equal(repActorFn.results[1].status, "proven");
    assert.equal(repActorFn.reachability.every((r) => r.reachable), true);

    // 3. Multi-condition --exclude 't[s.a=x&s.b=y]' excludes ONLY the conjunction
    const conjExclSrc = `
      import { defineFlow } from "invar-ts";
      export const ConjExcludeFlow = defineFlow({
        name: "ConjExcludeFlow",
        states: ["active"] as const,
        initial: () => ({ a: false, b: false, badBoth: false, badOnlyA: false }),
        invariants: {
          noBadBoth: ({ s }) => !s.badBoth,
          noBadOnlyA: ({ s }) => !s.badOnlyA,
        },
        transitions: (t) => ({
          setA: t.on({ from: "active", apply: ({ s }) => ({ ...s, a: true }) }),
          setB: t.on({ from: "active", apply: ({ s }) => ({ ...s, b: true }) }),
          trigger: t.on({
            from: "active",
            apply: ({ s }) => ({
              ...s,
              badBoth: s.badBoth || (s.a && s.b),
              badOnlyA: s.badOnlyA || (s.a && !s.b),
            }),
          }),
        }),
      });
    `;
    const [repConj] = await verifyFlowSource(conjExclSrc, "conj-exclude.flow.ts", {
      replay: false,
      excludeTransitions: ["trigger[s.a=true&s.b=true]"],
    });
    assert.equal(repConj.results.find((r) => r.name === "noBadBoth")?.status, "proven");
    assert.equal(repConj.results.find((r) => r.name === "noBadOnlyA")?.status, "violated");

    // 4. Non-initial actor mutex + actor-snapshot equality + per-record actor-ownership conservation Houdini synthesis
    const refundMutexSrc = `
      import { defineFlow } from "invar-ts";
      export const RefundMutexFlow = defineFlow({
        name: "RefundMutexFlow",
        states: ["active"] as const,
        params: { captured: { type: "int", min: 2, max: 4 } },
        actors: {
          refunder: {
            count: 2,
            initial: { stage: "idle" as "idle" | "checked" | "read", reqAmount: 0, snap: 0 },
          },
        },
        initial: () => ({ payStatus: "captured" as "captured" | "partial" | "refunded", refunded: 0, locked: false }),
        invariants: {
          neverOverRefund: ({ s, p }) => s.refunded <= p.captured,
          fullStatusMatches: ({ s, p }) => s.refunded < p.captured || s.payStatus === "refunded",
        },
        transitions: (t) => ({
          start: t.on({
            from: "active",
            actor: "refunder",
            args: { amt: { type: "int", min: 1, max: 4 } },
            guard: ({ s, p, actor, args }) => actor.stage === "idle" && !s.locked && s.payStatus !== "refunded" && args.amt <= p.captured - s.refunded,
            apply: ({ s }) => ({ ...s, locked: true }),
            applyActor: ({ args }) => ({ stage: "checked" as const, reqAmount: args.amt, snap: 0 }),
          }),
          readSum: t.on({
            from: "active",
            actor: "refunder",
            guard: ({ actor }) => actor.stage === "checked",
            applyActor: ({ s, actor }) => ({ ...actor, stage: "read" as const, snap: s.refunded }),
          }),
          commit: t.on({
            from: "active",
            actor: "refunder",
            guard: ({ actor }) => actor.stage === "read",
            apply: ({ s, p, actor }) => {
              const total = actor.snap + actor.reqAmount;
              return { payStatus: total >= p.captured ? ("refunded" as const) : ("partial" as const), refunded: s.refunded + actor.reqAmount, locked: false };
            },
            applyActor: () => ({ stage: "idle" as const, reqAmount: 0, snap: 0 }),
          }),
        }),
      });
    `;
    const [repMutex] = await verifyFlowSource(refundMutexSrc, "refund-mutex.flow.ts", { replay: false, kInduction: 1 });
    assert.equal(repMutex.results[0].status, "proven");
    assert.equal(repMutex.results[1].status, "proven");
    assert.ok(
      repMutex.results.some((r) => r.autoLemmas?.some((l) => l.includes("a.snap === s.refunded"))),
      `expected actor-snapshot auto-lemma, got ${JSON.stringify(repMutex.results.map((r) => r.autoLemmas))}`,
    );
  });
});
