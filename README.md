# invar-ts

**Compile-time formal invariants, multi-actor flow proofs, MCP server, and semantic PR guardrails for TypeScript.**

Write critical app flows (billing ledgers, Stripe checkouts, permissions, sync engines) **once** in pure TypeScript. Run that exact code in production—and mathematically prove its invariants across **every possible input, timeline, and concurrent actor** using Z3 in **~2.5 ms**.

---

## Why

Tests sample a few examples. Types check static shapes. Neither catches multi-step ledger math mistakes or multi-tab race conditions—especially in AI-coded repositories.

`invar-ts` gives you:
* **Single source of truth** — one runnable `defineFlow(...)` object (no separate TLA+/Alloy specs to drift out of sync).
* **~2.5 ms end-to-end proofs** — direct TS-AST → SMT-LIB2 compilation over a persistent native `z3 -in` pipe (with automatic `z3-solver` WASM fallback when native Z3 isn't installed).
* **1-induction + automatic `k`-induction** — proves invariants for *all* symbolic inputs and *unbounded* steps without forcing boilerplate helper invariants, or prints the shortest failing trace.
* **First-class concurrency & collections (`actors`)** — write each transition once; Z3 interleaves N concurrent tabs/webhooks and verifies `.some()`, `.every()`, `.filter().length`, `.reduce()`, and indexed slot invariants.
* **AI-coding & PR guardrails** — automatic **anti-vacuity** (flags dead transitions), **Z3 semantic `invar diff main`** (flags weakened or deleted guarantees), a **built-in MCP server (`invar mcp`)**, and a reusable **GitHub Action**.

---

## Quick Example

```ts
import { defineFlow } from "invar-ts";

export const LedgerFlow = defineFlow({
  name: "Settlement Ledger",
  states: ["sent", "paid", "credited"] as const,
  params: {
    invoiceTotal: { min: 1 },
    receiptGross: { min: 1 },
  },
  initial: () => ({
    status: "sent" as "sent" | "paid" | "credited",
    amountPaid: 0,
    amountCredited: 0,
    receiptAllocated: 0,
    receiptRefunded: 0,
    receiptReversed: false as boolean,
  }),
  derived: {
    available: ({ s, p }) =>
      s.receiptReversed ? 0 : p.receiptGross - s.receiptAllocated - s.receiptRefunded,
    balanceDue: ({ s, p }) =>
      Math.max(Math.max(p.invoiceTotal - s.amountCredited, 0) - s.amountPaid, 0),
  },
  invariants: {
    receiptConservation: ({ s, p }) =>
      s.receiptAllocated + s.receiptRefunded <= p.receiptGross,
    availableNeverNegative: ({ d }) => d.available >= 0,
    creditWithinInvoiceTotal: ({ s, p }) => s.amountCredited <= p.invoiceTotal,
  },
  transitions: (t) => ({
    allocateReceipt: t.on({
      from: ["sent", "paid"],
      args: { amount: "int" },
      guard: ({ s, d, args }) =>
        !s.receiptReversed &&
        args.amount > 0 &&
        args.amount <= d.available &&
        args.amount <= d.balanceDue,
      apply: ({ s, p, args }) => {
        const nextPaid = s.amountPaid + args.amount;
        const payable = Math.max(p.invoiceTotal - s.amountCredited, 0);
        return {
          ...s,
          receiptAllocated: s.receiptAllocated + args.amount,
          amountPaid: nextPaid,
          status: payable > 0 && nextPaid >= payable ? "paid" : s.status,
        };
      },
    }),
  }),
});
```

Run it directly in production:

```ts
let inst = LedgerFlow.init({ invoiceTotal: 49900, receiptGross: 60000 });
inst = LedgerFlow.step(inst, "allocateReceipt", { args: { amount: 49900 } });
```

Prove it in CI or live on save:

```bash
npx invar verify          # or: npx invar check
npx invar watch           # live ~2.5ms re-verification on every file save
```

```text
▸ Quits · Settlement Ledger (examples/quits-settlement.flow.ts · 3 states · 5 transitions · 2 symbolic params · 3 derived · native-z3)
  ✓ PROVEN  receiptConservation (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  availableNeverNegative (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  reversedReceiptEmpty (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  creditWithinInvoiceTotal (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  receiptAllocatedSubsetOfPaid (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  nonNegativeLedger (∀ params/inputs, ∞ steps · 1ms)
  ✓ ANTI-VACUITY  All 5 transitions verified reachable from init
  6/6 invariants proven (2ms)
```

---

## Benchmarks (Warm End-to-End: TS Parse + Z3 Proofs + Anti-Vacuity)

| Flow | Solver | Time |
|---|---|---:|
| Quits Settlement Ledger (6 invariants, 5 transitions, 2 symbolic params, 3 derived) | native Z3 | **2.5 ms** |
| Applico Multi-Tab Checkout (2 concurrent actors, 6 transitions) | native Z3 | **2.8 ms** |
| Semantic PR Invariant Diff (`invar diff`) | native Z3 | **1.6 ms** |

Install native Z3 (`brew install z3` / `apt-get install z3`) for sub-3 ms runs; `invar-ts` falls back automatically to bundled `z3-solver` WASM (`INVAR_SOLVER=wasm`) when native Z3 is absent.

---

## Catching Real Multi-Tab Races

Declare `actors: { session: { count: 2, initial: ... } }` and write each transition once. When a per-user lock is missing (e.g. two checkout tabs racing before a Stripe webhook lands), `invar verify` prints the exact interleaving and confirms it via JS runtime replay:

```text
▸ Applico · Checkout (Multi-Tab Race) (2 states · 6 transitions · actors: session×2 · native-z3)
  ✗ VIOLATED  atMostOneLiveStripeSub (12ms)
    Counterexample found by Z3:
      1. [session#1] createSetup()
      2. [session#0] createSetup()
      3. [session#1] startProcessing()
      4. [session#1] stripeCreateSub()  → stripeLiveSubs=1
      5. [session#0] startProcessing()
      6. [session#0] stripeCreateSub()  → stripeLiveSubs=2 ← BREAKS atMostOneLiveStripeSub
    ✓ replay confirmed (re-executed through real JS runtime; exact match)
```

---

## PR Guardrail: Semantic Diff & GitHub Action

Run `invar diff main` locally or drop the reusable GitHub Action into `.github/workflows/invar.yml`:

```yaml
name: Formal Invariants
on: [pull_request]
permissions:
  contents: read
  pull-requests: write
jobs:
  invar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: MartinPTielemans/invar-ts@v0.2.1
```

Z3 checks logical implication between `main` and your branch:
* **`≡ EQUIVALENT`** — safe refactor (even if syntax changed)
* **`↑ STRENGTHENED`** — strictly tighter guarantee
* **`⚠ WEAKENED` / `⚠ REMOVED`** — fails CI with a concrete witness state allowed by the PR

---

## Agent-Native MCP Server (`invar mcp`)

Give coding agents (Claude Code, Cursor, T3 Code, Codex) sub-5 ms formal verification and counterexample repair hints over stdio MCP:

```json
{
  "mcpServers": {
    "invar-ts": {
      "command": "npx",
      "args": ["-y", "invar-ts", "mcp"]
    }
  }
}
```

Tools exposed:
* `invar_verify` — verify `*.flow.ts` files or inline TypeScript source; returns proven status, shortest traces, replay confirmations, and `repairHint` strings.
* `invar_diff` — Z3 semantic invariant diff against a git ref (`main`) or inline base/head sources.
* `invar_list_flows` — discover all flows in a workspace with state/invariant/transition summaries.

---

## CLI Reference

```bash
# Auto-discover and verify all **/*.flow.ts files
npx invar verify                # alias: npx invar check

# Live ~2.5ms verification on every file save
npx invar watch

# Machine-readable JSON or Markdown output, custom k-induction depth, or SMT-LIB2 export
npx invar verify src/billing/checkout.flow.ts --json
npx invar verify --k-induction 4 --markdown
npx invar verify --emit-smt ./smt-proofs

# Semantic invariant diff against git ref or two files
npx invar diff main --markdown
npx invar diff base.flow.ts head.flow.ts

# Start stdio MCP server for coding agents
npx invar mcp
```

## Trusting the Verifier

`invar-ts` cross-checks its own AST-to-Z3 translation three ways:
1. **Automatic Counterexample Replay** — Every `✗ VIOLATED` trace is re-executed through the real JavaScript runtime (`flow.stepUnchecked`), confirming zero false positives.
2. **Differential Semantics Fuzzing** — `tests/differential.test.ts` fuzzes 200 random states, derived fields, local `const` bindings, and multi-actor transitions to assert `JS runtime === Z3`.
3. **SMT-LIB2 Export (`--emit-smt`)** — Emits standalone `.smt2` files so independent solvers (CVC5, external Z3) can verify every `unsat` obligation directly.

## License

MIT
