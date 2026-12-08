import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import * as assert from "node:assert/strict";
import {
  checkSourceAnchors,
  computeAnchorHash,
  defineFlow,
  formatVerifySarif,
  resolveSymbolSpan,
  runInit,
  stampSourceAnchors,
  STARTER_TEMPLATES,
} from "../dist/index.js";
import { shutdownZ3, verifyFlowFiles } from "../dist/verifier.js";

const cliPath = path.resolve(import.meta.dirname, "../dist/cli.js");

describe("invar-ts v0.7.0 — AST symbol anchors, production runtime hydrate/tryStep, invar init, & SARIF", () => {
  after(async () => {
    await shutdownZ3();
  });

  test("AST symbol anchors hash only the symbol span and ignore unrelated edits elsewhere in the file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v07-ast-"));
    try {
      const implFile = path.join(tmpDir, "billing.ts");
      const v1 = [
        "export function helperBefore() {",
        "  return 1;",
        "}",
        "",
        "export class PaymentService {",
        "  capture(amount: number) {",
        "    if (amount <= 0) throw new Error('bad');",
        "    return amount;",
        "  }",
        "}",
        "",
        "export const cancelPayment = (id: string) => {",
        "  return id.length > 0;",
        "};",
      ].join("\n");
      fs.writeFileSync(implFile, v1, "utf8");

      const methodSpan = resolveSymbolSpan(v1, implFile, "PaymentService.capture");
      assert.ok(methodSpan);
      assert.equal(methodSpan.kind, "ast");
      assert.equal(methodSpan.startLine, 6);
      assert.equal(methodSpan.endLine, 9);

      const flowFile = path.join(tmpDir, "billing.flow.ts");
      fs.writeFileSync(
        flowFile,
        `import { defineFlow } from "invar-ts";
export const BillingFlow = defineFlow({
  name: "BillingFlow",
  source: "billing.ts#PaymentService",
  states: ["open", "closed"] as const,
  initial: () => ({ status: "open" as "open" | "closed" }),
  invariants: { ok: () => true },
  transitions: (t) => ({
    capture: t.on({ from: "open", source: "billing.ts#PaymentService.capture", apply: ({ s }) => ({ ...s }) }),
    cancel: t.on({ from: "open", to: "closed", source: "billing.ts#cancelPayment", apply: ({ s }) => ({ ...s }) }),
  }),
});
`,
        "utf8",
      );

      // Stamp hashes automatically via stampSourceAnchors
      const stampRes = stampSourceAnchors([flowFile], { cwd: tmpDir, write: true });
      assert.equal(stampRes.ok, true);
      assert.equal(stampRes.stamped, 3);
      assert.equal(stampRes.errors, 0);

      // Clean immediately after stamp
      const clean = checkSourceAnchors([flowFile], { cwd: tmpDir });
      assert.equal(clean.ok, true);
      assert.equal(clean.checked, 3);

      // Edit UNRELATED function + add imports at top -> symbol hashes stay 100% clean!
      const v2 = [
        "// added top comment",
        "export function helperBefore() {",
        "  return 999;",
        "}",
        "export function brandNewHelper() { return 42; }",
        "",
        "export class PaymentService {",
        "  capture(amount: number) {",
        "    if (amount <= 0) throw new Error('bad');",
        "    return amount;",
        "  }",
        "}",
        "",
        "export const cancelPayment = (id: string) => {",
        "  return id.length > 0;",
        "};",
      ].join("\n");
      fs.writeFileSync(implFile, v2, "utf8");
      const stillClean = checkSourceAnchors([flowFile], { cwd: tmpDir });
      assert.equal(stillClean.ok, true, "Unrelated edits must not break AST symbol hashes");

      // Now edit PaymentService.capture itself -> catches drift on PaymentService + PaymentService.capture, while cancelPayment stays ok!
      const v3 = v2.replace("if (amount <= 0) throw new Error('bad');", "// guard removed!");
      fs.writeFileSync(implFile, v3, "utf8");
      const drifted = checkSourceAnchors([flowFile], { cwd: tmpDir });
      assert.equal(drifted.ok, false);
      assert.equal(drifted.failed, 2);
      assert.equal(drifted.items.find((i) => i.owner === "transition:capture")?.status, "hash_mismatch");
      assert.equal(drifted.items.find((i) => i.owner === "transition:cancel")?.status, "ok");

      // computeAnchorHash({ symbol }) matches actualSha256
      const symHash = computeAnchorHash(implFile, { symbol: "cancelPayment" });
      assert.equal(symHash, drifted.items.find((i) => i.owner === "transition:cancel")?.actualSha256);

      // Re-stamping via CLI check-anchors --stamp brings anchors back to clean
      const cliOut = execFileSync(process.execPath, [cliPath, "check-anchors", flowFile, "--stamp", "--cwd", tmpDir, "--json"], {
        encoding: "utf8",
      });
      const cliStamp = JSON.parse(cliOut);
      assert.equal(cliStamp.ok, true);
      assert.equal(cliStamp.stamped, 2);
      assert.equal(checkSourceAnchors([flowFile], { cwd: tmpDir }).ok, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("production runtime hydrate(), tryStep(), and allowedTransitions() work cleanly on persisted state", () => {
    const Ledger = defineFlow({
      name: "RuntimeLedger",
      states: ["authorized", "captured", "canceled"] as const,
      params: { authorizedAmount: { min: 1 } },
      initial: () => ({
        status: "authorized" as "authorized" | "captured" | "canceled",
        capturedAmount: 0,
        refundedAmount: 0,
      }),
      derived: {
        remaining: ({ s, p }) => (s.status === "canceled" ? 0 : p.authorizedAmount - s.capturedAmount),
      },
      invariants: {
        capturedWithinAuthorized: ({ s, p }) => s.capturedAmount <= p.authorizedAmount,
        refundedWithinCaptured: ({ s }) => s.refundedAmount <= s.capturedAmount,
      },
      transitions: (t) => ({
        capture: t.on({
          from: ["authorized"],
          args: { amount: "int" },
          guard: ({ d, args }) => args.amount > 0 && args.amount <= d.remaining,
          apply: ({ s, p, args }) => {
            const next = s.capturedAmount + args.amount;
            return { ...s, capturedAmount: next, status: next >= p.authorizedAmount ? "captured" : "authorized" };
          },
        }),
        cancel: t.on({
          from: ["authorized"],
          to: "canceled",
          guard: ({ s }) => s.capturedAmount === 0,
          apply: ({ s }) => ({ ...s }),
        }),
      }),
    });

    // Hydrate from DB row mid-lifecycle
    const hydrated = Ledger.hydrate({
      p: { authorizedAmount: 1000 },
      s: { status: "authorized", capturedAmount: 400, refundedAmount: 0 },
    });
    assert.deepEqual(Ledger.allowedTransitions(hydrated), ["capture"]);

    // Rejects corrupted persisted state by default
    assert.throws(
      () =>
        Ledger.hydrate({
          p: { authorizedAmount: 1000 },
          s: { status: "authorized", capturedAmount: 1500, refundedAmount: 0 },
        }),
      /Hydrated state violates: capturedWithinAuthorized/,
    );

    // tryStep returns structured error instead of throwing
    const overCapture = Ledger.tryStep(hydrated, "capture", { args: { amount: 700 } });
    assert.equal(overCapture.ok, false);
    if (!overCapture.ok) assert.equal(overCapture.reason, "guard_rejected");

    const badCancel = Ledger.tryStep(hydrated, "cancel");
    assert.equal(badCancel.ok, false);
    if (!badCancel.ok) assert.equal(badCancel.reason, "guard_rejected");

    const okCapture = Ledger.tryStep(hydrated, "capture", { args: { amount: 600 } });
    assert.equal(okCapture.ok, true);
    if (okCapture.ok) {
      assert.equal(okCapture.next.s.status, "captured");
      assert.equal(okCapture.derived.remaining, 0);
      assert.deepEqual(Ledger.allowedTransitions(okCapture.next), []);
      const afterCaptured = Ledger.tryStep(okCapture.next, "capture", { args: { amount: 1 } });
      assert.equal(afterCaptured.ok, false);
      if (!afterCaptured.ok) assert.equal(afterCaptured.reason, "invalid_status");
    }
  });

  test("invar init scaffolds all 7 starter templates and every template passes Z3 verification with zero dead transitions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v07-init-"));
    try {
      const createdFlows: string[] = [];
      for (const tpl of STARTER_TEMPLATES) {
        const res = runInit({ cwd: tmpDir, template: tpl.id, dir: "flows", ci: tpl.id === "payment-ledger" });
        assert.equal(res.template, tpl.id);
        assert.equal(res.files[0]?.status, "written");
        createdFlows.push(res.files[0].path);
      }
      assert.equal(createdFlows.length, 7);
      assert.ok(fs.existsSync(path.join(tmpDir, ".github/workflows/invar.yml")));

      // Re-running without --force safely skips existing files
      const second = runInit({ cwd: tmpDir, template: "payment-ledger", dir: "flows" });
      assert.equal(second.files[0]?.status, "skipped");

      // Every single starter template must be 100% Z3-proven with zero dead transitions!
      const reports = await verifyFlowFiles(createdFlows, { kInduction: 3 });
      assert.equal(reports.length, 7);
      for (const r of reports) {
        for (const inv of r.results) {
          assert.equal(inv.status, "proven", `${r.flowName}.${inv.name} should be proven (got ${inv.status})`);
        }
        for (const reach of r.reachability) {
          assert.equal(reach.reachable, true, `${r.flowName}.${reach.transition} should be reachable`);
        }
      }

      // CLI invar init --list works
      const listOut = execFileSync(process.execPath, [cliPath, "init", "--list", "--json"], { encoding: "utf8" });
      const listed = JSON.parse(listOut);
      assert.equal(listed.length, 7);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("--sarif emits valid SARIF 2.1.0 diagnostics for invariant violations and drifted source anchors", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v07-sarif-"));
    try {
      const implFile = path.join(tmpDir, "wallet.ts");
      fs.writeFileSync(implFile, "export function withdraw(n: number) { return n; }\n", "utf8");
      const flowFile = path.join(tmpDir, "wallet.flow.ts");
      fs.writeFileSync(
        flowFile,
        `import { defineFlow } from "invar-ts";
export const BuggyWallet = defineFlow({
  name: "BuggyWallet",
  states: ["open"] as const,
  initial: () => ({ status: "open" as const, balance: 10 }),
  invariants: { nonNegative: ({ s }) => s.balance >= 0 },
  transitions: (t) => ({
    withdraw: t.on({
      from: "open",
      source: "wallet.ts#withdraw@sha256:000000000000",
      args: { amount: { type: "int", min: 1 } },
      apply: ({ s, args }) => ({ ...s, balance: s.balance - args.amount }),
    }),
  }),
});
`,
        "utf8",
      );

      const reports = await verifyFlowFiles([flowFile]);
      const anchors = checkSourceAnchors([flowFile], { cwd: tmpDir });
      const sarif = formatVerifySarif(reports, anchors, { cwd: tmpDir, version: "0.7.0" }) as any;
      assert.equal(sarif.version, "2.1.0");
      assert.equal(sarif.runs[0].tool.driver.name, "invar-ts");
      const ruleIds = sarif.runs[0].results.map((r: any) => r.ruleId);
      assert.ok(ruleIds.includes("invar/invariant-violated"));
      assert.ok(ruleIds.includes("invar/source-anchor-drift"));

      // CLI --sarif <file> writes SARIF file even when verification fails (exit code 1)
      const sarifOutPath = path.join(tmpDir, "out.sarif");
      let exitedNonZero = false;
      try {
        execFileSync(process.execPath, [cliPath, "verify", flowFile, "--check-anchors", "--cwd", tmpDir, "--sarif", sarifOutPath], {
          encoding: "utf8",
          stdio: "pipe",
        });
      } catch {
        exitedNonZero = true;
      }
      assert.equal(exitedNonZero, true);
      assert.ok(fs.existsSync(sarifOutPath));
      const written = JSON.parse(fs.readFileSync(sarifOutPath, "utf8"));
      assert.equal(written.version, "2.1.0");
      assert.ok(written.runs[0].results.length >= 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
