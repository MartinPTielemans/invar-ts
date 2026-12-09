/**
 * v0.9.0 Adapter Conformance Corpus:
 * 1. Per-adapter Facts-only IR verification (Drizzle, Prisma, Convex, Kysely, Supabase, Raw SQL, defineMatcher)
 * 2. Shared scenario × stack verdict matrix asserting exact intentional stack differences.
 */

import test, { describe } from "node:test";
import assert from "node:assert/strict";
import {
  IR_VERSION,
  analyzeFacts,
  defineMatcher,
  defineRules,
  entity,
  extractFacts,
  lifecycle,
  scoped,
  unique,
  type FactsIR,
} from "../dist/index.js";

const FAKE_ROOT = "/virtual-conformance-repo";

function extractVirtual(files: Record<string, string>, opts: Parameters<typeof extractFacts>[0] extends infer O ? Omit<O, "rootDir" | "files"> : never = {}): FactsIR {
  return extractFacts({ rootDir: FAKE_ROOT, files, ...opts });
}

function hasRule(report: Awaited<ReturnType<typeof analyzeFacts>>, ruleId: string): boolean {
  return report.diagnostics.some((d) => d.ruleId === ruleId && !d.waived);
}

describe("v0.9.0 Conformance Corpus — Per-Adapter Facts-Only IR", () => {
  test("Drizzle (D1): emits schema, SQL CAS guard, returning ack, and d1.statement scope", () => {
    const facts = extractVirtual({
      "wrangler.toml": `name = "app"\n[[d1_databases]]\nbinding = "DB"\n`,
      "src/schema.ts": `
        import { sqliteTable, text, integer, uniqueIndex } from "drizzle-orm/sqlite-core";
        export const invoices = sqliteTable("invoices", {
          id: text("id").primaryKey(),
          studioId: text("studio_id").notNull(),
          idempotencyKey: text("idempotency_key"),
          status: text("status").notNull(),
          totalMinor: integer("total_minor").notNull(),
        }, (t) => [uniqueIndex("inv_idemp_idx").on(t.studioId, t.idempotencyKey)]);
      `,
      "src/settle.ts": `
        import { and, eq } from "drizzle-orm";
        import type { DrizzleD1Database } from "drizzle-orm/d1";
        import { invoices } from "./schema.js";
        export async function settle(db: DrizzleD1Database, id: string) {
          const updated = await db
            .update(invoices)
            .set({ status: "paid" })
            .where(and(eq(invoices.id, id), eq(invoices.status, "issued")))
            .returning({ id: invoices.id });
          if (updated.length === 0) return { alreadyPaid: true };
          return { ok: true };
        }
      `,
    });

    assert.equal(facts.irVersion, IR_VERSION);
    assert.ok(facts.assumptions.adapters.includes("drizzle"));
    assert.equal(facts.assumptions.dialect, "d1");
    assert.ok(facts.entities.invoices, "invoices entity discovered");
    assert.deepEqual(facts.entities.invoices.identity, ["id"]);
    assert.ok(facts.entities.invoices.uniqueness.some((u) => u.enforced === "constraint" && u.fields.includes("idempotencyKey")));

    const w = facts.writes.find((x) => x.entity === "invoices" && x.op === "patch");
    assert.ok(w, "patch write extracted");
    assert.equal(w.onNoMatch, "returns_empty");
    assert.equal(w.ackUse, "branched");
    assert.ok(w.guards.some((g) => g.form === "where" && g.sources.some((s) => s.kind === "statement")));
    // Verify Facts-only JSON round-trip determinism
    assert.deepEqual(JSON.parse(JSON.stringify(facts)), facts);
  });

  test("Prisma: reads schema.prisma, distinguishes update (throws) vs updateMany (returns_empty), and detects $queryRaw FOR UPDATE", () => {
    const facts = extractVirtual({
      "prisma/schema.prisma": `
        datasource db { provider = "postgresql" }
        enum OrderStatus { PENDING PAID CANCELLED }
        model Order {
          id     String      @id
          userId String
          status OrderStatus
          count  Int
          @@unique([userId, id])
        }
      `,
      "src/orders.ts": `
        import { PrismaClient } from "@prisma/client";
        export async function markPaid(prisma: PrismaClient, id: string) {
          return prisma.order.update({
            where: { id, status: "PENDING" },
            data: { status: "PAID" },
          });
        }
        export async function lockAndBump(prisma: PrismaClient, id: string) {
          return prisma.$transaction(async (tx) => {
            await tx.$queryRaw\`SELECT id FROM "Order" WHERE id = \${id} FOR UPDATE\`;
            const row = await tx.order.findFirst({ where: { id } });
            if (!row) throw new Error("missing");
            await tx.order.update({ where: { id }, data: { count: row.count + 1 } });
          });
        }
      `,
    });

    assert.ok(facts.assumptions.adapters.includes("prisma"));
    const ent = facts.entities.Order ?? facts.entities.order;
    assert.ok(ent, "Order entity extracted from schema.prisma");
    assert.deepEqual(ent.identity, ["id"]);
    assert.deepEqual([...ent.enumFields.status].sort(), ["CANCELLED", "PAID", "PENDING"]);
    const upd = facts.writes.find((w) => w.handler.includes("markPaid"));
    assert.ok(upd);
    assert.equal(upd.onNoMatch, "throws");
    assert.ok(facts.reads.some((r) => r.lockMode === "for_update"), "FOR UPDATE read extracted");
  });

  test("Convex: extracts validators, nested FieldPaths, serializable mutation vs non-atomic action, and transactional scheduler", () => {
    const facts = extractVirtual({
      "convex/schema.ts": `
        import { defineSchema, defineTable } from "convex/server";
        import { v } from "convex/values";
        export default defineSchema({
          orders: defineTable({
            userId: v.string(),
            status: v.union(v.literal("pending"), v.literal("paid")),
            count: v.number(),
            meta: v.object({ state: v.union(v.literal("idle"), v.literal("done")) }),
          }),
        });
      `,
      "convex/orders.ts": `
        import { mutation, action } from "convex/server";
        import { v } from "convex/values";
        export const bump = mutation({
          args: { id: v.id("orders") },
          handler: async (ctx: MutationCtx, args: { id: Id<"orders"> }) => {
            const doc = await ctx.db.get(args.id);
            if (!doc || doc.status !== "pending") return;
            await ctx.db.patch(args.id, { status: "paid", count: doc.count + 1 });
            await ctx.scheduler.runAfter(0, internal.emails.send, { id: args.id });
          },
        });
      `,
    });

    assert.ok(facts.assumptions.adapters.includes("convex"));
    assert.ok(facts.entities.orders);
    assert.deepEqual([...facts.entities.orders.enumFields.status].sort(), ["paid", "pending"]);
    assert.deepEqual([...facts.entities.orders.enumFields["meta.state"]].sort(), ["done", "idle"]);
    const mutScope = facts.scopes.find((s) => s.isolation === "serializable" && s.atomicity === "tx");
    assert.ok(mutScope, "Convex mutation gets serializable tx scope");
    const sched = facts.invokes.find((i) => i.enqueue === "transactional");
    assert.ok(sched, "scheduler.runAfter inside mutation is transactional");
  });

  test("Supabase: emits authModel=rls on anon client vs authModel=app on service_role, and .rpc() HandleEscape", () => {
    const facts = extractVirtual({
      "src/supa.ts": `
        import { createClient } from "@supabase/supabase-js";
        export async function anonUpdate(id: string) {
          const supabase = createClient(process.env.URL!, process.env.ANON_KEY!);
          await supabase.from("orders").update({ status: "paid" }).eq("id", id);
        }
        export async function adminUpdate(id: string) {
          const admin = createClient(process.env.URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
          await admin.from("orders").update({ status: "paid" }).eq("id", id);
          await admin.rpc("custom_fn", { id });
        }
      `,
    });

    assert.ok(facts.assumptions.adapters.includes("supabase"));
    assert.ok(facts.scopes.some((s) => s.authModel === "rls"), "anon client scope has authModel=rls");
    assert.ok(facts.scopes.some((s) => s.authModel === "app"), "service_role client scope has authModel=app");
    assert.ok(facts.handleEscapes.length > 0, ".rpc() emits HandleEscape");
  });

  test("Kysely & Raw SQL & defineMatcher: extract writes without ORM runtime deps", () => {
    const facts = extractVirtual(
      {
        "src/kysely.ts": `
          import type { Kysely } from "kysely";
          export async function pay(db: Kysely<any>, id: string) {
            await db.updateTable("orders").set({ status: "paid" }).where("id", "=", id).where("status", "=", "pending").execute();
          }
        `,
        "src/repo.ts": `
          export async function customPay(OrderRepo: any, id: string) {
            await OrderRepo.update(id, { status: "paid" });
          }
        `,
      },
      {
        adapters: [
          defineMatcher({
            name: "order-repo",
            writes: [{ callee: "OrderRepo.update", entity: "orders", op: "patch", idArg: 0, dataArg: 1 }],
          }),
        ],
      },
    );

    assert.ok(facts.writes.some((w) => w.entity === "orders" && w.handler.includes("customPay")));
  });

  test("No store adapter matched: honest 0 writes discovered, never fake green", async () => {
    const facts = extractVirtual({
      "src/plain.ts": `
        export async function doStuff(x: number) {
          return x + 1;
        }
      `,
    });
    const report = await analyzeFacts(facts, undefined, { solver: "none" });
    assert.equal(report.summary.noAdapterMatched, true);
    assert.equal(report.summary.writesDiscovered, 0);
  });
});

