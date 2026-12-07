# invar-ts

**Compile-time formal invariants, multi-actor flow proofs, and semantic PR guardrails for TypeScript.**

Write critical app flows (billing ledgers, Stripe checkouts, permissions, sync engines) **once** in pure TypeScript. Run that exact code in production—and mathematically prove its invariants across **every possible input, timeline, and concurrent actor** using Z3 in milliseconds.

---

## Why

Tests sample a few examples. Types check static shapes. Neither catches multi-step flow bugs, partial-refund math mistakes, or multi-tab race conditions—especially in AI-coded repositories.

`invar-ts` gives you:
* **Single source of truth** — one runnable `defineFlow(...)` object (no external TLA+/spec files to drift out of sync).
* **Unbounded proofs + shortest counterexamples** — Z3 proves invariants for *all* symbolic inputs and *any* number of steps, or prints the exact failing sequence.
* **First-class concurrency (`actors`)** — write each transition once; Z3 interleaves N concurrent tabs/sessions/webhooks automatically.
* **AI-coding guardrails** — automatic **anti-vacuity** (flags dead/disabled transitions) and **Z3 semantic `invar diff main`** (flags if a PR weakens or deletes any guarantee).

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

Prove it in CI (alongside `tsc --noEmit`):

```bash
npx invar verify
```

```text
▸ Quits · Settlement Ledger (examples/quits-settlement.flow.ts · 3 states · 5 transitions · 2 symbolic params · 3 derived)
  ✓ PROVEN  receiptConservation (∀ params/inputs, ∞ steps · 25ms)
  ✓ PROVEN  availableNeverNegative (∀ params/inputs, ∞ steps · 18ms)
  ✓ PROVEN  reversedReceiptEmpty (∀ params/inputs, ∞ steps · 16ms)
  ✓ PROVEN  creditWithinInvoiceTotal (∀ params/inputs, ∞ steps · 21ms)
  ✓ PROVEN  receiptAllocatedSubsetOfPaid (∀ params/inputs, ∞ steps · 21ms)
  ✓ PROVEN  nonNegativeLedger (∀ params/inputs, ∞ steps · 25ms)
  ✓ ANTI-VACUITY  All 5 transitions verified reachable from init
  6/6 invariants proven (138ms)
```

---

## Catching Real Multi-Tab Races

Declare `actors: { session: { count: 2, initial: ... } }` and write each transition once. When a per-user lock is missing (e.g. two checkout tabs racing before a Stripe webhook lands), `invar verify` prints the exact interleaving:

```text
▸ Applico · Checkout (Multi-Tab Race) (2 states · 6 transitions · actors: session×2)
  ✗ VIOLATED  atMostOneLiveStripeSub (236ms)
    Counterexample found by Z3:
      1. [session#1] createSetup()
      2. [session#0] createSetup()
      3. [session#1] startProcessing()
      4. [session#1] stripeCreateSub()  → stripeLiveSubs=1
      5. [session#0] startProcessing()
      6. [session#0] stripeCreateSub()  → stripeLiveSubs=2 ← BREAKS atMostOneLiveStripeSub
```

---

## PR Guardrail: Semantic Invariant Diff

Even if you don't read every line of an AI-generated PR, run `invar diff main` in CI. Z3 checks logical implication between `main` and your branch:

```bash
npx invar diff main
```

```text
⇄ Semantic Invariant Diff (main:ledger.flow.ts → ledger.flow.ts · 140ms)
  ⚠ WEAKENED     receiptConservation
    base: s.receiptAllocated + s.receiptRefunded <= p.receiptGross
    head: s.receiptAllocated + s.receiptRefunded <= p.receiptGross + 1
    State now allowed by head (previously forbidden):
      params={ invoiceTotal=1, receiptGross=1 } { receiptAllocated=2, receiptRefunded=0 }
  ≡ EQUIVALENT    creditWithinInvoiceTotal
```

* **`≡ EQUIVALENT`** — safe refactor (even if syntax changed)
* **`↑ STRENGTHENED`** — strictly tighter guarantee
* **`⚠ WEAKENED` / `⚠ REMOVED`** — exits non-zero with a concrete witness state

---

## CLI Reference

```bash
# Auto-discover and verify all **/*.flow.ts files
npx invar verify

# Verify specific files (with machine-readable JSON output for coding agents)
npx invar verify src/billing/checkout.flow.ts --json

# Export standard SMT-LIB2 proof obligations for independent solvers (CVC5, external Z3)
npx invar verify --emit-smt ./smt-proofs

# Compare working tree invariants against a git branch/commit
npx invar diff main

# Compare two flow files directly
npx invar diff base.flow.ts head.flow.ts
```

## Trusting the Verifier

`invar-ts` cross-checks its own AST-to-Z3 translation three ways:
1. **Automatic Counterexample Replay** — Every `✗ VIOLATED` trace is automatically re-executed through the real JavaScript runtime (`flow.stepUnchecked`), confirming zero false positives.
2. **Differential Semantics Fuzzing** — `tests/differential.test.ts` fuzzes hundreds of random states, derived fields, local `const` bindings, and multi-actor transitions to assert `JS runtime === Z3`.
3. **SMT-LIB2 Export (`--emit-smt`)** — Emits standalone `.smt2` files so independent solvers like **CVC5** or native **Z3** can verify every `unsat` obligation directly.

## License

MIT
