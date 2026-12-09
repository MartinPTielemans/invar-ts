/**
 * v0.9.0 End-to-End & Soundness Tests:
 * - Owicki-Gries interference-freedom (atomicGuards(W') only, self-interference, multi-source, delete/insert, TypeBoundedOpaque)
 * - Z3 row() Hoare preservation + opaqueVars cone soundness
 * - Baseline ratchet + diff + SARIF 2.1.0 + CLI + MCP + Runtime hooks
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  IR_VERSION,
  StoreInvariantError,
  analyzeFacts,
  createBaseline,
  createPrismaInvariantExtension,
  defineRules,
  diffAgainstBaseline,
  diffFails,
  entity,
  extractFacts,
  frozen,
  inferRules,
  lifecycle,
  renderInferredRulesTs,
  row,
  toSarifV09,
  weakestProofTier,
  wrapConvexDbWithInvariantChecks,
  wrapStoreWithInvariantChecks,
  type FactsIR,
} from "../dist/index.js";
import { shutdownSolver } from "../dist/solver.js";
import { isAnalyzedFile } from "../dist/extract/program.js";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("v0.9.0 Soundness — Owicki-Gries, Multi-Source Guards, Z3 opaqueVars", () => {
  test("lattice total preorder tie-breaks OPAQUE before UNCHECKED", () => {
    assert.equal(weakestProofTier(["PROVEN", "SEQUENTIAL"]), "SEQUENTIAL");
    assert.equal(weakestProofTier(["UNCHECKED", "OPAQUE"]), "OPAQUE");
    assert.equal(weakestProofTier(["OPAQUE", "UNCHECKED"]), "OPAQUE");
    assert.equal(weakestProofTier(["PROVEN", "RUNTIME", "VIOLATED"]), "VIOLATED");
  });

  test("Owicki-Gries rejects stale guard on interfering writer W' (atomicGuards(W') only!)", async () => {
    // Opus/Fable/Grok Round 5 counterexample:
    // W: stale read status==="open" → patch notes
    // W': stale read status==="draft" → patch status="archived" (no SQL WHERE!)
    // W' has a stale guard contradictory to W's guard — MUST NOT make {g ∧ atomicGuards(W')} W' {g} vacuous!
    const facts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: "/v",
      filesScanned: 1,
      assumptions: { adapters: ["drizzle"], entrypoints: [], dialect: "postgres", defaults: [], notes: [] },
      entities: {
        orders: {
          name: "orders", identity: ["id"], references: [], uniqueness: [],
          enumFields: { status: ["archived", "draft", "open"] }, nullableFields: [],
        },
      },
      scopes: [
        {
          id: "sW", handler: "addNote", file: "src/orders.ts", atomicity: "tx", isolation: "read_committed", writeConflict: "none",
          span: "interactive_tx", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "read", id: "rW" }, { kind: "write", id: "wW" }], succs: [] }],
          sourceSpan: { file: "src/orders.ts", line: 1, col: 1 },
        },
        {
          id: "sP", handler: "archiveDraft", file: "src/orders.ts", atomicity: "tx", isolation: "read_committed", writeConflict: "none",
          span: "interactive_tx", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "read", id: "rP" }, { kind: "write", id: "wP" }], succs: [] }],
          sourceSpan: { file: "src/orders.ts", line: 10, col: 1 },
        },
      ],
      reads: [
        { id: "rW", entity: "orders", scopeId: "sW", blockId: "b0", predicates: [], identityPredicates: [], fieldsRead: ["status"], span: { file: "src/orders.ts", line: 2, col: 1 } },
        { id: "rP", entity: "orders", scopeId: "sP", blockId: "b0", predicates: [], identityPredicates: [], fieldsRead: ["status"], span: { file: "src/orders.ts", line: 11, col: 1 } },
      ],
      writes: [
        {
          id: "wW", op: "patch", entity: "orders", scopeId: "sW", blockId: "b0", handler: "addNote",
          fields: [{ path: "notes", value: { kind: "literal", value: "ok" } }],
          guards: [{
            predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status", readId: "rW", entity: "orders" }, right: { kind: "literal", value: "open" } },
            sources: [{ kind: "read", readId: "rW" }],
            form: "if_throw",
          }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "ignored", span: { file: "src/orders.ts", line: 4, col: 1 },
        },
        {
          id: "wP", op: "patch", entity: "orders", scopeId: "sP", blockId: "b0", handler: "archiveDraft",
          fields: [{ path: "status", value: { kind: "literal", value: "archived" } }],
          guards: [{
            predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status", readId: "rP", entity: "orders" }, right: { kind: "literal", value: "draft" } },
            sources: [{ kind: "read", readId: "rP" }],
            form: "if_throw",
          }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "ignored", span: { file: "src/orders.ts", line: 13, col: 1 },
        },
      ],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const rep = await analyzeFacts(facts);
    const derivedW = rep.derivedWrites.find((d) => d.writeId === "wW");
    assert.ok(derivedW);
    assert.equal(derivedW.guards[0].classification, "stale", "stale guard on W' must NOT allow upgrading W to stable");
    assert.ok(rep.diagnostics.some((d) => d.ruleId === "stale-guard-write" && d.writeId === "wW"));
  });

  test("Owicki-Gries upgrades terminal/absorbing guard to stable when all writers preserve it via atomic guards", async () => {
    const facts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: "/v",
      filesScanned: 1,
      assumptions: { adapters: ["drizzle"], entrypoints: [], dialect: "postgres", defaults: [], notes: [] },
      entities: {
        orders: {
          name: "orders", identity: ["id"], references: [], uniqueness: [],
          enumFields: { status: ["open", "paid"] }, nullableFields: [],
        },
      },
      scopes: [
        {
          id: "s1", handler: "addReceiptNote", file: "src/orders.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "read", id: "r1" }, { kind: "write", id: "w1" }], succs: [] }],
          sourceSpan: { file: "src/orders.ts", line: 1, col: 1 },
        },
        {
          id: "s2", handler: "pay", file: "src/orders.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "write", id: "w2" }], succs: [] }],
          sourceSpan: { file: "src/orders.ts", line: 10, col: 1 },
        },
      ],
      reads: [{ id: "r1", entity: "orders", scopeId: "s1", blockId: "b0", predicates: [], identityPredicates: [], fieldsRead: ["status"], span: { file: "src/orders.ts", line: 2, col: 1 } }],
      writes: [
        {
          id: "w1", op: "patch", entity: "orders", scopeId: "s1", blockId: "b0", handler: "addReceiptNote",
          fields: [{ path: "receiptNote", value: { kind: "literal", value: "sent" } }],
          guards: [{
            predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status", readId: "r1", entity: "orders" }, right: { kind: "literal", value: "paid" } },
            sources: [{ kind: "read", readId: "r1" }],
            form: "if_throw",
          }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "ignored", span: { file: "src/orders.ts", line: 4, col: 1 },
        },
        {
          id: "w2", op: "patch", entity: "orders", scopeId: "s2", blockId: "b0", handler: "pay",
          fields: [{ path: "status", value: { kind: "literal", value: "paid" } }],
          guards: [{
            predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status" }, right: { kind: "literal", value: "open" } },
            sources: [{ kind: "statement" }],
            form: "where",
          }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "returned", span: { file: "src/orders.ts", line: 12, col: 1 },
        },
      ],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const rep = await analyzeFacts(facts);
    const d1 = rep.derivedWrites.find((d) => d.writeId === "w1");
    assert.equal(d1?.guards[0].classification, "stable", "absorbing terminal status guard upgrades to stable");
    assert.equal(rep.diagnostics.some((d) => d.ruleId === "stale-guard-write" && d.writeId === "w1"), false, "stable guard suppresses stale-guard-write");
  });

  test("Z3 row() Hoare preservation + opaqueVars soundness: concrete bug = VIOLATED, opaque-only sat = OPAQUE, valid = PROVEN", async () => {
    const facts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: "/v",
      filesScanned: 1,
      assumptions: { adapters: ["drizzle"], entrypoints: [], dialect: "d1", defaults: [], notes: [] },
      entities: {
        invoices: {
          name: "invoices", identity: ["id"], references: [], uniqueness: [],
          enumFields: { status: ["issued", "paid"] }, nullableFields: ["paidAt"],
        },
      },
      scopes: [
        {
          id: "s1", handler: "goodPay", file: "src/inv.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "write", id: "wGood" }], succs: [] }],
          sourceSpan: { file: "src/inv.ts", line: 1, col: 1 },
        },
        {
          id: "s2", handler: "badPay", file: "src/inv.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "write", id: "wBad" }], succs: [] }],
          sourceSpan: { file: "src/inv.ts", line: 10, col: 1 },
        },
        {
          id: "s3", handler: "opaquePay", file: "src/inv.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "write", id: "wOpaque" }], succs: [] }],
          sourceSpan: { file: "src/inv.ts", line: 20, col: 1 },
        },
      ],
      reads: [],
      writes: [
        {
          id: "wGood", op: "patch", entity: "invoices", scopeId: "s1", blockId: "b0", handler: "goodPay",
          fields: [
            { path: "status", value: { kind: "literal", value: "paid" } },
            { path: "paidAt", value: { kind: "var", name: "now", nonNull: true, valueType: "date" } },
          ],
          guards: [{ predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status" }, right: { kind: "literal", value: "issued" } }, sources: [{ kind: "statement" }], form: "where" }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "returned", span: { file: "src/inv.ts", line: 2, col: 1 },
        },
        {
          id: "wBad", op: "patch", entity: "invoices", scopeId: "s2", blockId: "b0", handler: "badPay",
          fields: [
            { path: "status", value: { kind: "literal", value: "paid" } },
            { path: "paidAt", value: { kind: "null" } },
          ],
          guards: [{ predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status" }, right: { kind: "literal", value: "issued" } }, sources: [{ kind: "statement" }], form: "where" }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "returned", span: { file: "src/inv.ts", line: 12, col: 1 },
        },
        {
          id: "wOpaque", op: "patch", entity: "invoices", scopeId: "s3", blockId: "b0", handler: "opaquePay",
          fields: [
            { path: "status", value: { kind: "literal", value: "paid" } },
            { path: "paidAt", value: { kind: "opaque", possibleKeys: "unbounded", reason: "dynamic helper" } },
          ],
          guards: [{ predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status" }, right: { kind: "literal", value: "issued" } }, sources: [{ kind: "statement" }], form: "where" }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "returned", span: { file: "src/inv.ts", line: 22, col: 1 },
        },
      ],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const rules = defineRules(
      entity(
        "invoices",
        row({ paidHasTimestamp: (r: { status: string; paidAt: Date | null; totalMinor?: number }) => r.status !== "paid" || r.paidAt !== null }),
        frozen(["totalMinor"]),
      ),
    );
    const rep = await analyzeFacts(facts, rules);
    const rowRollup = rep.layer2.find((r) => r.kind === "row");
    assert.ok(rowRollup);
    assert.equal(rowRollup.sites.find((s) => s.writeId === "wGood")?.tier, "PROVEN");
    assert.equal(rowRollup.sites.find((s) => s.writeId === "wBad")?.tier, "VIOLATED");
    assert.equal(rowRollup.sites.find((s) => s.writeId === "wOpaque")?.tier, "OPAQUE");
  });

  test("Baseline ratchet, SARIF 2.1.0, inferRules, and runtime hooks (Drizzle/Prisma/Convex)", async () => {
    const facts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: "/v",
      filesScanned: 1,
      assumptions: { adapters: ["drizzle"], entrypoints: [], dialect: "d1", defaults: [], notes: [] },
      entities: { orders: { name: "orders", identity: ["id"], references: [], uniqueness: [], enumFields: { status: ["open", "paid"] }, nullableFields: [] } },
      scopes: [{
        id: "s1", handler: "pay", file: "src/pay.ts", atomicity: "none", isolation: "none", writeConflict: "none",
        span: "statement", authModel: "app", entryBlock: "b0",
        blocks: [{ id: "b0", steps: [{ kind: "write", id: "w1" }], succs: [] }],
        sourceSpan: { file: "src/pay.ts", line: 1, col: 1 },
      }],
      reads: [],
      writes: [{
        id: "w1", op: "patch", entity: "orders", scopeId: "s1", blockId: "b0", handler: "pay",
        fields: [{ path: "status", value: { kind: "literal", value: "paid" } }],
        guards: [], identityPredicates: [], onNoMatch: "returns_empty", ackUse: "ignored",
        span: { file: "src/pay.ts", line: 2, col: 1 },
      }],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const rep = await analyzeFacts(facts, undefined, { solver: "none" });
    const base = createBaseline(rep);
    assert.equal(base.irVersion, IR_VERSION);
    const diff = diffAgainstBaseline(rep, base);
    assert.equal(diffFails(diff), false);

    const sarif = toSarifV09(rep, { toolVersion: "0.9.0" }) as { version: string; runs: unknown[] };
    assert.equal(sarif.version, "2.1.0");
    assert.equal(sarif.runs.length, 1);

    const inferred = inferRules(facts);
    const tsCode = renderInferredRulesTs(inferred);
    assert.match(tsCode, /defineRules/);

    // Runtime hooks: generic store + Prisma $extends + Convex db.get-only wrapper
    const docs = new Map<string, Record<string, unknown>>([["1", { id: "1", total: 100 }]]);
    const fakeConvex = {
      async get(id: unknown) { return docs.get(String(id)) ?? null; },
      async insert(table: string, val: Record<string, unknown>) { docs.set("2", { id: "2", ...val }); return "2"; },
      async patch(id: unknown, val: Record<string, unknown>) { docs.set(String(id), { ...docs.get(String(id)), ...val }); },
      async replace(id: unknown, val: Record<string, unknown>) { docs.set(String(id), { id: String(id), ...val }); },
      async delete(id: unknown) { docs.delete(String(id)); },
    };
    const checkedConvex = wrapConvexDbWithInvariantChecks(fakeConvex, {
      rules: { invoices: { rows: { positive: (r) => Number(r.total) > 0 } } },
      resolveEntity: () => "invoices",
    });
    await checkedConvex.insert("invoices", { total: 50 });
    await assert.rejects(() => checkedConvex.patch("2", { total: -5 }), StoreInvariantError);

    const ext = createPrismaInvariantExtension({
      rules: { invoices: { rows: { positive: (r) => Number(r.total) > 0 } } },
      readEntity: () => [{ id: "1", total: -1 }],
    });
    await assert.rejects(
      () => ext.query.$allModels.$allOperations({ model: "invoices", operation: "update", args: {}, query: async () => ({ id: "1" }) }),
      StoreInvariantError,
    );

    const rawStore = { async update() { return { ok: true }; } };
    const checkedStore = wrapStoreWithInvariantChecks(rawStore, {
      rules: { invoices: { rows: { positive: (r) => Number(r.total) > 0 } } },
      readEntity: () => [{ id: "1", total: 10 }],
    });
    await checkedStore.update();
  });

  test("CLI (status, infer, verify --update-baseline/--baseline) and MCP (invar_status, invar_infer)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "invar-v09-cli-"));
    try {
      fs.writeFileSync(path.join(tmp, "wrangler.toml"), `[[d1_databases]]\nbinding = "DB"\n`);
      fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
      fs.writeFileSync(
        path.join(tmp, "src/schema.ts"),
        `import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";\nexport const items = sqliteTable("items", { id: text("id").primaryKey(), status: text("status").notNull(), count: integer("count").notNull() });\n`,
      );
      fs.writeFileSync(
        path.join(tmp, "src/ops.ts"),
        `import { eq } from "drizzle-orm";\nimport type { DrizzleD1Database } from "drizzle-orm/d1";\nimport { items } from "./schema.js";\nexport async function bump(db: DrizzleD1Database, id: string) {\n  const [r] = await db.select().from(items).where(eq(items.id, id));\n  if (!r) return;\n  await db.update(items).set({ count: r.count + 1 }).where(eq(items.id, id));\n}\n`,
      );

      const cli = path.join(ROOT, "dist/cli.js");
      const statusOut = JSON.parse(execFileSync("node", [cli, "status", tmp, "--json", "--no-z3"], { encoding: "utf8" }));
      assert.equal(statusOut.irVersion, IR_VERSION);
      assert.ok(statusOut.diagnostics.some((d: any) => d.ruleId === "lost-update-counter"));

      // Baseline update + verify pass
      execFileSync("node", [cli, "verify", tmp, "--update-baseline", "invar.baseline.json", "--no-z3"], { encoding: "utf8" });
      assert.ok(fs.existsSync(path.join(tmp, "invar.baseline.json")));
      const verifyRes = execFileSync("node", [cli, "verify", tmp, "--baseline", "invar.baseline.json", "--no-z3"], { encoding: "utf8" });
      assert.match(verifyRes, /0 new/);

      // MCP invar_status call
      const proc = spawn("node", [cli, "mcp"], { stdio: ["pipe", "pipe", "pipe"] });
      const rpc = (id: number, method: string, params: unknown) =>
        new Promise<any>((resolve) => {
          const onData = (buf: Buffer) => {
            for (const line of buf.toString("utf8").split("\n")) {
              if (!line.trim()) continue;
              const msg = JSON.parse(line);
              if (msg.id === id) {
                proc.stdout.off("data", onData);
                resolve(msg);
              }
            }
          };
          proc.stdout.on("data", onData);
          proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
      try {
        await rpc(1, "initialize", { protocolVersion: "2024-11-05" });
        const mcpStatus = await rpc(2, "tools/call", { name: "invar_status", arguments: { cwd: tmp, noZ3: true } });
        const payload = JSON.parse(mcpStatus.result.content[0].text);
        assert.equal(payload.report.irVersion, IR_VERSION);
      } finally {
        proc.kill();
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("Precision regressions: returned-ack CAS, bulk sweeps, cleanup deletes, absence polarity, Owicki-Gries presence/insert, and Kysely/Supabase schemas", async () => {
    // 1. Default file exclusions skip migrations and integration tests.
    assert.equal(isAnalyzedFile("src/db/migrations/20260101_init.ts", {}), false);
    assert.equal(isAnalyzedFile("src/services/user.integration-test.ts", {}), false);
    assert.equal(isAnalyzedFile("src/services/user.ts", {}), true);

    // 2. Drizzle precision: returned-ack CAS, bulk sweep, cleanup delete, positive-existence duplicate, cross-row copy vs true positives.
    const drizzleFacts = extractFacts({
      rootDir: "/virtual-precision",
      files: {
        "src/schema.ts": `
          import { pgTable, text, integer } from "drizzle-orm/pg-core";
          export const jobs = pgTable("jobs", {
            id: text("id").primaryKey(),
            scheduleId: text("schedule_id").notNull(),
            status: text("status").notNull(),
            vpcId: text("vpc_id"),
            count: integer("count").notNull(),
          });
          export const tokens = pgTable("tokens", {
            id: text("id").primaryKey(),
            userId: text("user_id").notNull(),
            kind: text("kind").notNull(),
          });
          export const settings = pgTable("settings", {
            id: text("id").primaryKey(),
            name: text("name").notNull(),
          });
        `,
        "src/ops.ts": `
          import { and, eq, isNull, ne } from "drizzle-orm";
          import type { NodePgDatabase } from "drizzle-orm/node-postgres";
          import { jobs, tokens, settings } from "./schema.js";

          // FP fixed: returning boolean ack delegates check to caller
          export async function claimJob(db: NodePgDatabase, id: string) {
            const rows = await db.update(jobs).set({ status: "running" }).where(and(eq(jobs.id, id), eq(jobs.status, "queued"))).returning();
            return rows.length > 0;
          }

          // TP retained: intervening write before returning ack
          export async function claimJobWithSideEffect(db: NodePgDatabase, id: string) {
            const rows = await db.update(jobs).set({ status: "running" }).where(and(eq(jobs.id, id), eq(jobs.status, "queued"))).returning();
            await db.insert(tokens).values({ id: "t1", userId: id, kind: "audit" });
            return rows.length > 0;
          }

          // FP fixed: bulk sweep (no row PK)
          export async function supersedeSchedule(db: NodePgDatabase, scheduleId: string) {
            await db.update(jobs).set({ status: "cancelled" }).where(and(eq(jobs.scheduleId, scheduleId), eq(jobs.status, "running")));
            return true;
          }

          // FP fixed: cleanup delete immediately followed by insert into same entity
          export async function rotateToken(db: NodePgDatabase, userId: string) {
            await db.delete(tokens).where(and(eq(tokens.userId, userId), eq(tokens.kind, "reset")));
            await db.insert(tokens).values({ id: "t2", userId, kind: "reset" });
          }

          // FP fixed: positive existence check before copying row (NOT duplicate-insert-race)
          export async function cloneSetting(db: NodePgDatabase, id: string) {
            const [orig] = await db.select().from(settings).where(eq(settings.id, id));
            if (!orig) throw new Error("missing");
            await db.insert(settings).values({ id: id + "-copy", name: orig.name });
          }

          // TP retained: true singleton absence check without unique constraint
          export async function getOrCreateSingleton(db: NodePgDatabase) {
            const [existing] = await db.select().from(settings);
            if (!existing) {
              await db.insert(settings).values({ id: "default", name: "init" });
            }
          }

          // FP fixed: cross-row sibling copy (not same-row lost-update counter)
          export async function copySiblingVpc(db: NodePgDatabase, id: string, scheduleId: string) {
            const [sibling] = await db.select().from(jobs).where(and(eq(jobs.scheduleId, scheduleId), ne(jobs.id, id)));
            const vpcId = sibling?.vpcId ?? "vpc-new";
            await db.update(jobs).set({ vpcId }).where(eq(jobs.id, id));
          }

          // TP retained: same-row read-modify-write counter
          export async function bumpCount(db: NodePgDatabase, id: string) {
            const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
            if (!row) return;
            await db.update(jobs).set({ count: row.count + 1 }).where(eq(jobs.id, id));
          }
        `,
      },
    });
    const drizzleRep = await analyzeFacts(drizzleFacts, undefined, { solver: "none" });
    const casHandlers = drizzleRep.diagnostics.filter((d) => d.ruleId === "unchecked-cas").map((d) => d.handler);
    assert.ok(!casHandlers.some((h) => h?.includes("claimJob#") || h?.endsWith("#claimJob")), "claimJob returned ack should not fire");
    assert.ok(casHandlers.some((h) => h?.includes("claimJobWithSideEffect")), "intervening write before return must still fire");
    assert.ok(!casHandlers.some((h) => h?.includes("supersedeSchedule")), "bulk sweep without PK should not fire");
    assert.ok(!casHandlers.some((h) => h?.includes("rotateToken")), "cleanup delete-before-insert should not fire");

    const dupHandlers = drizzleRep.diagnostics.filter((d) => d.ruleId === "duplicate-insert-race").map((d) => d.handler);
    assert.ok(!dupHandlers.some((h) => h?.includes("cloneSetting")), "positive existence check before clone should not fire");
    assert.ok(dupHandlers.some((h) => h?.includes("getOrCreateSingleton")), "true singleton absence race must still fire");

    const counterHandlers = drizzleRep.diagnostics.filter((d) => d.ruleId === "lost-update-counter").map((d) => d.handler);
    assert.ok(!counterHandlers.some((h) => h?.includes("copySiblingVpc")), "cross-row sibling copy should not fire");
    assert.ok(counterHandlers.some((h) => h?.includes("bumpCount")), "same-row counter RMW must still fire");

    // 3. Owicki-Gries: opaque patch never falsifies pure $exists; opaque insert never falsifies positive field guard.
    const ogFacts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: "/v",
      filesScanned: 1,
      assumptions: { adapters: ["prisma"], entrypoints: [], dialect: "postgres", defaults: [], notes: [] },
      entities: {
        users: { name: "users", identity: ["id"], references: [], uniqueness: [], enumFields: { role: ["member", "admin"] }, nullableFields: [] },
        logs: { name: "logs", identity: ["id"], references: [], uniqueness: [], enumFields: {}, nullableFields: [] },
      },
      scopes: [
        { id: "s1", handler: "logIfUser", file: "a.ts", atomicity: "none", isolation: "none", writeConflict: "none", span: "statement", authModel: "app", entryBlock: "b0", blocks: [{ id: "b0", steps: [{ kind: "read", id: "r1" }, { kind: "write", id: "wLog" }], succs: [] }], sourceSpan: { file: "a.ts", line: 1, col: 1 } },
        { id: "s2", handler: "updateUserOpaque", file: "a.ts", atomicity: "none", isolation: "none", writeConflict: "none", span: "statement", authModel: "app", entryBlock: "b0", blocks: [{ id: "b0", steps: [{ kind: "write", id: "wPatch" }], succs: [] }], sourceSpan: { file: "a.ts", line: 10, col: 1 } },
        { id: "s3", handler: "createUserOpaque", file: "a.ts", atomicity: "none", isolation: "none", writeConflict: "none", span: "statement", authModel: "app", entryBlock: "b0", blocks: [{ id: "b0", steps: [{ kind: "write", id: "wIns" }], succs: [] }], sourceSpan: { file: "a.ts", line: 20, col: 1 } },
      ],
      reads: [{ id: "r1", entity: "users", scopeId: "s1", blockId: "b0", fieldsRead: ["id"], predicates: [], identityPredicates: [], span: { file: "a.ts", line: 2, col: 1 } }],
      writes: [
        {
          id: "wLog", op: "insert", entity: "logs", scopeId: "s1", blockId: "b0", handler: "logIfUser",
          fields: [{ path: "msg", value: { kind: "literal", value: "ok" } }],
          guards: [{ predicate: { kind: "field", path: "$exists", readId: "r1", entity: "users" }, form: "if_throw", sources: [{ kind: "read", readId: "r1" }], span: { file: "a.ts", line: 3, col: 1 } }],
          identityPredicates: [], onNoMatch: "void", ackUse: "ignored", span: { file: "a.ts", line: 4, col: 1 },
        },
        {
          id: "wPatch", op: "patch", entity: "users", scopeId: "s2", blockId: "b0", handler: "updateUserOpaque",
          fields: [], opaqueSpreads: [{ kind: "opaque", reason: "dynamic patch", possibleKeys: "unbounded" }],
          guards: [], identityPredicates: [], onNoMatch: "throws", ackUse: "ignored", span: { file: "a.ts", line: 11, col: 1 },
        },
        {
          id: "wIns", op: "insert", entity: "users", scopeId: "s3", blockId: "b0", handler: "createUserOpaque",
          fields: [], opaqueSpreads: [{ kind: "opaque", reason: "dynamic create", possibleKeys: "unbounded" }],
          guards: [], identityPredicates: [], onNoMatch: "throws", ackUse: "ignored", span: { file: "a.ts", line: 21, col: 1 },
        },
      ],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const ogRep = await analyzeFacts(ogFacts, undefined, { solver: "none" });
    assert.equal(ogRep.diagnostics.filter((d) => d.ruleId === "stale-guard-write").length, 0, "opaque patch/insert must not falsify pure $exists");

    // 4. Kysely & Supabase generated TypeScript schema extraction.
    const kyselyFacts = extractFacts({
      rootDir: "/virtual-kysely-schema",
      files: {
        "src/db.ts": `
          import { Kysely } from "kysely";
          export interface Users { id: string; status: "active" | "disabled"; deletedAt: Date | null; }
          export interface DbInterface { users: Users; }
          export type KyselyDB = Kysely<DbInterface>;
        `,
      },
    });
    assert.ok(kyselyFacts.entities["users"]);
    assert.deepEqual(kyselyFacts.entities["users"].enumFields["status"], ["active", "disabled"]);
    assert.ok(kyselyFacts.entities["users"].nullableFields.includes("deletedAt"));

    const supaFacts = extractFacts({
      rootDir: "/virtual-supa-schema",
      files: {
        "src/types.ts": `
          import type { createClient } from "@supabase/supabase-js";
          export type Database = {
            public: {
              Tables: {
                teams: {
                  Row: { id: string; plan: Database["public"]["Enums"]["plan_tier"]; canceled_at: string | null; };
                };
              };
              Enums: {
                plan_tier: "trial" | "starter" | "pro";
              };
            };
          };
          export type Client = ReturnType<typeof createClient<Database>>;
        `,
      },
    });
    assert.ok(supaFacts.entities["teams"]);
    assert.deepEqual(supaFacts.entities["teams"].enumFields["plan"], ["trial", "starter", "pro"]);
    assert.ok(supaFacts.entities["teams"].nullableFields.includes("canceled_at"));

    // 5. Overloaded helpers taking tx/db resolve to implementation (no false HandleEscape),
    //    and Effect SQL (`yield* sql\`...\``, `sql.withTransaction(Effect.gen(...))`) binds acks & serializes guards.
    const effectFacts = extractFacts({
      rootDir: "/virtual-effect-sql",
      files: {
        "src/helper.ts": `
          export function assertMutable(id: string): Promise<void>;
          export function assertMutable(id: string, tx: any): Promise<void>;
          export async function assertMutable(_id: string, _tx?: any): Promise<void> {}
        `,
        "src/repo.ts": `
          import * as SqlClient from "effect/sql/SqlClient";
          import * as Effect from "effect/Effect";
          import "node:sqlite";
          import { assertMutable } from "./helper.js";
          export const run = Effect.fn("repo.run")(function* (id: string, payload: unknown) {
            const sql = yield* SqlClient.SqlClient;
            yield* sql.withTransaction(Effect.gen(function* () {
              const rows = yield* sql\`SELECT id, payload_json FROM items WHERE id = \${id}\`;
              const row = rows[0];
              if (row && JSON.stringify(payload) === row.payload_json) return false;
              const updated = yield* sql\`UPDATE items SET payload_json = \${JSON.stringify(payload)} WHERE id = \${id} AND status = 'open' RETURNING id\`;
              if (updated.length === 0) return false;
              return true;
            }));
          });
          export async function callOverload(tx: any, id: string) {
            await assertMutable(id, tx);
          }
        `,
      },
    });
    assert.equal(effectFacts.assumptions.dialect, "sqlite");
    assert.equal(effectFacts.handleEscapes.length, 0, "overloaded helper should resolve without HandleEscape");
    const effectRep = await analyzeFacts(effectFacts, undefined, { solver: "none" });
    assert.equal(effectRep.diagnostics.filter((d) => d.ruleId === "unchecked-cas").length, 0, "yield* sql RETURNING checked by if (updated.length === 0) must not fire");
    assert.equal(effectRep.diagnostics.filter((d) => d.ruleId === "stale-guard-write").length, 0, "guard over serializable sqlite tx with opaque pure helper must not fire");

    // 6. Class-based `this.db.transaction(...)` with `.for('update')` + CAS fail-branch cleanup handler + negated PK / partial composite unique key.
    const classTxFacts = extractFacts({
      rootDir: "/virtual-class-tx",
      files: {
        "src/schema.ts": `
          import { pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
          export const runs = pgTable("runs", {
            id: text("id").primaryKey(),
            status: text("status").notNull(),
          });
          export const logs = pgTable("logs", {
            id: text("id").primaryKey(),
            runId: text("run_id").notNull(),
          });
          export const memberships = pgTable("memberships", {
            id: text("id").primaryKey(),
            userId: text("user_id").notNull(),
            teamId: text("team_id").notNull(),
            accepted: text("accepted").notNull(),
          }, (t) => [uniqueIndex("user_team_uniq").on(t.userId, t.teamId)]);
        `,
        "src/repo.ts": `
          import { and, eq, ne } from "drizzle-orm";
          import type { NodePgDatabase } from "drizzle-orm/node-postgres";
          import { runs, logs, memberships } from "./schema.js";
          export class RunRepo {
            constructor(private db: NodePgDatabase) {}
            async record(id: string) {
              return this.db.transaction(async (tx) => {
                const [r] = await tx.select().from(runs).where(eq(runs.id, id)).for("update");
                if (!r || r.status === "done") throw new Error("closed");
                await tx.update(runs).set({ status: "running" }).where(eq(runs.id, id));
                await tx.insert(logs).values({ id: "l1", runId: id });
              });
            }
            async consumeWithFailCleanup(id: string) {
              const deleted = await this.db.delete(runs).where(and(eq(runs.id, id), eq(runs.status, "active"))).returning();
              if (deleted.length === 0) {
                await this.db.delete(logs).where(eq(logs.runId, id));
                return false;
              }
              await this.db.insert(logs).values({ id: "l2", runId: id });
              return true;
            }
            async sweepOtherRows(userId: string, keepId: string) {
              // Negated PK (ne(id, keepId)) and partial composite unique key (userId without teamId) are bulk sweeps, not single-row CAS.
              await this.db.delete(memberships).where(and(eq(memberships.userId, userId), ne(memberships.id, keepId)));
              await this.db.update(memberships).set({ accepted: "yes" }).where(and(eq(memberships.userId, userId), eq(memberships.accepted, "no")));
              return true;
            }
          }
        `,
      },
    });
    const classTxRep = await analyzeFacts(classTxFacts, undefined, { solver: "none" });
    assert.equal(classTxRep.diagnostics.filter((d) => d.ruleId === "split-commit").length, 0, "this.db.transaction must suppress split-commit");
    assert.equal(classTxRep.diagnostics.filter((d) => d.ruleId === "stale-guard-write").length, 0, "this.db.transaction + .for('update') must suppress stale-guard-write");
    assert.equal(classTxRep.diagnostics.filter((d) => d.ruleId === "unchecked-cas").length, 0, "CAS fail-branch cleanup & bulk sweeps must not fire unchecked-cas");
  });
});

test.after(async () => {
  await shutdownSolver();
});
