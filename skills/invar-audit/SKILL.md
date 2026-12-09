---
name: invar-audit
description: Run a neuro-symbolic CEGAR (Counterexample-Guided Abstraction Refinement) security and concurrency audit on a TypeScript subsystem using invar-ts and Z3. Blindly transcribes real reads, locks, guards, and writes into a defineFlow(...) state machine, searches all symbolic inputs and actor interleavings with Z3, and validates every counterexample back against exact source lines.
---

# `invar-audit` — Neuro-Symbolic CEGAR Audit Workflow

Use this skill to hunt for real stateful, authorization, financial-ledger, and concurrency bugs in an existing TypeScript codebase using **`invar-ts` + Z3** (`invar_verify` MCP tool or `npx invar-ts verify`).

The core idea: **LLMs are great at faithful local transcription; Z3 is great at exhaustive multi-step search.** Don't try to guess whether a bug exists while reading 6 files in your head — transcribe the real code's transitions faithfully first, then let Z3 find the interleaving or edge case.

## Strict Ground Rules
- **Defensive & read-only:** Never modify the target repository during an audit. Write scratch `*.flow.ts` models in a temporary/scratch directory.
- **Zero false positives:** A Z3 counterexample is a *hypothesis* until every single step in the trace is mapped back to real, reachable lines of source code (middleware, guards, DB queries, transactions, locks).
- **Never weaken invariants to make Z3 green.** If a counterexample is spurious because you omitted a real guard from the source code, add that real guard to the model and re-run Z3.

## The CEGAR Audit Loop

### Step 0 — Fast Static Recon (`invar status` / `invar_status`)
Before manually grepping a large repo, run a zero-config static scan (`invar_status` MCP tool or `npx invar-ts status <dir> --json --no-z3`):
- Runs in ~1–4s on 500–1,500 files across Drizzle, Prisma, Convex, Kysely, Knex, Supabase, and raw/Effect SQL.
- Surfaces concrete hot leads (`stale-guard-write`, `unchecked-cas`, `lost-update-counter`, `duplicate-insert-race`, `writer-width`, `split-commit`, `retry-unsafe-effect`, `ownership-outlier`) plus `OPAQUE` / `HandleEscape` blind spots.
- Treat every static finding as a **lead to verify against exact source lines** (never assume it is a bug without reading the code and enclosing transaction/middleware), then feed the highest-value multi-step subsystem into the Z3 CEGAR loop below.

### Step 1 — Scope One High-Value Subsystem
Pick one cohesive stateful boundary (2–8 endpoints/workflows sharing state):
- **Auth & sessions:** login, refresh, logout, password reset, ban/revoke, 2FA/backup codes, OAuth/SSO linking, API-key scope/role lifecycle.
- **Money & quotas:** checkout/payment sessions, captures/refunds, credit notes, promo usage limits, seat/member limits, share `max_uses`.
- **Locks, leases & previews:** worker job leases, SQLite/WAL read-then-write splits, transactional previews/rollbacks, draft/publish workflows.

### Step 2 — Blindly Transcribe Real Transitions into `*.flow.ts`
Read the actual implementation files and translate each handler/service faithfully into `defineFlow(...)` (canonical minimal skeleton — `states` is required, single-state flows auto-default `initial.status` to `states[0]`, and `transitions` is an object map keyed by transition name):
```ts
import { defineFlow } from "invar-ts";
export const MyAudit = defineFlow({
  name: "MyAudit",
  states: ["active"] as const,
  params: { fixEnabled: { type: "bool" } },
  records: { users: { count: 2, initial: (i) => ({ admin: i === 0 }) } },
  initial: () => ({ leaked: false }),
  invariants: { safe: ({ s }) => !s.leaked },
  transitions: (t) => ({
    act: t.on({ from: "active", args: { u: { type: "index", record: "users" } }, guard: ({ p, records, args }) => !p.fixEnabled || records.users[args.u].admin, apply: ({ s, records, args }) => ({ ...s, leaked: s.leaked || !records.users[args.u].admin }) }),
  }),
});
```
- **Use string `enums` for credential types, roles, and sub-states:** Declare `enums: { CredKind: ["session", "scoped-token"] }`, inline enum args (`args: { cred: ["session", "scoped-token"] as const }`), or string union fields (`stage: "idle" as "idle" | "loaded"`). Enum values must be string literals (for integer sets/bounds, use `{ type: "int", min, max }`). Z3 prints exact string labels in counterexamples instead of opaque integers.
- **Use indexed `records` for multi-user / multi-tenant / multi-row tables:** Declare `records: { users: { count: 2, initial: (i, p) => ({ tenant: i, role: (i === 0 ? p.initRole : "member") as "admin" | "member" }) } }` (both global `initial: (p) => ({ ... })` and `records.initial: (i, p) => ({ ... })` can read symbolic `p` params, and `paramConstraints: (p) => p.preInvited + 1 <= p.seatLimit` constrains relationships between params), bound target IDs with `args: { userId: { type: "index", record: "users" }, qty: { type: "int", min: 1, max: 5 }, flag: { type: "bool" } }` (for a bare caller/tenant ID without a backing table, use `{ type: "int", min: 0, max: 1 }`), read dynamically with `records.users[args.userId].role` or nested foreign-key dereferences (`records.links[records.agreements[args.id].linkId].team`), quantify/aggregate cleanly across all rows or actors with `records.users.every((u, i) => ...)` / `actors.worker.every((a) => ...)` / `.some(...)` / `.filter(...).length` / `.reduce((acc, r, i) => acc + r.amount, 0)` (no need to hand-unroll `[0] + [1]`), and update single or bulk rows via `applyRecords`:
  - Single row: `applyRecords: { users: { at: ({ args }) => args.userId, update: ({ record, index, s, p, args, records }) => ({ ...record, ... }) } }` (`at` also supports `({ actor }) => actor.targetId` or constants `() => 0`; always destructure global state as `s`, which reflects the **pre-transition** state snapshot alongside `records`).
  - Bulk filtered / all rows: `applyRecords: { sessions: { where: ({ record, index, s, p, args, records }) => record.userId === args.userId, update: ({ record, index, s, p, args, records }) => ({ ...record, alive: false }) } }` or `{ all: true, update: ... }`.
  - Unwritten fields (e.g., `users[i].tenant`) are automatically framed as immutable, and integer fields assigned only from bounded literals/index args are automatically range-bounded during inductive proofs (`invar-ts >= 0.4.2`).
