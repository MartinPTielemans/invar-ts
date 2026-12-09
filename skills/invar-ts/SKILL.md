---
name: invar-ts
description: Zero-ceremony formal invariant verification for TypeScript codebases across Drizzle, Prisma, Convex, Kysely, Knex, Supabase, and raw/Effect SQL. Runs Layer 1 universal concurrency/safety checks (`invar status`), drafts and proves Layer 2 `invar.rules.ts` business invariants via Owicki-Gries + Z3 (`invar infer`, `invar verify`), ratchets CI baselines, wraps test stores (`invar-ts/runtime`), and optionally verifies standalone `defineFlow` protocol models.
---

# Using `invar-ts`

Use `invar-ts` whenever you design, edit, review, or harden stateful backend logic in TypeScript (billing/ledgers, auth/sessions/tokens, quotas, locks/leases, lifecycles, multi-tenant writes).

**Default workflow is zero-ceremony:** analyze the real TypeScript code you already wrote — do **not** inject `hydrate()`/`tryStep()` gates into production handlers.

## Core Loop (Layer 1 + Layer 2)

1. **Run a zero-config scan first** (`invar_status` MCP tool or `npx invar-ts status [dir]`):
   - Auto-detects Drizzle, Prisma (including monorepo `schema.prisma`), Convex, Kysely, Knex, Supabase, and raw/Effect SQL with real dialect semantics (Postgres RC/RR/SSI, MySQL InnoDB RR, local SQLite, Cloudflare D1, Convex OCC, Supabase RLS).
   - Catches universal bugs with zero config: `stale-guard-write`, `unchecked-cas`, `lost-update-counter`, `duplicate-insert-race`, `writer-width`, `split-commit`, `retry-unsafe-effect`, and `ownership-outlier`.
   - Always check the **Assumptions** header and any `OPAQUE` / `HandleEscape` items before trusting a green result.
2. **Draft domain rules from real entities** (`invar_infer` MCP tool or `npx invar-ts infer --write`):
   - Generates `invar.rules.ts` from discovered schemas and observed writes (`lifecycle`, `row`, `frozen`, `unique`, `scoped`).
   - Edit `invar.rules.ts` directly — zero imports inside your app handlers.
3. **Verify & ratchet in CI** (`npx invar-ts verify` / `invar_rules` MCP tool):
   - Existing repos: snapshot legacy findings with `npx invar-ts verify --update-baseline`, then gate PRs with `npx invar-ts verify --baseline` (fails only on new violations or proof-tier regressions).
   - Proof tier order (rolled up by weakest link): `VIOLATED < OPAQUE = UNCHECKED < SEQUENTIAL < RUNTIME < PROVEN`.
   - Waive intentional exceptions inline with an audited reason:
     ```ts
     // invar-allow split-commit: idempotent background reconciliation retries safely
     ```
4. **Harden `OPAQUE` / dynamic-spread writes in tests (`invar-ts/runtime`)**:
   - Use `wrapStoreWithInvariantChecks`, `wrapDrizzleWithInvariantChecks`, `createPrismaInvariantExtension`, or `wrapConvexDbWithInvariantChecks` in integration tests (zero `typescript`/ORM imports; safe in edge/Worker runtimes).

## Writing Clean `invar.rules.ts`

```ts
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

### Custom Repositories (`invar.config.ts`)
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

## Optional: Pure Protocol Modeling (`defineFlow`)

Use standalone `*.flow.ts` models when designing or auditing multi-actor protocols, distributed leases, non-DB state machines, or complex ledger math before/alongside implementation:

1. Model states, `params`, `actors`, `records`, `invariants`, and `transitions` with `defineFlow(...)` from `"invar-ts"`.
2. Run `invar_verify` MCP tool (or `npx invar-ts verify <file.flow.ts>`): fix every `✗ VIOLATED` trace and `⚠ DEAD TRANSITION`. Never weaken a target invariant to make Z3 green — add strengthening invariants (or let Houdini + Z3 Spacer CHC/PDR synthesize them).
3. Export counterexample regression tests with `invar_generate_test` (`--emit-tests`) or enforce runtime conformance in tests via `createConformanceTracker` from `"invar-ts/test"`.
4. Check semantic PR diffs with `invar_diff` (`npx invar-ts diff main`).

## MCP Tools & CLI Quick Reference

- **MCP (`invar-ts mcp`):** `invar_status`, `invar_rules`, `invar_infer`, `invar_verify`, `invar_diff`, `invar_list_flows`, `invar_generate_test`, `invar_check_bypasses`.
- **CLI:** `invar status [dir] [--json|--sarif]`, `invar infer [dir] [--write]`, `invar rules [dir]`, `invar verify [dir|*.flow.ts] [--baseline|--update-baseline]`, `invar diff --baseline <file>`.
