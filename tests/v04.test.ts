import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { defineFlow } from "../dist/index.js";
import { createConformanceTracker, ConformanceError } from "../dist/test.js";
import { discoverFlowFiles } from "../dist/mcp.js";
import { runSetup } from "../dist/setup.js";
import { evaluateCasesInZ3, shutdownZ3, verifyFlowFiles, verifyFlowSource } from "../dist/verifier.js";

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
  ].map((f) => path.join(templatesDir, f));

  it("verifies all 4 starter audit templates catch their bugs with confirmed JS replay and zero dead transitions", async () => {
    const reports = await verifyFlowFiles(templateFiles, { maxDepth: 6, replay: true });
    assert.equal(reports.length, 4);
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