- **Use top-level `const` numbers & optional `guard`:** Top-level `const` literals work in `args`/`params` `min`/`max`, `actors`/`records` `count`, and expressions; `guard` is optional on transitions (defaults to `() => true`).
- **Use top-level pure helper functions, block `const`/`let` locals, early-return `if`, `Math.floor(a / b)`, & `actorIndex`:** Pure top-level functions (`const canAccess = (records, role, target) => ...`, including helpers taking whole `records`/`actors`, `records.users`, `records.users[i]`, `record`, `actor`, `s`, `p`, `d`, or `args`) are automatically inlined in Z3 and JS; `Math.min`, `Math.max`, `Math.abs`, and integer floor division `Math.floor(a / b)` lower directly to SMT; `guard`, `apply`, `invariants`, and `.every`/`.filter`/`.reduce` callbacks support block bodies with `const` locals (both top-level and branch-scoped inside `if`/`else`), SSA-lowered `let` variables reassigned across `if`/`else if`/`else` branches (`let redacted = false; if (...) { redacted = true; }`), and early-return `if (cond) return ...;` / `else if` / nested `if` clauses, and actor transitions use `t.on({ from: "active", actor: "req", ... })` (single state string or array `from: [...]`; `actors.<g>.initial` also accepts `(i, p) => ({ ... })`) exposing `actor`, `actorIndex`, and `others` (both `apply` and `applyActor` are optional when only `applyRecords`/`applyActor` or global `apply` mutates state). Use `-1` as a sentinel for nullable integer IDs/foreign keys (e.g. `lockHolder: -1`, `parent: -1`).
- **Model non-atomic async splits honestly:** If a handler does `read -> await external/hash/work -> write` without a DB lock, transaction, or conditional `WHERE`, model it as **two separate transitions** on a multi-actor group (`actors: { req: { count: 2, initial: { stage: "idle" as "idle" | "loaded" } } }`).
- **Model environment semantics symbolically (and prove fixes with `--assume`):** If behavior depends on DB collation, isolation level, large real-world TTLs/attempt caps, or a candidate fix toggle, declare it as a symbolic `param` (`{ type: "bool" }`, `{ enum: ["strict", "legacy"] }`, or `{ min: 1 }`) rather than hardcoding constants like `30` days that exceed `--max-depth`. Run `node "$INVAR" verify model.flow.ts --assume fixEnabled=false --expect-violated && node "$INVAR" verify model.flow.ts --assume fixEnabled=true` (avoid storing `node path verify` in one unsplit zsh variable) to reproduce the bug and prove the fix in one command. Use `--exclude 't1,t2[arg=val],t3[s.field=val],t4[records.T[0].field=val],t5[s.a=x&s.b=y]'` (quote brackets in zsh/bash; `&` builds a conjunction clause) to suppress a transition, a specific arg value, or a pre-state/record condition and surface secondary traces without editing the model. Avoid gating ghost-tracking flags on `!p.fixEnabled` so the fixed model exercises the real guard rather than turning off tracking.
- **State the obvious security/integrity invariants:**
  - *Money:* `paidAmount >= orderTotal`, `captured <= authorized`, `refunded <= captured`.
  - *Auth/RBAC:* `!revoked || !inCache`, `keyScopesWithinLiveRole`, `!banned || liveSessions === 0`, `victimSessionNeverIssuedToAttacker`.
  - *Single-use / quotas:* `redemptions <= 1`, `uses <= maxUses`, `owners >= 1`.

