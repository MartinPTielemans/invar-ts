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
import { shutdownZ3, verifyFlowFiles, verifyFlowSource } from "../dist/verifier.js";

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

  test("invar init scaffolds all 11 starter templates and every template passes Z3 verification with zero dead transitions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v07-init-"));
    try {
      const createdFlows: string[] = [];
      for (const tpl of STARTER_TEMPLATES) {
        const res = runInit({ cwd: tmpDir, template: tpl.id, dir: "flows", ci: tpl.id === "payment-ledger" });
        assert.equal(res.template, tpl.id);
        assert.equal(res.files[0]?.status, "written");
        createdFlows.push(res.files[0].path);
      }
      assert.equal(createdFlows.length, 11);
      assert.ok(fs.existsSync(path.join(tmpDir, ".github/workflows/invar.yml")));

      // Re-running without --force safely skips existing files
      const second = runInit({ cwd: tmpDir, template: "payment-ledger", dir: "flows" });
      assert.equal(second.files[0]?.status, "skipped");

      // Every single starter template must be 100% Z3-proven with zero dead transitions!
      const reports = await verifyFlowFiles(createdFlows, { kInduction: 3 });
      assert.equal(reports.length, 11);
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
      assert.equal(listed.length, 11);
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

  test("v0.7.2: const bounds, optional guard, file:line parser/SMT errors, bool-param split, and quieter --quiet output", async () => {
    // 1. Top-level const in args/params min/max & record count + optional guard
    const constBoundsSource = `
      import { defineFlow } from "invar-ts";
      const MIN_STEP = 1;
      const MAX_STEP = 4;
      const NUM_ROWS = 2;
      export const ConstBoundsFlow = defineFlow({
        name: "ConstBounds",
        states: ["active"] as const,
        params: { cap: { min: MIN_STEP, max: MAX_STEP } },
        records: { rows: { count: NUM_ROWS, initial: { v: 0 } } },
        initial: () => ({ status: "active" as const, total: 0 }),
        invariants: { nonNeg: ({ s }) => s.total >= 0 },
        transitions: (t) => ({
          bump: t.on({
            from: "active",
            args: { delta: { type: "int", min: MIN_STEP, max: MAX_STEP } },
            apply: ({ s, args }) => ({ ...s, total: s.total + args.delta }),
          }),
        }),
      });
    `;
    const [constRep] = await verifyFlowSource(constBoundsSource, "const-bounds.flow.ts");
    assert.equal(constRep.results[0]?.status, "proven");
    assert.equal(constRep.reachability[0]?.reachable, true);

    // 2. Parser errors include file:line:col; Unknown identifier "state" hints s.status
    await assert.rejects(
      () =>
        verifyFlowSource(
          `import { defineFlow } from "invar-ts";\nexport const Bad = defineFlow({\n  name: "Bad",\n  states: ["active"] as const,\n  bogusKey: 1,\n  initial: () => ({ status: "active" as const }),\n  invariants: { ok: () => true },\n  transitions: () => ({}),\n});`,
          "bad-key.flow.ts",
        ),
      /bad-key\.flow\.ts:5:\d+: Unknown property "bogusKey"/,
    );
    await assert.rejects(
      () =>
        verifyFlowSource(
          `import { defineFlow } from "invar-ts";\nexport const StateHint = defineFlow({\n  name: "StateHint",\n  states: ["active"] as const,\n  initial: () => ({ status: "active" as const }),\n  invariants: { ok: () => state === "active" },\n  transitions: () => ({}),\n});`,
          "state-hint.flow.ts",
        ),
      /state-hint\.flow\.ts:6:\d+: Unknown identifier: "state" \(did you mean "s\.status"\?\)/,
    );

    // 3. Bool-param split summary + quieter --quiet output on record-heavy counterexample
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v072-"));
    try {
      const splitFile = path.join(tmpDir, "split.flow.ts");
      fs.writeFileSync(
        splitFile,
        `import { defineFlow } from "invar-ts";
export const SplitFlow = defineFlow({
  name: "SplitFlow",
  states: ["active"] as const,
  params: { fixEnabled: { type: "bool" } },
  records: { users: { count: 2, initial: (i) => ({ admin: i === 0 }) } },
  initial: () => ({ status: "active" as const, leaked: false }),
  invariants: { safe: ({ s }) => !s.leaked },
  transitions: (t) => ({
    act: t.on({
      from: "active",
      args: { uid: { type: "index", record: "users" } },
      guard: ({ p, records, args }) => !p.fixEnabled || records.users[args.uid].admin,
      apply: ({ s, records, args }) => ({ ...s, leaked: s.leaked || !records.users[args.uid].admin }),
    }),
  }),
});
`,
        "utf8",
      );
      const [splitRep] = await verifyFlowFiles([splitFile], { replay: false });
      assert.equal(splitRep.results[0]?.status, "violated");
      assert.equal(splitRep.boolParamSplits?.length, 1);
      assert.deepEqual(splitRep.boolParamSplits?.[0], {
        param: "fixEnabled",
        violatedValue: false,
        oppositeValue: true,
        oppositeProven: 1,
        oppositeTotal: 1,
        oppositeAllProven: true,
      });

      const quietOut = execFileSync(process.execPath, [cliPath, "verify", splitFile, "--quiet", "--expect-violated", "--no-replay"], {
        encoding: "utf8",
      });
      assert.match(quietOut, /actor\/record rows omitted in --quiet/);
      assert.match(quietOut, /param fixEnabled: false → violated · true → 1\/1 proven/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
