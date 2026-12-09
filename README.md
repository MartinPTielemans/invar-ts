# invar-ts

**Formal invariants for TypeScript codebases, proven by Z3 in milliseconds.**

Define critical app flows (payment ledgers, concurrent row locks, job leases, org permissions, OAuth state) once in pure TypeScript. Run that exact flow in production with `hydrate()` / `tryStep()`, and mathematically prove its invariants across **every input, unbounded steps, and concurrent actors** on every PR.

**[Try the live Z3 WASM Playground →](https://martinptielemans.github.io/invar-ts/)** (runs 100% client-side in your browser)

```bash
npm i -D invar-ts
npx invar-ts init payment-ledger --ci --agent all
npx invar-ts verify
```

---

## Why

Unit tests check a few examples. TypeScript checks static shapes. Neither catches multi-step math errors, concurrent read-check-write races, or subtle guard regressions — especially in AI-edited PRs.

`invar-ts` compiles `defineFlow(...)` directly from the TypeScript AST to SMT-LIB2 and verifies it with Z3 (native `z3` in ~2 ms, with automatic bundled WASM fallback):

* **Single source of truth** — import real production guard/apply functions across files, bind flows once to your DB with `bindStore({ load, save, transaction })`, or verify persisted rows with `defineLaws()` + `wrapDbWithInvariantChecks()`.
* **Bypass & drift protection** — `invar check-bypasses` catches direct DB writes (Drizzle/Prisma/Kysely/Knex) to protected tables/columns outside verified transitions, and AST symbol `source:` anchors catch handler drift.
* **Unbounded proofs** — 1-induction, automatic `k`-induction, Houdini lemma synthesis, and Z3 Spacer (CHC/PDR), plus automatic anti-vacuity (flags dead transitions) and real JS runtime replay on every counterexample.
* **PR & agent guardrails** — semantic `invar diff main` (fails CI if a PR weakens or deletes an invariant), SARIF 2.1.0 Code Scanning output, reusable GitHub Action, and a built-in stdio MCP server (`invar setup`).

---

## Example: Payment Ledger (Modeled After Medusa)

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

Run it directly on persisted DB rows in production:

```ts
const inst = PaymentLedger.hydrate({
  p: { authorizedAmount: row.authorizedAmount },
  s: { status: row.status, capturedAmount: row.capturedAmount, refundedAmount: row.refundedAmount },
});
const res = PaymentLedger.tryStep(inst, "capture", { args: { amount: 12000 } });
if (!res.ok) return { error: res.reason, message: res.message };
await db.save(res.next.s);
```

Prove it in CI or live on save (`npx invar-ts watch`):

```text
▸ Medusa · Payment Ledger (3 states · 3 transitions · 1 symbolic param · native-z3)
  ✓ PROVEN  capturedWithinAuthorized (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  refundedWithinCaptured   (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  canceledNeverCaptured    (∀ params/inputs, ∞ steps · 1ms)
  ✓ ANTI-VACUITY  All 3 transitions verified reachable from init
  6/6 invariants proven (2ms)
```

---

## Catching Concurrent Races

Declare `actors: { worker: { count: 2, initial: ... } }` and write each transition once. Without Medusa's `SELECT ... FOR UPDATE` row lock, Z3 finds the exact 4-step interleaving and replays it through the real JS runtime:

```text
▸ Medusa · Concurrent Capture (No Row Lock) (actors: worker×2 · native-z3)
  ✗ VIOLATED  capturedWithinAuthorized (17ms)
    Counterexample with params { authorizedAmount=1 }:
      1. [worker#1] readCapturedTotal(amount=1) → capturedAmount=0
      2. [worker#0] readCapturedTotal(amount=1) → capturedAmount=0
      3. [worker#0] commitCapture()             → capturedAmount=1
      4. [worker#1] commitCapture()             → capturedAmount=2 ← BREAKS capturedWithinAuthorized
    ✓ replay confirmed (re-executed through real JS runtime; exact match)
```

| Flow | Modeled From | Solver | Time |
|---|---|---|---:|
| Payment Capture & Refund Ledger (6 invariants) | `medusajs/medusa` | native Z3 | **~2 ms** |
| Concurrent Capture `FOR UPDATE` Lock (2 actors) | `medusajs/medusa` | native Z3 | **~2 ms** |
| Semantic PR Invariant Diff (`invar diff`) | `medusajs/medusa` | native Z3 | **~2 ms** |
| Worker Job Lease & Fencing Tokens (2 actors, 3-induction) | `taskforcesh/bullmq` | native Z3 | **~45 ms** |

Install native Z3 (`brew install z3` / `apt-get install z3`) for millisecond proofs; otherwise `invar-ts` falls back automatically to bundled `z3-solver` WASM.

---

## Keeping Specs & Code in Sync

* **Cross-file pure imports:** Reference real exported functions (`guard: canCapture, apply: applyCapture`) straight from `./billing.ts` inside `defineFlow(...)` — Z3 compiles and verifies the production function body directly.
* **Persistence bindings (`bindStore`):** Bind a flow once (`const payments = PaymentLedger.bindStore({ load, save, transaction })`) so handlers become a 1-liner `await payments.exec(id, "capture", { args: { amount } })`.
* **Write-path bypass detection (`check-bypasses`):** Declare `protects: { table: "payments", columns: ["status", "capturedAmount"] }` (or `defineLaws(...)`) and run `npx invar-ts check-bypasses` to catch any direct Drizzle/Prisma/Kysely/Knex write that mutates protected columns outside a verified transition.
* **Live test-DB invariant hook (`invar-ts/test`):** Wrap your test DB client once with `wrapDbWithInvariantChecks(db, { laws, readRows })` so every existing Vitest / `node:test` test asserts your Law Book after every real SQL write.
* **AST symbol anchors:** Tag flows/transitions with `source: "src/billing/payment.ts#PaymentService.capture"`, stamp SHA-256 hashes with `npx invar-ts check-anchors --stamp`, and fail CI (`--check-anchors`) only when the anchored symbol itself changes.

---

## CI, GitHub Action & Agent Setup

Drop into `.github/workflows/invar.yml` (or scaffold with `npx invar-ts init --ci`):

```yaml
name: Formal Invariants
on: [pull_request]
permissions: { contents: read, pull-requests: write }
jobs:
  invar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: 24 }
      - uses: MartinPTielemans/invar-ts@v0.8.0
        with:
          check-anchors: "true"
          check-bypasses: "true"
          sarif-file: "invar.sarif" # optional GitHub Code Scanning upload
```

`invar diff main` checks logical implication with Z3 (`≡ EQUIVALENT`, `↑ STRENGTHENED`, `⚠ WEAKENED`, `⚠ REMOVED`) so PRs can't quietly loosen invariants.

Wire up the stdio MCP server and bundled skill for Claude Code, Cursor, Codex, or T3 Code:

```bash
npx invar-ts setup [claude|cursor|codex|t3|all] --write
```

---

## CLI Quick Reference

```bash
npx invar-ts init [template] [--list] [--dir flows] [--ci] [--agent all]
npx invar-ts verify [files...] [--check-anchors] [--check-bypasses] [--protect table[:cols]] [--k-induction N] [--sarif [file]] [--emit-tests <dir>] [--json|--markdown]
npx invar-ts check-bypasses [files...] [--protect table[:col1,col2]] [--cwd <dir>] [--json|--markdown]
npx invar-ts check-anchors [files...] [--stamp]
npx invar-ts diff <git-ref|base.flow.ts> [files...|head.flow.ts] [--json|--markdown]
npx invar-ts watch [files...]
npx invar-ts setup [claude|cursor|codex|t3|all] [--write]
npx invar-ts mcp
```

## License

MIT
