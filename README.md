# invar-ts

**Zero-ceremony formal invariants for TypeScript codebases — verify the code you already wrote.**

`invar-ts` analyzes your real TypeScript handlers, schemas, and database writes directly (Drizzle, Prisma, Convex, Kysely, Knex, Supabase, raw SQL, or custom repositories) with **no runtime gates inside your handlers**. It ships with zero-config universal safety checks (Layer 1), declarative entity rules proved via CFG + Owicki-Gries interference-freedom + Z3 (Layer 2), and pure-model protocol verification (`defineFlow`).

**[Try the live Z3 WASM Playground →](https://martinptielemans.github.io/invar-ts/)** (runs 100% client-side in your browser)

```bash
npm i -D invar-ts
npx invar-ts status                  # Zero-config Layer 1 safety scan across your repo
npx invar-ts infer --write           # Draft invar.rules.ts from your schema + observed writes
npx invar-ts verify --update-baseline # Ratchet existing repos without blocking adoption
npx invar-ts verify --baseline       # Fail CI only on new violations or tier regressions
```

---

## Two-Layer Verification (Zero Handler Ceremony)

### Layer 1 — Zero-Config Universal Safety Checks

Run `npx invar-ts status` on any supported TypeScript repo with zero configuration. A stack-agnostic core classifier derives read/guard atomicity from real dialect semantics (Postgres RC/RR/SSI, MySQL InnoDB RR, local SQLite + sync-driver `async` tx splits, Cloudflare D1 statements/batches, Convex OCC mutations vs. non-atomic actions, Supabase RLS vs. `service_role`):

* **`stale-guard-write`** — catches read → `if` check → `await` → unguarded write races (automatically silent inside Convex serializable mutations, Postgres `FOR UPDATE` / `REPEATABLE READ`, and SQL CAS `.where(...)`).
* **`writer-width`** — catches literal state transitions from wildcard or negated guards (e.g. `status !== "paid"` → `"paid"`).
* **`unchecked-cas`** — catches SQL compare-and-set updates whose `.returning()` / affected-row count is ignored before downstream writes or side effects.
* **`lost-update-counter`** — catches `row.count + 1` read-modify-write races across non-atomic reads.
* **`duplicate-insert-race`** — catches check-then-insert without a covering unique constraint (+ conflict re-read) or atomic OCC existence check.
* **`split-commit`** — catches torn multi-write commits across non-atomic boundaries (e.g. D1 statements or Convex action chains).
* **`retry-unsafe-effect`** — catches external writes (`fetch`, email, Stripe, storage) inside transactions/retryable scopes or without a prior reservation write.
* **`ownership-outlier`** *(advisory, capped at `warn`)* — flags public entrypoints missing the ownership/auth guard their peers enforce (RLS-aware for Supabase).

### Layer 2 — Clean Business Rules (`invar.rules.ts`)

Declare domain invariants once over real entities and types — **zero handler imports, zero `hydrate()`/`tryStep()` boilerplate**:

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
    frozen(["invoiceNumber", "subtotalMinor", "vatMinor", "totalMinor", "artifactSha256"]),
    unique(["studioId", "idempotencyKey"]),
    scoped({ by: "studioId" }),
  ),
);
```

Every write site gets an honest proof tier under a strict total preorder — **`VIOLATED < OPAQUE = UNCHECKED < SEQUENTIAL < RUNTIME < PROVEN`** — rolled up by weakest link, with explicit `// invar-allow <rule>: <reason>` waivers, Assumptions headers, and `OPAQUE` labels on dynamic spreads or raw SQL (never a fake green checkmark).

---

## Stack-Agnostic Architecture & Runtime Hooks

* **Zero runtime ORM dependencies:** Built-in auto-detected recognizers for **Drizzle, Prisma (`schema.prisma`), Convex, Kysely, Knex, Supabase, and raw SQL**, plus entrypoint recognizers (TanStack Start `createServerFn`, Next.js routes/actions, Hono/Express, tRPC, Convex) and declarative `defineMatcher(...)` for custom repositories.
* **Lightweight runtime test hooks (`invar-ts/runtime`):** Structurally typed with zero `typescript` or ORM imports (safe in edge / Cloudflare Worker bundles): `wrapStoreWithInvariantChecks`, `wrapDrizzleWithInvariantChecks`, `createPrismaInvariantExtension`, and `wrapConvexDbWithInvariantChecks` (targeted `db.get` checks — never `.collect()`).

---

## Pure Protocol Modeling (`defineFlow`)

For multi-actor algorithms, distributed leases, or ledger math before/alongside implementation, `defineFlow(...)` proves unbounded invariants using Z3 1-induction, `k`-induction, Houdini lemma synthesis, and Z3 Spacer (CHC/PDR), with automatic anti-vacuity reachability and real JS runtime counterexample replay:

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
      source: "src/billing/payment.ts#capturePayment",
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

Install native Z3 (`brew install z3` / `apt-get install z3`) for millisecond proofs; otherwise `invar-ts` falls back automatically to bundled `z3-solver` WASM.

---

## CI, MCP & CLI Quick Reference

Wire up the stdio MCP server (`invar_status`, `invar_rules`, `invar_infer`, `invar_verify`, `invar_diff`, `invar_list_flows`, `invar_generate_test`, `invar_check_bypasses`) and bundled skill for Claude Code, Cursor, Codex, or T3 Code:

```bash
npx invar-ts setup [claude|cursor|codex|t3|all] --write
```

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

## License

MIT