### Starter Templates (`templates/`)
Copy and adapt the closest bundled skeleton from `./templates/` (all use `enums` + `records`; JS replay automatically resolves `import { defineFlow } from "invar-ts"` even for standalone scratch files outside `node_modules`!):
1. `templates/auth-strategy-policy.flow.ts` — Credential strategy vs route policy confusion (e.g., scoped token calling an unguarded self-update endpoint).
2. `templates/lost-update-rmw.flow.ts` — Non-atomic read-modify-write lost update rolling back concurrent password resets or revocations.
3. `templates/preview-rollback-authz.flow.ts` — Elevated transactional preview mutating a row before row-level permission evaluation.
4. `templates/checkout-capture-ledger.flow.ts` — Checkout completion vs payment session amount drift and pre-capture approval webhooks.
5. `templates/revocation-ordering-race.flow.ts` — Two-step revocation ordering (`rotate` vs `deleteAll`) racing concurrent token refresh/mint.
6. `templates/invite-verification-proof.flow.ts` — Pre-accepted or API-created invitation status mistaken for mailbox ownership proof at sign-up.
7. `templates/one-time-token-consume.flow.ts` — Non-atomic one-time-token / OTP / magic-link check-then-delete TOCTOU vs atomic `DELETE ... RETURNING`.

### Step 3 — Run Z3 (`invar_verify`)
Call the `invar_verify` MCP tool (or `npx invar-ts verify <file.flow.ts> --max-depth 10`; pass `--quiet` for compact output with many lemmas):
- Check **anti-vacuity** first: if any transition is `⚠ DEAD TRANSITION`, your model's guards are inconsistent — fix the model before interpreting results.
- Note that `invar-ts >= 0.6.0` combines **widening interval inference**, **Houdini fixed-point 1-induction**, **`k`-induction**, **Houdini relational/lock/conservation lemma synthesis**, and an automatic **Z3 Spacer (CHC/PDR) fallback** (`proofMethod: "spacer-pdr"`, disable with `--no-spacer`, tune via `--spacer-timeout <ms>`) that synthesizes arbitrary linear inductive invariants and discovers deep bugs beyond `--max-depth`.
- If a **fixed** model still reports `! NOT INDUCTIVE`, inspect the `spurious step` and any `suggested helper(s)` printed by `invar verify`; adding a true conservation/monotonicity helper invariant strengthens the proof (never weaken your target invariant).
- **Prevent model-to-code drift (`v0.6.0+`):** Attach `source: "src/file.ts#L10-L40"` (or `#symbolName` / `@sha256:<hex>`) on `defineFlow(...)` or individual transitions and check with `invar check-anchors` / `invar verify --check-anchors`. To execute Z3 counterexamples or model-based fuzz traces directly against real TypeScript code, use `replayAgainstImpl(...)` and `fuzzAgainstImpl(...)` from `invar-ts/test`.

### Step 4 — Validate or Refine Every Counterexample
For every `✗ VIOLATED` invariant, walk Z3's shortest trace step-by-step against the real codebase:
1. For each step `k` in Z3's trace, cite the exact file, function, and line numbers in the target repo.
2. Ask: *Is there an upstream middleware, DB unique constraint, `SELECT ... FOR UPDATE`, atomic `UPDATE ... WHERE`, or transaction isolation level that blocks step `k` in production?*
   - **If YES (modeling gap):** Add that real guard/lock to the `.flow.ts` model and re-run `invar_verify` (this is the **Refinement** step of CEGAR). Repeat until either all invariants are `PROVEN` or a genuinely unblocked counterexample remains.
   - **If NO (real bug confirmed!):** Every step in Z3's trace corresponds to real reachable code.

### Step 5 — Prove the Minimal Defensive Fix
1. Prefer a **single parameterized file** with `params: { fixEnabled: { type: "bool" } }` rather than duplicating into `<name>.fixed.flow.ts`:
   - Run `invar verify <name>.flow.ts --assume fixEnabled=false` to reproduce the JS-replay-confirmed counterexample.
   - Run `invar verify <name>.flow.ts --assume fixEnabled=true` to prove the minimal defensive guard/lock/canonicalization.
2. Confirm:
   - All target invariants are **`✓ PROVEN`** across all free params/inputs and unbounded steps (watch for `(vacuous under --assume)` on gated helper lemmas).
   - **Zero dead transitions** — and review any `⚠ ANTI-VACUITY ... disabled by --assume` line to ensure your fix did not accidentally kill a legitimate workflow!
3. Optionally export a regression test with `invar_generate_test` (`--emit-tests`) or bind production code via `createConformanceTracker` (`invar-ts/test`).

## Output Format for Audit Findings
For each confirmed finding, report:
- **Exact files & line numbers** for every step of the trace
- **Preconditions & realistic severity** (calibrated CVSS, honoring `SECURITY.md`)
- **Z3 counterexample trace** (from buggy model) + **proven fix summary** (from fixed model)
- **Minimal defensive patch recommendation**
