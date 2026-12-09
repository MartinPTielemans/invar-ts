# invar-ts

**Verify the TypeScript code you already wrote — zero handler boilerplate, real database concurrency semantics.**

`invar-ts` statically analyzes your TypeScript handlers, schemas, and database writes across **Drizzle, Prisma, Convex, Kysely, Knex, Supabase, raw SQL, and custom repositories** — with zero runtime ORM dependencies and zero gates inside your handlers.

```bash
npm i -D invar-ts
npx invar-ts status                    # Zero-config scan across your repo
npx invar-ts infer --write             # Draft invar.rules.ts from your schema + writes
npx invar-ts verify --update-baseline  # Snapshot existing findings without blocking adoption
npx invar-ts verify --baseline         # Fail CI only on new bugs or proof regressions
```

---

## Why `invar-ts` Is Different From a Linter

The **exact same TypeScript code** can be safe on one database and a race condition on another:

```ts
const invoice = await getInvoice(id);
if (invoice.status !== "issued") throw new Error("not issued");
await setInvoicePaid(id);
```

`invar-ts` builds a stack-agnostic IR of your reads, guards, scopes, and writes, derives real atomicity from your database dialect and transaction boundaries, and checks interference-freedom (Owicki-Gries) + Z3 Hoare obligations:

| Stack / Scope | Verdict | Why |
|---|---|---|
| **Convex** `mutation` / `internalMutation` | `PROVEN` | Serializable OCC retries automatically on conflict |
| **PostgreSQL** `SELECT ... FOR UPDATE` or `REPEATABLE READ` | `PROVEN` | Row lock / first-committer-wins prevents concurrent overwrite |
| **SQL CAS** `UPDATE ... SET status = 'paid' WHERE id = ? AND status = 'issued'` *(with checked `.returning()` / row count)* | `PROVEN` | Atomic compare-and-set in the database |
| **PostgreSQL** `READ COMMITTED` / **MySQL InnoDB** `REPEATABLE READ` / **Cloudflare D1** | `SEQUENTIAL` | Stale read — two concurrent requests pass the `if` check and both write |

And `invar-ts` **never fakes a green checkmark**: dynamic object spreads (`{ ...patch }`), `.rpc()`, or escaped DB handles are labeled `OPAQUE` with exact file:line locations.

---

## Two-Layer Verification

### Layer 1 — Zero-Config Universal Safety Checks (`npx invar-ts status`)

Run on any supported repo with zero config files. Migrations (`migrations/`) and test/fixture files are excluded by default.

| Rule | Severity | What It Catches |
|---|---|---|
| `stale-guard-write` | `error` | Read → `if` guard → `await` → unguarded write when a concurrent writer (including a second call to the same handler) can falsify the guard |
| `unchecked-cas` | `error` | Row-level SQL CAS (`WHERE id = ? AND status = ?`) whose `.returning()` / row count is ignored before downstream writes or side effects *(ignores bulk sweeps, cleanup deletes, and helpers that return the boolean ack)* |
| `lost-update-counter` | `error` | Same-row read-modify-write (`count: row.count + 1`) from a non-atomic read instead of an atomic expression (`sql\`count + 1\`` / `{ increment: 1 }`) or OCC |
| `duplicate-insert-race` | `error` | Absence check (`if (!existing) insert(...)`) without a covering unique constraint, `ON CONFLICT DO NOTHING`, or serializable OCC |
| `writer-width` | `warn` | Literal state transition from wildcard or negated guard (`status !== "paid"` → `"paid"`) when sibling writers constrain source states |
| `split-commit` | `warn` | Lifecycle write followed by companion writes across an interruptible `await` with no shared transaction or batch |
| `retry-unsafe-effect` | `warn` | External write (`fetch`, email, Stripe, storage, queue) inside a retryable transaction or without a prior reservation write |
| `ownership-outlier` | `warn` | Public entrypoint missing the auth/ownership guard enforced by peer handlers *(RLS-aware on Supabase)* |

### Layer 2 — Declarative Entity Rules (`invar.rules.ts`)

Start with `npx invar-ts infer --write` to scaffold rules from your schema and observed writes, then edit plain TypeScript — **zero handler imports, zero `hydrate()`/`tryStep()` boilerplate**:

```ts
// invar.rules.ts
import { defineRules, entity, lifecycle, row, frozen, unique, scoped } from "invar-ts";

export default defineRules(
  entity("invoices",
    lifecycle({
      field: "status",
      initial: ["issued"],
      moves: { issued: ["paid", "void"], paid: ["void"] },
      assertAtomic: true,
    }),
    row({
      paidHasTimestamp: (r: { status: string; paidAt: Date | null }) =>
        r.status !== "paid" || r.paidAt !== null,
    }),
    frozen(["invoiceNumber", "subtotalMinor", "vatMinor", "totalMinor"]),
    unique(["studioId", "idempotencyKey"]),
    scoped({ by: "studioId" }),
  ),
);
```

