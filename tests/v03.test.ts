import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { MedusaConcurrentCaptureFixed } from "../examples/medusa-concurrent-capture.fixed.flow.ts";
import { MedusaPaymentLedger } from "../examples/medusa-payment-ledger.flow.ts";
import { generateCounterexampleTest, writeCounterexampleTests } from "../dist/codegen.js";
import {
  assertTraceConforms,
  ConformanceError,
  createConformanceTracker,
  verifyTrace,
} from "../dist/conformance.js";
import { formatSetupSummary, readBundledSkill, runSetup } from "../dist/setup.js";
import { shutdownZ3, verifyFlowFiles } from "../dist/verifier.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");

after(async () => {
  await shutdownZ3();
});

describe("invar-ts v0.3 — runtime trace conformance", () => {
  it("tracks valid production transitions and verifies observed state matches spec", () => {
    const tracker = createConformanceTracker(MedusaPaymentLedger, {
      params: { authorizedAmount: 1000 },
      initialObserved: { status: "authorized", capturedAmount: 0, refundedAmount: 0 },
    });

    tracker.record("capturePayment", {
      args: { amount: 400 },
      observed: { status: "authorized", capturedAmount: 400 },
    });
    tracker.record("capturePayment", {
      args: { amount: 600 },
      observed: { status: "captured", capturedAmount: 1000 },
    });
    tracker.expectRejected("cancelPayment");
    tracker.record("refundPayment", {
      args: { amount: 250 },
      observed: { refundedAmount: 250 },
    });

    assert.equal(tracker.history().length, 4);
    assert.equal(tracker.state().s.status, "captured");
    assert.equal(tracker.state().s.refundedAmount, 250);
  });

  it("detects state drift when real code diverges from the verified model", () => {
    const tracker = createConformanceTracker(MedusaPaymentLedger, {
      params: { authorizedAmount: 1000 },
    });

    assert.throws(
      () =>
        tracker.record("capturePayment", {
          args: { amount: 400 },
          observed: { status: "authorized", capturedAmount: 500 },
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConformanceError);
        assert.equal(err.kind, "state_drift");
        assert.equal(err.stepIndex, 1);
        assert.equal(err.diffs?.[0]?.field, "state.capturedAmount");
        assert.equal(err.diffs?.[0]?.expected, 400);
        assert.equal(err.diffs?.[0]?.observed, 500);
        return true;
      },
    );
  });

  it("detects forbidden transitions and bidirectional guard mismatches", () => {
    const res = verifyTrace(MedusaPaymentLedger, {
      params: { authorizedAmount: 1000 },
      steps: [
        { action: "capturePayment", args: { amount: 1500 } },
      ],
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.kind, "unexpected_transition");
      assert.equal(res.stepIndex, 1);
    }

    const overStrict = verifyTrace(MedusaPaymentLedger, {
      params: { authorizedAmount: 1000 },
      steps: [
        { action: "capturePayment", args: { amount: 200 }, rejected: true },
      ],
    });
    assert.equal(overStrict.ok, false);
    if (!overStrict.ok) {
      assert.equal(overStrict.kind, "expected_rejection_but_allowed");
    }
  });

  it("verifies multi-actor conformance and catches actor drift", () => {
    const finalState = assertTraceConforms(MedusaConcurrentCaptureFixed, {
      params: { authorizedAmount: 500 },
      steps: [
        {
          action: "lockAndValidateCapture",
          actorIndex: 0,
          args: { amount: 300 },
          observed: {
            state: { status: "open", capturedAmount: 0 },
            actors: { worker: [{ stage: 1, plannedCapture: 300 }] },
          },
        },
        {
          action: "lockAndValidateCapture",
          actorIndex: 1,
          args: { amount: 300 },
          rejected: true,
        },
        {
          action: "commitCaptureAndUnlock",
          actorIndex: 0,
          observed: {
            state: { status: "open", capturedAmount: 300 },
            actors: { worker: [{ stage: 2, plannedCapture: 0 }] },
          },
        },
      ],
    });
    assert.equal(finalState.s.capturedAmount, 300);

    const badActor = verifyTrace(MedusaConcurrentCaptureFixed, {
      params: { authorizedAmount: 500 },
      steps: [
        {
          action: "lockAndValidateCapture",
          actorIndex: 0,
          args: { amount: 300 },
          observed: { actors: { worker: [{ stage: 0 }] } },
        },
      ],
    });
    assert.equal(badActor.ok, false);
    if (!badActor.ok) assert.equal(badActor.kind, "actor_drift");
  });
});

