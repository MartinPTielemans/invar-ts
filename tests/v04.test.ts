import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { defineFlow } from "../dist/index.js";
import { createConformanceTracker, ConformanceError } from "../dist/test.js";
import { discoverFlowFiles } from "../dist/mcp.js";
import { runSetup } from "../dist/setup.js";
import { evaluateCasesInZ3, parseFlowsFromSource, shutdownZ3, verifyFlowFiles, verifyFlowSource } from "../dist/verifier.js";

const ROOT = path.resolve(import.meta.dirname, "..");

after(async () => {
  await shutdownZ3();
});

describe("invar-ts v0.4 — string enums & indexed records", () => {
  it("supports string enums in params, args, state, actors, and records at runtime and in Z3", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const EnumAuthFlow = defineFlow({
        name: "EnumAuthFlow",
        states: ["active"],
        enums: {
          Mode: ["strict", "legacy"],
          Cred: ["none", "session", "token"],
        },
        params: {
          mode: { enum: ["strict", "legacy"] as const },
        },
        initial: (p) => ({
          status: "active" as const,
          activeMode: p.mode,
          lastCred: "none" as "none" | "session" | "token",
          privilegedChanged: false,
        }),
        invariants: {
          onlySessionChangesPrivileged: ({ s }) => !s.privilegedChanged || s.lastCred === "session",
        },
        transitions: (t) => ({
          changePrivileged: t.on({
            from: ["active"],
            args: { cred: ["session", "token"] as const },
            guard: ({ p, args }) => p.mode === "strict" ? args.cred === "session" : true,
            apply: ({ s, args }) => ({ ...s, lastCred: args.cred, privilegedChanged: true }),
          }),
        }),
      });
    `;
    const [buggy] = await verifyFlowSource(src, "<enum-auth>.flow.ts");
    assert.equal(buggy.results[0].status, "violated");
    assert.equal(buggy.results[0].trace?.params.mode, "legacy");
    assert.equal(buggy.results[0].trace?.steps[0].args?.cred, "token");
    assert.equal(buggy.results[0].trace?.steps[0].snapshot.s.lastCred, "token");
    assert.ok(buggy.reachability.every((r) => r.reachable));

    const fixedSrc = src.replace(
      'guard: ({ p, args }) => p.mode === "strict" ? args.cred === "session" : true,',
      'guard: ({ args }) => args.cred === "session",',
    );
    const [fixed] = await verifyFlowSource(fixedSrc, "<enum-auth-fixed>.flow.ts");
    assert.equal(fixed.results[0].status, "proven");
    assert.ok(fixed.reachability.every((r) => r.reachable));
  });

  it("validates enum params/args and record index bounds in the JS runtime", () => {
    const Flow = defineFlow({
      name: "RuntimeValidation",
      states: ["open"] as const,
      params: { mode: { enum: ["strict", "legacy"] as const } },
      records: {
        docs: {
          count: 2,
          initial: (i) => ({ tenant: i, role: (i === 0 ? "admin" : "member") as "admin" | "member", edited: false }),
        },
      },
      initial: { status: "open" as const },
      invariants: {
        alwaysOk: ({ records }) => records.docs.length === 2,
      },
      transitions: (t) => ({
        edit: t.on({
          from: ["open"],
          args: {
            docId: { type: "index", record: "docs" },
            cred: ["session", "token"] as const,
          },
          applyRecords: {
            docs: {
              at: ({ args }) => args.docId,
              update: ({ record }) => ({ ...record, edited: true }),
            },
          },
        }),
      }),
    });

    assert.throws(() => Flow.init({ mode: "bogus" as any }), /Invalid enum param/);
    const inst = Flow.init({ mode: "strict" });
    assert.equal(inst.records.docs[0].role, "admin");
    assert.equal(inst.records.docs[1].role, "member");

    assert.equal(Flow.can(inst, "edit", { args: { docId: 2, cred: "session" } }), false);
    assert.equal(Flow.can(inst, "edit", { args: { docId: 0, cred: "bad" as any } }), false);
    assert.equal(Flow.can(inst, "edit", { args: { docId: 1, cred: "token" } }), true);

    const next = Flow.step(inst, "edit", { args: { docId: 1, cred: "token" } });
    assert.equal(next.records.docs[0].edited, false);
    assert.equal(next.records.docs[1].edited, true);
  });

  it("catches cross-tenant IDOR over indexed records and proves the tenant-checked fix", async () => {
    const baseSrc = (enforceTenant: boolean) => `
      import { defineFlow } from "invar-ts";
      export const TenantDocs = defineFlow({
        name: "TenantDocs",
        states: ["active"],
        records: {
          users: { count: 2, initial: (i) => ({ tenant: i }) },
          docs: { count: 2, initial: (i) => ({ tenant: i, tampered: false }) },
        },
        initial: { status: "active" as const },
        invariants: {
          noCrossTenantTamper: ({ records }) => records.docs.every((d) => !d.tampered),
        },
        transitions: (t) => ({
          editDoc: t.on({
            from: ["active"],
            args: {
              userId: { type: "index", record: "users" },
              docId: { type: "index", record: "docs" },
            },
            ${enforceTenant ? "guard: ({ records, args }) => records.users[args.userId].tenant === records.docs[args.docId].tenant," : ""}
            applyRecords: {
              docs: {
                at: ({ args }) => args.docId,
                update: ({ record, records, args }) => ({
                  ...record,
                  tampered: record.tampered || records.users[args.userId].tenant !== record.tenant,
                }),
              },
            },
          }),
        }),
      });
    `;

    const [buggy] = await verifyFlowSource(baseSrc(false), "<idor-buggy>.flow.ts");
    assert.equal(buggy.results[0].status, "violated");
    assert.deepEqual(buggy.recordSummary, ["users×2", "docs×2"]);
    assert.ok(buggy.results[0].trace?.steps[0].snapshot.records?.docs);

    const [fixed] = await verifyFlowSource(baseSrc(true), "<idor-fixed>.flow.ts");
    assert.equal(fixed.results[0].status, "proven");
    assert.ok(fixed.reachability.every((r) => r.reachable));
  });

  it("tracks record conformance and catches record_drift in invar-ts/test", () => {
    const Flow = defineFlow({
      name: "RecordConformance",
      states: ["active"] as const,
      records: {
        users: { count: 2, initial: (i) => ({ emailOwner: (i === 0 ? "victim" : "attacker") as "victim" | "attacker" }) },
      },
      initial: { status: "active" as const },
      invariants: {
        victimKept: ({ records }) => records.users[0].emailOwner === "victim",
      },
      transitions: (t) => ({
        updateSelf: t.on({
          from: ["active"],
          args: { userId: { type: "index", record: "users" }, owner: ["victim", "attacker"] as const },
          guard: ({ args }) => args.userId !== 0 || args.owner === "victim",
          applyRecords: {
            users: {
              at: ({ args }) => args.userId,
              update: ({ record, args }) => ({ ...record, emailOwner: args.owner }),
            },
          },
        }),
      }),
    });

    const tracker = createConformanceTracker(Flow, {
      initialObserved: { records: { users: [{ emailOwner: "victim" }, { emailOwner: "attacker" }] } },
    });
    tracker.record("updateSelf", {
      args: { userId: 1, owner: "victim" },
      observed: { records: { users: [{ emailOwner: "victim" }, { emailOwner: "victim" }] } },
    });
    assert.throws(
      () =>
        tracker.record("updateSelf", {
          args: { userId: 1, owner: "attacker" },
          observed: { records: { users: [{ emailOwner: "victim" }, { emailOwner: "victim" }] } },
        }),
      (err: unknown) => err instanceof ConformanceError && err.kind === "record_drift",
    );
  });
});

describe("invar-ts v0.4 — starter audit templates, differential check, and setup", () => {
  const templatesDir = path.join(ROOT, "skills", "invar-audit", "templates");
  const templateFiles = [
    "auth-strategy-policy.flow.ts",
    "lost-update-rmw.flow.ts",
    "preview-rollback-authz.flow.ts",
    "checkout-capture-ledger.flow.ts",
    "revocation-ordering-race.flow.ts",
    "invite-verification-proof.flow.ts",
    "one-time-token-consume.flow.ts",
  ].map((f) => path.join(templatesDir, f));

  it("verifies all 7 starter audit templates catch their bugs with confirmed JS replay and zero dead transitions", async () => {
    const reports = await verifyFlowFiles(templateFiles, { maxDepth: 6, replay: true });
    assert.equal(reports.length, 7);
    for (const r of reports) {
      assert.ok(r.reachability.every((x) => x.reachable), `Dead transition in ${r.flowName}`);
      const violated = r.results.filter((x) => x.status === "violated");
      assert.ok(violated.length >= 1, `Expected violation in template ${r.flowName}`);
      for (const v of violated) {
        assert.equal(v.replay?.status, "confirmed", `Replay failed for ${r.flowName}.${v.name}: ${v.replay?.reason}`);
      }
    }
  });

  it("differential check: JS runtime === Z3 on AuthStrategyPolicyAudit (enums + records)", async () => {
    const file = path.join(templatesDir, "auth-strategy-policy.flow.ts");
    const { AuthStrategyPolicyAudit } = await import(file);
    const cases: any[] = [];
    for (const restrict of [false, true]) {
      const init = AuthStrategyPolicyAudit.init({ restrictSelfRoutesToSession: restrict });
      for (const userId of [0, 1]) {
        for (const cred of ["session", "scoped-token"] as const) {
          for (const newOwner of ["victim", "attacker"] as const) {
            cases.push({
              params: { restrictSelfRoutesToSession: restrict },
              snapshot: { s: init.s, records: init.records },
              action: "updateOwnEmail",
              args: { userId, cred, newOwner },
            });
          }
        }
      }
    }
    const z3Res = await evaluateCasesInZ3(file, cases);
    cases.forEach((c, i) => {
      const inst = { s: c.snapshot.s, p: c.params, actors: {}, records: c.snapshot.records };
      const jsCan = AuthStrategyPolicyAudit.can(inst, c.action, { args: c.args });
      assert.equal(jsCan, z3Res[i].enabled, `Mismatch at case ${i}: ${JSON.stringify(c.args)}`);
      if (jsCan) {
        const jsNext = AuthStrategyPolicyAudit.stepUnchecked(inst, c.action, { args: c.args });
        assert.deepEqual(jsNext.records, z3Res[i].nextSnapshot?.records);
      }
    });
  });

  it("invar setup --write installs invar-audit starter templates and discoverFlowFiles ignores agent skill dirs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v04-setup-"));
    try {
      const res = runSetup({ target: "all", write: true, cwd: tmp });
      assert.ok(res.actions.some((a) => a.path.endsWith(path.join("invar-audit", "templates", "auth-strategy-policy.flow.ts"))));
      for (const dir of [".claude", ".cursor", ".agents"]) {
        for (const f of [
          "auth-strategy-policy.flow.ts",
          "lost-update-rmw.flow.ts",
          "preview-rollback-authz.flow.ts",
          "checkout-capture-ledger.flow.ts",
          "revocation-ordering-race.flow.ts",
          "invite-verification-proof.flow.ts",
          "one-time-token-consume.flow.ts",
        ]) {
          assert.ok(
            fs.existsSync(path.join(tmp, dir, "skills", "invar-audit", "templates", f)),
            `Missing installed template ${dir}/${f}`,
          );
        }
      }
      // Installed skill templates must not pollute project flow auto-discovery
      assert.deepEqual(discoverFlowFiles(tmp), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("invar-ts v0.4.1 — soundness fixes, bulk applyRecords, immutability framing, and CLI polish", () => {
  it("lowers whole-object ternaries in apply/applyRecords.update instead of silently turning them into no-ops", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      const ALLOW_BYPASS = true;
      export const TernaryUpdateFlow = defineFlow({
        name: "TernaryUpdateFlow",
        states: ["active"],
        records: {
          rows: { count: 2, initial: { count: 0, flagged: false } },
        },
        initial: { status: "active" as const },
        invariants: {
          neverFlagged: ({ records }) => records.rows.every((r) => !r.flagged),
        },
        transitions: (t) => ({
          touch: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "rows" }, trigger: { type: "bool" } },
            applyRecords: {
              rows: {
                at: ({ args }) => args.id,
                update: ({ record, args }) =>
                  ALLOW_BYPASS && args.trigger ? { ...record, flagged: true } : record,
              },
            },
          }),
        }),
      });
    `;
    const [report] = await verifyFlowSource(src, "<ternary-update>.flow.ts");
    assert.equal(report.results[0].status, "violated");
    assert.equal(report.results[0].trace?.steps[0].args?.trigger, true);
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  it("rejects conditional spreads in invariants/transitions and unsupported return shapes loudly", () => {
    const spreadSrc = `
      import { defineFlow } from "invar-ts";
      const X = true;
      export const BadSpread = defineFlow({
        name: "BadSpread",
        states: ["a"],
        initial: { status: "a" as const },
        invariants: { ...(X ? { ok: () => true } : {}) },
        transitions: {},
      });
    `;
    assert.throws(() => parseFlowsFromSource(spreadSrc, "<bad-spread>.flow.ts"), /Unsupported spread/);

    const badReturnSrc = `
      import { defineFlow } from "invar-ts";
      export const BadReturn = defineFlow({
        name: "BadReturn",
        states: ["a"],
        initial: { status: "a" as const, n: 0 },
        invariants: { ok: () => true },
        transitions: {
          go: { from: ["a"], apply: ({ s }) => helper(s) },
        },
      });
    `;
    assert.throws(() => parseFlowsFromSource(badReturnSrc, "<bad-return>.flow.ts"), /Unsupported return expression/);
  });

  it("automatically frames unwritten immutable record fields so 1-induction succeeds without boilerplate lemmas", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const ImmutableRecordField = defineFlow({
        name: "ImmutableRecordField",
        states: ["active"],
        records: {
          users: {
            count: 2,
            initial: (i) => ({
              tenant: i,
              role: (i === 0 ? "admin" : "member") as "admin" | "member",
              touched: false,
            }),
          },
        },
        initial: { status: "active" as const },
        invariants: {
          adminIsTenantZero: ({ records }) => records.users[0].tenant === 0 && records.users[0].role === "admin",
          memberIsTenantOne: ({ records }) => records.users[1].tenant === 1 && records.users[1].role === "member",
        },
        transitions: (t) => ({
          touch: t.on({
            from: ["active"],
            args: { id: { type: "index", record: "users" } },
            applyRecords: {
              users: {
                at: ({ args }) => args.id,
                update: ({ record }) => ({ ...record, touched: true }),
              },
            },
          }),
        }),
      });
    `;
    const [report] = await verifyFlowSource(src, "<immutable-record>.flow.ts");
    assert.equal(report.results[0].status, "proven");
    assert.equal(report.results[1].status, "proven");
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  it("supports bulk applyRecords with where and all: true in runtime and Z3", async () => {
    const Flow = defineFlow({
      name: "BulkSessionRevoke",
      states: ["active"] as const,
      records: {
        sessions: {
          count: 3,
          initial: (i) => ({ userId: i < 2 ? 0 : 1, alive: true }),
        },
      },
      initial: () => ({ status: "active" as const, user0Revoked: false }),
      invariants: {
        revokedUserHasNoLiveSession: ({ s, records }) =>
          !s.user0Revoked || records.sessions.every((row) => row.userId !== 0 || !row.alive),
      },
      transitions: (t) => ({
        revokeUser0: t.on({
          from: ["active"],
          apply: ({ s }) => ({ ...s, user0Revoked: true }),
          applyRecords: {
            sessions: {
              where: ({ record }) => record.userId === 0,
              update: ({ record }) => ({ ...record, alive: false }),
            },
          },
        }),
        revokeAll: t.on({
          from: ["active"],
          apply: ({ s }) => ({ ...s, user0Revoked: true }),
          applyRecords: {
            sessions: {
              all: true,
              update: ({ record }) => ({ ...record, alive: false }),
            },
          },
        }),
      }),
    });

    const inst = Flow.init();
    const afterU0 = Flow.step(inst, "revokeUser0");
    assert.deepEqual(afterU0.records.sessions.map((r) => r.alive), [false, false, true]);
    const afterAll = Flow.step(inst, "revokeAll");
    assert.deepEqual(afterAll.records.sessions.map((r) => r.alive), [false, false, false]);

    const src = `
      import { defineFlow } from "invar-ts";
      export const BulkSessionRevoke = defineFlow({
        name: "BulkSessionRevoke",
        states: ["active"],
        records: {
          sessions: { count: 3, initial: (i) => ({ userId: i < 2 ? 0 : 1, alive: true }) },
        },
        initial: () => ({ status: "active" as const, user0Revoked: false }),
        invariants: {
          revokedUserHasNoLiveSession: ({ s, records }) =>
            !s.user0Revoked || records.sessions.every((row) => row.userId !== 0 || !row.alive),
        },
        transitions: (t) => ({
          revokeUser0: t.on({
            from: ["active"],
            apply: ({ s }) => ({ ...s, user0Revoked: true }),
            applyRecords: {
              sessions: {
                where: ({ record }) => record.userId === 0,
                update: ({ record }) => ({ ...record, alive: false }),
              },
            },
          }),
          revokeAll: t.on({
            from: ["active"],
            apply: ({ s }) => ({ ...s, user0Revoked: true }),
            applyRecords: {
              sessions: {
                all: true,
                update: ({ record }) => ({ ...record, alive: false }),
              },
            },
          }),
        }),
      });
    `;
    const [report] = await verifyFlowSource(src, "<bulk-revoke>.flow.ts");
    assert.equal(report.results[0].status, "proven");
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  it("rejects unknown CLI flags with a clear error instead of ENOENT", () => {
    assert.throws(
      () =>
        execFileSync(process.execPath, [path.join(ROOT, "dist", "cli.js"), "verify", "--verbose"], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        }),
      (err: any) => /Unknown option "--verbose"/.test(String(err.stderr)),
    );
  });
});

describe("invar-ts v0.4.2 — --assume, index/actorIndex, pure helpers, auto-bounds, and scratch replay", () => {
  it("supports --assume to prove a single parameterized flow under the fixed config", async () => {
    const file = path.join(ROOT, "skills", "invar-audit", "templates", "invite-verification-proof.flow.ts");
    const [buggy] = await verifyFlowFiles([file]);
    assert.equal(buggy.results[0].status, "violated");
    assert.equal(buggy.results[0].replay?.status, "confirmed");

    const [fixed] = await verifyFlowFiles([file], { assume: { requireMailboxProof: true } });
    assert.ok(fixed.results.every((r) => r.status === "proven"));
    assert.ok(fixed.reachability.every((r) => r.reachable));

    // Also verify CLI --assume flag works end-to-end
    const out = execFileSync(
      process.execPath,
      [path.join(ROOT, "dist", "cli.js"), "verify", file, "--assume", "requireMailboxProof=true", "--quiet"],
      { encoding: "utf8" },
    );
    assert.match(out, /2\/2 invariants proven/);
  });

  it("exposes index in applyRecords where/update, actorIndex in actor transitions, and inlines pure helpers", async () => {
    const canEdit = (callerIdx: number, rowIdx: number) => callerIdx === rowIdx;
    const Flow = defineFlow({
      name: "IndexAndHelperFlow",
      states: ["active"] as const,
      actors: { user: { count: 2, initial: { lastTarget: 0 } } },
      records: { docs: { count: 2, initial: { ownerEdited: false, tampered: false } } },
      initial: () => ({ status: "active" as const }),
      invariants: {
        noTamper: ({ records }) => records.docs.every((d) => !d.tampered),
        actorTargetInRange: ({ actors }) => actors.user.every((u) => u.lastTarget >= 0 && u.lastTarget < 2),
      },
      transitions: (t) => ({
        editOwn: t.on({
          from: ["active"],
          actor: "user",
          args: { docId: { type: "index", record: "docs" } },
          guard: ({ actorIndex, args }) => canEdit(actorIndex, args.docId),
          applyActor: ({ args }) => ({ lastTarget: args.docId }),
          applyRecords: {
            docs: {
              where: ({ index, args }) => index === args.docId,
              update: ({ record, actorIndex, index }) => ({
                ownerEdited: true,
                tampered: record.tampered || !canEdit(actorIndex, index),
              }),
            },
          },
        }),
      }),
    });

    const inst = Flow.init();
    assert.equal(Flow.can(inst, "editOwn", { actorIndex: 0, args: { docId: 1 } }), false);
    const next = Flow.step(inst, "editOwn", { actorIndex: 1, args: { docId: 1 } });
    assert.equal(next.records.docs[1].ownerEdited, true);
    assert.equal(next.records.docs[1].tampered, false);

    const src = `
      import { defineFlow } from "invar-ts";
      const canEdit = (callerIdx: number, rowIdx: number) => callerIdx === rowIdx;
      export const IndexAndHelperFlow = defineFlow({
        name: "IndexAndHelperFlow",
        states: ["active"],
        actors: { user: { count: 2, initial: { lastTarget: 0 } } },
        records: { docs: { count: 2, initial: { ownerEdited: false, tampered: false } } },
        initial: () => ({ status: "active" as const }),
        invariants: {
          noTamper: ({ records }) => records.docs.every((d) => !d.tampered),
          actorTargetInRange: ({ actors }) => actors.user.every((u) => u.lastTarget >= 0 && u.lastTarget < 2),
        },
        transitions: (t) => ({
          editOwn: t.on({
            from: ["active"],
            actor: "user",
            args: { docId: { type: "index", record: "docs" } },
            guard: ({ actorIndex, args }) => canEdit(actorIndex, args.docId),
            applyActor: ({ args }) => ({ lastTarget: args.docId }),
            applyRecords: {
              docs: {
                where: ({ index, args }) => index === args.docId,
                update: ({ record, actorIndex, index }) => ({
                  ownerEdited: true,
                  tampered: record.tampered || !canEdit(actorIndex, index),
                }),
              },
            },
          }),
        }),
      });
    `;
    const [report] = await verifyFlowSource(src, "<index-helper>.flow.ts");
    // Both invariants prove by 1-induction (actorTargetInRange via automatic index-bound inference!)
    assert.equal(report.results[0].status, "proven");
    assert.equal(report.results[1].status, "proven");
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  it("replays scratch *.flow.ts files importing from \"invar-ts\" outside node_modules", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-scratch-replay-"));
    const scratchFile = path.join(tmpDir, "scratch.flow.ts");
    try {
      fs.writeFileSync(
        scratchFile,
        `import { defineFlow } from "invar-ts";
export const ScratchBug = defineFlow({
  name: "ScratchBug",
  states: ["open"],
  initial: () => ({ status: "open" as const, bad: false }),
  invariants: { neverBad: ({ s }) => !s.bad },
  transitions: { trip: { from: ["open"], apply: ({ s }) => ({ ...s, bad: true }) } },
});
`,
        "utf8",
      );
      const [report] = await verifyFlowFiles([scratchFile], { replay: true });
      assert.equal(report.results[0].status, "violated");
      assert.equal(report.results[0].replay?.status, "confirmed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("invar-ts v0.4.3 — enum soundness fixes (aliases, ternary literals, cross-table copies), modulo, and --assume reachability", () => {
  it("resolves top-level string-union type aliases and collects all ternary branch literals without short-circuiting", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      type Stage = "idle" | "read" | "oldMarked";
      export const AliasTernarySoundness = defineFlow({
        name: "AliasTernarySoundness",
        states: ["active"],
        params: { atomic: { type: "bool" } },
        actors: { worker: { count: 1, initial: { stage: "idle" as Stage } } },
        initial: () => ({ status: "active" as const, bad: false }),
        invariants: { neverBad: ({ s }) => !s.bad },
        transitions: (t) => ({
          step1: t.on({
            from: ["active"],
            actor: "worker",
            guard: ({ actor }) => actor.stage === "idle",
            applyActor: ({ actor }) => ({ ...actor, stage: "read" as Stage }),
          }),
          step2: t.on({
            from: ["active"],
            actor: "worker",
            guard: ({ actor }) => actor.stage === "read",
            applyActor: ({ p, actor }) => ({ ...actor, stage: (p.atomic ? "idle" : "oldMarked") as Stage }),
          }),
          step3: t.on({
            from: ["active"],
            actor: "worker",
            guard: ({ actor }) => actor.stage === "oldMarked",
            apply: ({ s }) => ({ ...s, bad: true }),
            applyActor: ({ actor }) => ({ ...actor, stage: "idle" as Stage }),
          }),
        }),
      });
    `;
    const [buggy] = await verifyFlowSource(src, "<alias-ternary>.flow.ts", { assume: { atomic: false } });
    assert.equal(buggy.results[0].status, "violated");
    assert.equal(buggy.results[0].trace?.steps.length, 3);

    // Under atomic=true, step3 is legitimately gated off by --assume (not a genuinely dead transition!)
    const [fixed] = await verifyFlowSource(src, "<alias-ternary>.flow.ts", { assume: { atomic: true } });
    assert.equal(fixed.results[0].status, "proven");
    const step3Reach = fixed.reachability.find((r) => r.transition === "step3");
    assert.equal(step3Reach?.reachable, false);
    assert.equal(step3Reach?.disabledByAssume, true);
  });

  it("propagates enum domains across cross-table record copies (records.users[1].domain) and supports % modulo", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const CrossTableEnumCopy = defineFlow({
        name: "CrossTableEnumCopy",
        states: ["active"],
        records: {
          users: { count: 2, initial: (i) => ({ parity: i % 2, domain: i === 0 ? "victim" : "attacker" }) },
          workspaces: { count: 1, initial: { ssoDomain: "none" } },
        },
        initial: () => ({ status: "active" as const }),
        invariants: {
          neverAttackerDomain: ({ records }) => records.workspaces[0].ssoDomain !== "attacker",
          parityMatches: ({ records }) => records.users[0].parity === 0 && records.users[1].parity === 1,
        },
        transitions: (t) => ({
          copyDomain: t.on({
            from: ["active"],
            applyRecords: {
              workspaces: {
                at: () => 0,
                update: ({ records }) => ({ ssoDomain: records.users[1].domain }),
              },
            },
          }),
        }),
      });
    `;
    const [report] = await verifyFlowSource(src, "<cross-table-enum>.flow.ts");
    assert.equal(report.results[0].status, "violated");
    assert.equal(report.results[0].trace?.steps[0].snapshot.records?.workspaces?.[0].ssoDomain, "attacker");
    assert.equal(report.results[1].status, "proven");
    assert.ok(report.reachability.every((r) => r.reachable));
  });

  it("rejects out-of-range integer --assume values instead of vacuously proving broken invariants", async () => {
    const src = `
      import { defineFlow } from "invar-ts";
      export const BoundedParam = defineFlow({
        name: "BoundedParam",
        states: ["open"],
        params: { limit: { min: 1, max: 3 } },
        initial: () => ({ status: "open" as const, bad: true }),
        invariants: { neverBad: ({ s }) => !s.bad },
        transitions: {},
      });
    `;
    await assert.rejects(
      () => verifyFlowSource(src, "<oob-assume>.flow.ts", { assume: { limit: 7 } }),
      /Out-of-range value 7 for --assume limit/,
    );
    await assert.rejects(
      () => verifyFlowSource(src, "<oob-assume>.flow.ts", { assume: { limit: 0 } }),
      /Out-of-range value 0 for --assume limit/,
    );
  });
});