* **`lifecycle`** — checks every write site against allowed source → target transitions (finite-set prover, no Z3 overhead).
* **`row`** — proves row-level invariants via lazy Z3 Hoare preservation (`{I ∧ guards} W {I'}`), tracking `opaqueVars` so an opaque expression never yields a false `VIOLATED` or false `PROVEN`.
* **`frozen`** — ensures immutable fields are never modified after creation (or after terminal states via `after`).
* **`unique`** — checks uniqueness backstops against schema constraints / partial indexes (flagging Postgres nullable unique columns unless `NULLS NOT DISTINCT`).
* **`scoped`** — checks tenant/owner scoping on writes from public entrypoints (`ASSUMED (rls)` on Supabase anon/SSR clients; `VIOLATED` on `service_role`).

---

## Proof Tiers & Waivers

Every write site rolls up by weakest link under a strict total preorder:

```text
VIOLATED  <  OPAQUE = UNCHECKED  <  SEQUENTIAL  <  RUNTIME  <  PROVEN
```

* **`PROVEN`** — mathematically holds across concurrent writers under the detected dialect/isolation assumptions.
* **`RUNTIME`** — enforced at test/runtime via `invar-ts/runtime` hooks.
* **`SEQUENTIAL`** — holds for a single request, but races under concurrent execution (stale read / missing lock / non-atomic scope).
* **`OPAQUE`** — dynamic spread, raw `.rpc()`, or escaped handle prevented static proof (never silently treated as green).
* **`UNCHECKED`** — write site could not be statically matched to a rule or skipped solver (`--no-z3`).
* **`VIOLATED`** — concrete counterexample breaks the invariant or universal safety rule.

Waive intentional exceptions inline with an audited reason:

```ts
// invar-allow split-commit: idempotent background reconciliation retries safely
await db.update(deployments).set({ status: "cancelled" }).where(eq(deployments.id, id));
```

---

## Supported Stacks & Dialects

All adapters have **zero runtime dependencies** on your ORM or database driver:

| Stack | Auto-Detected Schema | Concurrency & Scope Semantics |
|---|---|---|
| **Drizzle** | `pgTable`, `mysqlTable`, `sqliteTable`, `pgEnum`, `.references()`, `uniqueIndex` | Postgres RC/RR/SSI, MySQL InnoDB RR, local SQLite (with sync-driver `async` tx split at first `await`), Cloudflare D1 statements & `db.batch` |
| **Prisma** | `schema.prisma` (including sibling monorepo packages like `packages/prisma/schema.prisma` and `@org/prisma` re-exports) | `update`/`delete` (`throws`) vs `updateMany`/`deleteMany` (`returns_empty`), `$transaction` callback & batch, `$queryRaw FOR UPDATE` |
| **Convex** | `defineSchema` / `defineTable` / `v.union` validators | Serializable OCC `mutation`/`internalMutation` vs non-atomic `action`/`httpAction`, `ctx.scheduler` transactional enqueue, `patch` vs shallow `replace` |
| **Kysely** | `Kysely<DbInterface>` / `kysely-codegen` TypeScript interfaces | `selectFrom`/`updateTable`/`deleteFrom`/`insertInto`, `.forUpdate()`, `.onConflict()`, `.transaction().execute()`, `executeTx` |
| **Knex** | Table queries (`knex(t)`, `trx(t)`, `this.db(t)`) | `.where*`, `.forUpdate()`, `.increment`/`.decrement`, `.onConflict().ignore()/merge()`, `.transaction()` |
| **Supabase** | Generated `type Database = { public: { Tables, Enums } }` | `authModel: "rls"` (anon/SSR clients) vs `"app"` (`service_role`), `.from().select/insert/update/upsert/delete`, `.rpc()` → `OPAQUE` |
| **Raw SQL** | SQL templates (`db.execute(sql\`...\`)`, `pool.query`, D1 `.prepare()`, `$queryRaw`) | `SELECT ... FOR UPDATE`, atomic `SET x = x + 1`, `ON CONFLICT` |
| **Custom repos** | Declarative `defineMatcher(...)` in `invar.config.ts` | Register custom repository methods without writing an AST plugin |

### Custom Config (`invar.config.ts`)

`invar.config.ts` is parsed statically (never executed):