describe("invar-ts v0.3 — counterexample test export & PR markdown", () => {
  it("generates runnable vitest and node:test files from Z3 counterexamples", async () => {
    const buggyFile = path.join(ROOT, "examples", "medusa-concurrent-capture.buggy.flow.ts");
    const [report] = await verifyFlowFiles([buggyFile], { maxDepth: 6 });
    assert.equal(report.exportName, "MedusaConcurrentCaptureBuggy");

    const vitestFile = generateCounterexampleTest(report, { runner: "vitest" });
    assert.ok(vitestFile);
    assert.match(vitestFile.content, /from "vitest"/);
    assert.match(vitestFile.content, /import \{ MedusaConcurrentCaptureBuggy \}/);
    assert.match(vitestFile.content, /readCapturedTotal/);
    assert.match(vitestFile.content, /commitCapture/);
    assert.match(vitestFile.content, /checkInvariants/);

    // Write a real node:test file to a temp dir and execute it to confirm it actually runs & catches the bug!
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-codegen-"));
    try {
      const written = writeCounterexampleTests([report], tmpDir, { runner: "node" });
      assert.equal(written.length, 1);
      const testPath = written[0];
      assert.ok(fs.existsSync(testPath));
      // Generated test should FAIL because the buggy flow actually violates capturedWithinAuthorized!
      const cleanEnv = { ...process.env };
      delete cleanEnv.NODE_TEST_CONTEXT;
      let failed = false;
      try {
        execFileSync(process.execPath, ["--test", testPath], { cwd: ROOT, env: cleanEnv, stdio: "pipe" });
      } catch (err: any) {
        failed = true;
        const out = `${err.stdout ?? ""}${err.stderr ?? ""}`;
        assert.match(out, /capturedWithinAuthorized/);
      }
      assert.equal(failed, true, "Generated counterexample test must reproduce the bug and fail");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("includes Z3 counterexample traces in --markdown PR output", () => {
    const buggyFile = path.join(ROOT, "examples", "medusa-concurrent-capture.buggy.flow.ts");
    let output = "";
    try {
      execFileSync(process.execPath, [CLI, "verify", buggyFile, "--markdown"], {
        cwd: ROOT,
        encoding: "utf8",
      });
    } catch (err: any) {
      output = String(err.stdout ?? "");
    }
    assert.match(output, /Counterexample for <code>capturedWithinAuthorized<\/code>/);
    assert.match(output, /BREAKS capturedWithinAuthorized/);
    assert.match(output, /replay confirmed/);
    assert.match(output, /--emit-tests/);
  });
});

describe("invar-ts v0.3 — agent skill, invar setup, and MCP invar_generate_test", () => {
  it("bundles SKILL.md and safely merges MCP config without clobbering existing servers", () => {
    const skill = readBundledSkill();
    assert.match(skill, /name: invar-ts/);
    assert.match(skill, /createConformanceTracker/);
    const auditSkill = readBundledSkill("invar-audit");
    assert.match(auditSkill, /name: invar-audit/);
    assert.match(auditSkill, /CEGAR/);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "invar-setup-"));
    try {
      fs.writeFileSync(
        path.join(tmpDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { existing: { command: "echo", args: ["hi"] } } }, null, 2),
        "utf8",
      );

      // Dry-run does not write skill file
      const dry = runSetup({ target: "claude", write: false, cwd: tmpDir });
      assert.equal(fs.existsSync(path.join(tmpDir, ".claude", "skills", "invar-ts", "SKILL.md")), false);
      assert.match(formatSetupSummary(dry, tmpDir, false), /dry-run/);

      // --write merges .mcp.json and installs SKILL.md
      const applied = runSetup({ target: "all", write: true, cwd: tmpDir });
      assert.ok(applied.actions.length >= 4);
      const mcpJson = JSON.parse(fs.readFileSync(path.join(tmpDir, ".mcp.json"), "utf8"));
      assert.deepEqual(mcpJson.mcpServers.existing, { command: "echo", args: ["hi"] });
      assert.deepEqual(mcpJson.mcpServers["invar-ts"], { command: "npx", args: ["-y", "invar-ts", "mcp"] });
      assert.ok(fs.existsSync(path.join(tmpDir, ".claude", "skills", "invar-ts", "SKILL.md")));
      assert.ok(fs.existsSync(path.join(tmpDir, ".claude", "skills", "invar-audit", "SKILL.md")));
      assert.ok(fs.existsSync(path.join(tmpDir, ".cursor", "mcp.json")));
      assert.ok(fs.existsSync(path.join(tmpDir, ".agents", "skills", "invar-ts", "SKILL.md")));
      assert.ok(fs.existsSync(path.join(tmpDir, ".agents", "skills", "invar-audit", "SKILL.md")));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("exposes invar_generate_test over stdio MCP", async () => {
    const child = spawn(process.execPath, [CLI, "mcp"], { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"] });
    const responses: any[] = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) if (line.trim()) responses.push(JSON.parse(line));
    });
    const send = (msg: object) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    const waitFor = (id: number) =>
      new Promise<any>((resolve, reject) => {
        const deadline = Date.now() + 10_000;
        const tick = () => {
          const hit = responses.find((r) => r.id === id);
          if (hit) return resolve(hit);
          if (Date.now() > deadline) return reject(new Error(`Timeout waiting for MCP id=${id}`));
          setTimeout(tick, 10);
        };
        tick();
      });

    try {
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      await waitFor(1);

      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const list = await waitFor(2);
      const names = list.result.tools.map((t: any) => t.name);
      assert.ok(names.includes("invar_generate_test"));

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "invar_generate_test",
          arguments: { files: ["examples/medusa-concurrent-capture.buggy.flow.ts"], runner: "vitest" },
        },
      });
      const gen = await waitFor(3);
      const payload = JSON.parse(gen.result.content[0].text);
      assert.equal(payload.ok, true);
      assert.equal(payload.count, 1);
      assert.match(payload.tests[0].content, /MedusaConcurrentCaptureBuggy/);
      assert.match(payload.tests[0].content, /capturedWithinAuthorized/);
    } finally {
      child.stdin.end();
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  });
});