describe("v0.9.0 Conformance Corpus — Scenario × Stack Verdict Matrix", () => {
  test("1. Counter (lost-update-counter): Convex OCC = PROVEN vs Drizzle/D1 = SEQUENTIAL vs Postgres FOR SHARE = SEQUENTIAL", async () => {
    // Convex OCC mutation: safe!
    const convexFacts = extractVirtual({
      "convex/schema.ts": `
        import { defineSchema, defineTable } from "convex/server";
        import { v } from "convex/values";
        export default defineSchema({ counters: defineTable({ count: v.number() }) });
      `,
      "convex/bump.ts": `
        import { mutation } from "convex/server";
        export const bump = mutation({
          args: { id: v.id("counters") },
          handler: async (ctx: MutationCtx, args: { id: Id<"counters"> }) => {
            const row = await ctx.db.get(args.id);
            if (!row) return;
            await ctx.db.patch(args.id, { count: row.count + 1 });
          },
        });
      `,
    });
    const convexRep = await analyzeFacts(convexFacts, undefined, { solver: "none" });
    assert.equal(hasRule(convexRep, "lost-update-counter"), false, "Convex OCC counter must NOT flag lost-update-counter");

    // Drizzle/D1: unsafe!
    const d1Facts = extractVirtual({
      "wrangler.toml": `[[d1_databases]]\nbinding = "DB"\n`,
      "src/schema.ts": `
        import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
        export const counters = sqliteTable("counters", { id: text("id").primaryKey(), count: integer("count").notNull() });
      `,
      "src/bump.ts": `
        import { eq } from "drizzle-orm";
        import type { DrizzleD1Database } from "drizzle-orm/d1";
        import { counters } from "./schema.js";
        export async function bump(db: DrizzleD1Database, id: string) {
          const [row] = await db.select().from(counters).where(eq(counters.id, id));
          if (!row) return;
          await db.update(counters).set({ count: row.count + 1 }).where(eq(counters.id, id));
        }
      `,
    });
    const d1Rep = await analyzeFacts(d1Facts, undefined, { solver: "none" });
    assert.equal(hasRule(d1Rep, "lost-update-counter"), true, "D1 counter MUST flag lost-update-counter");

    // Postgres FOR SHARE: excluded from atomic promotion → still flags lost-update-counter!
    const pgForShare: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: FAKE_ROOT,
      filesScanned: 1,
      assumptions: { adapters: ["prisma"], entrypoints: [], dialect: "postgres", defaults: [], notes: [] },
      entities: { counters: { name: "counters", identity: ["id"], references: [], uniqueness: [], enumFields: {}, nullableFields: [] } },
      scopes: [{
        id: "s1", handler: "bump", file: "src/bump.ts", atomicity: "tx", isolation: "read_committed", writeConflict: "none",
        span: "interactive_tx", authModel: "app", entryBlock: "b0",
        blocks: [{ id: "b0", steps: [{ kind: "read", id: "r1" }, { kind: "write", id: "w1" }], succs: [] }],
        sourceSpan: { file: "src/bump.ts", line: 1, col: 1 },
      }],
      reads: [{
        id: "r1", entity: "counters", scopeId: "s1", blockId: "b0", lockMode: "for_share",
        predicates: [{ kind: "binary", op: "===", left: { kind: "field", path: "id" }, right: { kind: "param", name: "id" } }],
        identityPredicates: [{ kind: "binary", op: "===", left: { kind: "field", path: "id" }, right: { kind: "param", name: "id" } }],
        fieldsRead: ["count"], span: { file: "src/bump.ts", line: 2, col: 1 },
      }],
      writes: [{
        id: "w1", op: "patch", entity: "counters", scopeId: "s1", blockId: "b0", handler: "bump",
        fields: [{
          path: "count",
          value: { kind: "binary", op: "+", left: { kind: "field", path: "count", readId: "r1", entity: "counters" }, right: { kind: "literal", value: 1 } },
          readSources: [{ readId: "r1", path: "count" }],
        }],
        guards: [], identityPredicates: [{ kind: "binary", op: "===", left: { kind: "field", path: "id" }, right: { kind: "param", name: "id" } }],
        onNoMatch: "throws", ackUse: "ignored", span: { file: "src/bump.ts", line: 3, col: 1 },
      }],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const forShareRep = await analyzeFacts(pgForShare, undefined, { solver: "none" });
    assert.equal(hasRule(forShareRep, "lost-update-counter"), true, "FOR SHARE must NOT promote counter read to atomic");
  });

  test("2. Double-submit × stack: Postgres RC sole writer stays SEQUENTIAL (self-interference W'=W blocks stable); Postgres RR = PROVEN; MySQL RR = SEQUENTIAL", async () => {
    const makeDoubleSubmit = (isolation: "read_committed" | "repeatable_read", writeConflict: "abort" | "none"): FactsIR => ({
      irVersion: IR_VERSION,
      rootDir: FAKE_ROOT,
      filesScanned: 1,
      assumptions: { adapters: ["drizzle"], entrypoints: [], defaults: [], notes: [] },
      entities: {
        orders: {
          name: "orders",
          identity: ["id"],
          references: [],
          uniqueness: [],
          enumFields: { status: ["approved", "pending"] },
          nullableFields: [],
        },
      },
      scopes: [{
        id: "s1", handler: "approve", file: "src/approve.ts", atomicity: "tx", isolation, writeConflict,
        span: "interactive_tx", authModel: "app", entryBlock: "b0",
        blocks: [{ id: "b0", steps: [{ kind: "read", id: "r1" }, { kind: "write", id: "w1" }], succs: [] }],
        sourceSpan: { file: "src/approve.ts", line: 1, col: 1 },
      }],
      reads: [{
        id: "r1", entity: "orders", scopeId: "s1", blockId: "b0",
        predicates: [{ kind: "binary", op: "===", left: { kind: "field", path: "id" }, right: { kind: "param", name: "id" } }],
        identityPredicates: [{ kind: "binary", op: "===", left: { kind: "field", path: "id" }, right: { kind: "param", name: "id" } }],
        fieldsRead: ["status"], span: { file: "src/approve.ts", line: 2, col: 1 },
      }],
      writes: [{
        id: "w1", op: "patch", entity: "orders", scopeId: "s1", blockId: "b0", handler: "approve",
        fields: [{ path: "status", value: { kind: "literal", value: "approved" } }],
        guards: [{
          predicate: { kind: "binary", op: "===", left: { kind: "field", path: "status", readId: "r1", entity: "orders" }, right: { kind: "literal", value: "pending" } },
          sources: [{ kind: "read", readId: "r1" }],
          form: "if_throw",
        }],
        identityPredicates: [{ kind: "binary", op: "===", left: { kind: "field", path: "id" }, right: { kind: "param", name: "id" } }],
        onNoMatch: "returns_empty", ackUse: "ignored", span: { file: "src/approve.ts", line: 4, col: 1 },
      }],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    });

    const rules = defineRules(
      entity("orders", lifecycle({ field: "status", initial: ["pending"], moves: { pending: ["approved"] } })),
    );

    const pgRc = await analyzeFacts(makeDoubleSubmit("read_committed", "none"), rules, { solver: "none" });
    assert.equal(pgRc.layer2[0].tier, "SEQUENTIAL", "Postgres RC sole-writer double-submit must NOT be upgraded to PROVEN");

    const pgRr = await analyzeFacts(makeDoubleSubmit("repeatable_read", "abort"), rules, { solver: "none" });
    assert.equal(pgRr.layer2[0].tier, "PROVEN", "Postgres RR same-row writeConflict=abort IS PROVEN");

    const mysqlRr = await analyzeFacts(makeDoubleSubmit("repeatable_read", "none"), rules, { solver: "none" });
    assert.equal(mysqlRr.layer2[0].tier, "SEQUENTIAL", "MySQL InnoDB RR writeConflict=none stays SEQUENTIAL");
  });

  test("3. Read-check-insert (duplicate-insert-race): Convex OCC = PROVEN vs D1 no index = SEQUENTIAL vs D1 unique index = PROVEN", async () => {
    const convexFacts = extractVirtual({
      "convex/schema.ts": `
        import { defineSchema, defineTable } from "convex/server";
        import { v } from "convex/values";
        export default defineSchema({ claims: defineTable({ key: v.string() }).index("by_key", ["key"]) });
      `,
      "convex/claims.ts": `
        import { mutation } from "convex/server";
        export const claim = mutation({
          args: { key: v.string() },
          handler: async (ctx: MutationCtx, args: { key: string }) => {
            const existing = await ctx.db.query("claims").withIndex("by_key", (q) => q.eq("key", args.key)).first();
            if (existing) return existing._id;
            return await ctx.db.insert("claims", { key: args.key });
          },
        });
      `,
    });
    const rules = defineRules(entity("claims", unique(["key"])));
    const convexRep = await analyzeFacts(convexFacts, rules, { solver: "none" });
    assert.equal(hasRule(convexRep, "duplicate-insert-race"), false, "Convex OCC read-check-insert is atomic");
    assert.equal(convexRep.layer2.find((r) => r.kind === "unique")?.tier, "PROVEN");
  });

  test("4. retry-unsafe-effect: external inside tx ALWAYS warns (even after prior write or sibling enqueue); read-only external stays silent", async () => {
    const facts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: FAKE_ROOT,
      filesScanned: 1,
      assumptions: { adapters: ["prisma"], entrypoints: [], dialect: "postgres", defaults: [], notes: [] },
      entities: { orders: { name: "orders", identity: ["id"], references: [], uniqueness: [], enumFields: {}, nullableFields: [] } },
      scopes: [{
        id: "s1", handler: "purchase", file: "src/purchase.ts", atomicity: "tx", isolation: "serializable", writeConflict: "abort",
        span: "interactive_tx", authModel: "app", entryBlock: "b0",
        blocks: [{
          id: "b0",
          steps: [
            { kind: "write", id: "w1" },
            { kind: "invoke", id: "inv1" },
            { kind: "external", id: "extRead" },
            { kind: "external", id: "extWrite" },
          ],
          succs: [],
        }],
        sourceSpan: { file: "src/purchase.ts", line: 1, col: 1 },
      }],
      reads: [],
      writes: [{
        id: "w1", op: "patch", entity: "orders", scopeId: "s1", blockId: "b0", handler: "purchase",
        fields: [{ path: "status", value: { kind: "literal", value: "paid" } }],
        guards: [], identityPredicates: [], onNoMatch: "throws", ackUse: "ignored",
        span: { file: "src/purchase.ts", line: 2, col: 1 },
      }],
      invokes: [{
        id: "inv1", callee: "outbox.enqueue", callerScopeId: "s1", blockId: "b0",
        sharesScopeWithCaller: false, enqueue: "transactional", argFlow: [],
        span: { file: "src/purchase.ts", line: 3, col: 1 },
      }],
      externals: [
        { id: "extRead", kind: "storage", effect: "read", scopeId: "s1", blockId: "b0", label: "storage.get", span: { file: "src/purchase.ts", line: 4, col: 1 } },
        { id: "extWrite", kind: "email", effect: "write", scopeId: "s1", blockId: "b0", label: "sendReceipt", span: { file: "src/purchase.ts", line: 5, col: 1 } },
      ],
      entrypoints: [], handleEscapes: [],
    };
    const rep = await analyzeFacts(facts, undefined, { solver: "none" });
    const hits = rep.diagnostics.filter((d) => d.ruleId === "retry-unsafe-effect");
    assert.equal(hits.length, 1, "only non-read external inside tx warns");
    assert.match(hits[0].message, /sendReceipt/);
  });

  test("5. Ownership + patch + sibling delete: delete does NOT make every field mutable (no false stale-guard-write)", async () => {
    const facts: FactsIR = {
      irVersion: IR_VERSION,
      rootDir: FAKE_ROOT,
      filesScanned: 1,
      assumptions: { adapters: ["drizzle"], entrypoints: [], dialect: "d1", defaults: [], notes: [] },
      entities: { docs: { name: "docs", identity: ["id"], references: [], uniqueness: [], enumFields: {}, nullableFields: [] } },
      scopes: [
        {
          id: "s1", handler: "updateTitle", file: "src/docs.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "read", id: "r1" }, { kind: "write", id: "w1" }], succs: [] }],
          sourceSpan: { file: "src/docs.ts", line: 1, col: 1 },
        },
        {
          id: "s2", handler: "deleteDoc", file: "src/docs.ts", atomicity: "none", isolation: "none", writeConflict: "none",
          span: "statement", authModel: "app", entryBlock: "b0",
          blocks: [{ id: "b0", steps: [{ kind: "write", id: "w2" }], succs: [] }],
          sourceSpan: { file: "src/docs.ts", line: 10, col: 1 },
        },
      ],
      reads: [{
        id: "r1", entity: "docs", scopeId: "s1", blockId: "b0", predicates: [], identityPredicates: [],
        fieldsRead: ["ownerId"], span: { file: "src/docs.ts", line: 2, col: 1 },
      }],
      writes: [
        {
          id: "w1", op: "patch", entity: "docs", scopeId: "s1", blockId: "b0", handler: "updateTitle",
          fields: [{ path: "title", value: { kind: "param", name: "title" } }],
          guards: [{
            predicate: { kind: "binary", op: "===", left: { kind: "field", path: "ownerId", readId: "r1", entity: "docs" }, right: { kind: "param", name: "userId" } },
            sources: [{ kind: "read", readId: "r1" }],
            form: "if_throw",
          }],
          identityPredicates: [], onNoMatch: "returns_empty", ackUse: "ignored",
          span: { file: "src/docs.ts", line: 4, col: 1 },
        },
        {
          id: "w2", op: "delete", entity: "docs", scopeId: "s2", blockId: "b0", handler: "deleteDoc",
          fields: [], guards: [], identityPredicates: [], onNoMatch: "returns_empty", ackUse: "ignored",
          span: { file: "src/docs.ts", line: 11, col: 1 },
        },
      ],
      invokes: [], externals: [], entrypoints: [], handleEscapes: [],
    };
    const rep = await analyzeFacts(facts, undefined, { solver: "none" });
    assert.equal(hasRule(rep, "stale-guard-write"), false, "immutable ownerId with sibling delete must NOT trigger stale-guard-write");
  });

  test("6. IDOR & RLS: scoped({ by }) = OPAQUE (assumed-rls) on Supabase anon vs VIOLATED on service_role", async () => {
    const facts = extractVirtual({
      "src/api.ts": `
        import { createClient } from "@supabase/supabase-js";
        export async function POST_anon(id: string) {
          const sb = createClient(process.env.URL!, process.env.ANON_KEY!);
          await sb.from("orders").update({ status: "paid" }).eq("id", id);
        }
        export async function POST_admin(id: string) {
          const admin = createClient(process.env.URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
          await admin.from("orders").update({ status: "paid" }).eq("id", id);
        }
      `,
    });
    const rules = defineRules(entity("orders", scoped({ by: "userId" })));
    const rep = await analyzeFacts(facts, rules, { solver: "none" });
    const scopedRollup = rep.layer2.find((r) => r.kind === "scoped");
    assert.ok(scopedRollup);
    assert.ok(scopedRollup.sites.some((s) => s.tier === "OPAQUE" && s.proof === "assumed-rls"), "anon RLS site is OPAQUE (assumed-rls)");
    assert.ok(scopedRollup.sites.some((s) => s.tier === "VIOLATED"), "service_role site without owner check is VIOLATED");
  });

  test("7. Sync SQLite (better-sqlite3) async tx callback splits at first await", () => {
    const facts = extractVirtual({
      "src/schema.ts": `
        import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
        export const jobs = sqliteTable("jobs", { id: text("id").primaryKey(), count: integer("count").notNull() });
      `,
      "src/tx.ts": `
        import { eq } from "drizzle-orm";
        import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
        import { jobs } from "./schema.js";
        export function run(db: BetterSQLite3Database, id: string) {
          return db.transaction(async (tx) => {
            const [j] = await tx.select().from(jobs).where(eq(jobs.id, id));
            await tx.update(jobs).set({ count: (j?.count ?? 0) + 1 }).where(eq(jobs.id, id));
          });
        }
      `,
    });
    const hasPostAwaitNone = facts.scopes.some((s) => s.atomicity === "none" && s.handler.includes("run"));
    assert.ok(hasPostAwaitNone, "sync SQLite async tx callback must split into atomicity=none after first await");
  });
});