```ts
import type { InvarConfig } from "invar-ts";

export default {
  exclude: ["src/legacy/**"],
  matchers: [
    {
      name: "ledger",
      writes: [{ callee: "ledger.post", entity: "ledgerEntries", op: "insert", dataArg: 0 }],
      scopes: [{ callee: "withTx", atomicity: "tx", isolation: "serializable" }],
      locks: [{ callee: "lockRow", entityArg: 0, keyArg: 1, lockMode: "for_update" }],
    },
  ],
} satisfies InvarConfig;
```

---

## Lightweight Runtime Hooks (`invar-ts/runtime`)

`invar-ts/runtime` has **zero `typescript` or ORM imports** (safe in Cloudflare Workers, Edge runtimes, and Vitest/Node test suites):

```ts
import {
  wrapStoreWithInvariantChecks,
  wrapDrizzleWithInvariantChecks,
  createPrismaInvariantExtension,
  wrapConvexDbWithInvariantChecks,
} from "invar-ts/runtime";
```

Use in integration tests to turn `OPAQUE` / dynamic-spread write sites into `RUNTIME`-checked guarantees without putting invariant logic inside your production handlers.

---

## CI Ratchet, SARIF & MCP Server

Adopt on an existing codebase in two commands — never block PRs on legacy findings:

```bash
npx invar-ts verify --update-baseline   # Writes invar.baseline.json
npx invar-ts verify --baseline          # Fails only on NEW findings or tier regressions
npx invar-ts verify --sarif invar.sarif # GitHub Code Scanning (SARIF 2.1.0)
```

Wire up the stdio MCP server (`invar_status`, `invar_rules`, `invar_infer`, `invar_verify`, `invar_diff`, `invar_list_flows`, `invar_generate_test`, `invar_check_bypasses`) and bundled skills for Claude Code, Cursor, Codex, or T3 Code:

```bash
npx invar-ts setup [claude|cursor|codex|t3|all] --write
```

### CLI Reference

```bash
npx invar-ts status [dir] [--by rule|entity|handler] [--opaque] [--rules <file>] [--no-z3] [--sarif [file]] [--json]
npx invar-ts rules [dir] [--rules <file>] [--json]
npx invar-ts infer [dir] [entity.field] [--write [file]] [--json]
npx invar-ts verify [dir | *.flow.ts...] [--rules <file>] [--baseline [file]] [--update-baseline [file]] [--strict] [--sarif [file]] [--json]
npx invar-ts diff --baseline <file> [dir] [--json]
npx invar-ts diff <git-ref|base.flow.ts> [files...|head.flow.ts] [--json|--markdown]
npx invar-ts init [template] [--list] [--dir flows] [--ci] [--agent all]
npx invar-ts mcp
```

Install native Z3 (`brew install z3` / `apt-get install z3`) for millisecond proofs; otherwise `invar-ts` falls back automatically to bundled `z3-solver` WASM.

---

## Optional: Pure Protocol Modeling (`defineFlow`)

For multi-actor algorithms, distributed leases, or ledger math before/alongside implementation, `defineFlow(...)` proves unbounded state-machine invariants using Z3 1-induction, `k`-induction, Houdini lemma synthesis, and Z3 Spacer (CHC/PDR), with anti-vacuity reachability and real JS runtime counterexample replay ([browser WASM playground](https://martinptielemans.github.io/invar-ts/)).

```ts
import { defineFlow } from "invar-ts";

export const PaymentLedger = defineFlow({
  name: "Payment Ledger",
  states: ["authorized", "captured", "canceled"] as const,
  params: { authorizedAmount: { min: 1 } },
  initial: () => ({
    status: "authorized" as "authorized" | "captured" | "canceled",
    capturedAmount: 0,
    refundedAmount: 0,
  }),
  derived: {
    remaining: ({ s, p }) => (s.status === "canceled" ? 0 : p.authorizedAmount - s.capturedAmount),
    refundable: ({ s }) => s.capturedAmount - s.refundedAmount,
  },
  invariants: {
    capturedWithinAuthorized: ({ s, p }) => s.capturedAmount <= p.authorizedAmount,
    refundedWithinCaptured: ({ s }) => s.refundedAmount <= s.capturedAmount,
    canceledNeverCaptured: ({ s }) =>
      s.status !== "canceled" || (s.capturedAmount === 0 && s.refundedAmount === 0),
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
    refund: t.on({
      from: ["authorized", "captured"],
      args: { amount: "int" },
      guard: ({ d, args }) => args.amount > 0 && args.amount <= d.refundable,
      apply: ({ s, args }) => ({ ...s, refundedAmount: s.refundedAmount + args.amount }),
    }),
  }),
});
```

## License

MIT
