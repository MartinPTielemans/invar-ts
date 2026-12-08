# invar-ts

**Compile-time formal invariants, multi-actor flow proofs, MCP server, and semantic PR guardrails for TypeScript.**

Write critical app flows (payment ledgers, concurrent row locks, job leases, permissions, sync engines) **once** in pure TypeScript. Run that exact code in production—and mathematically prove its invariants across **every possible input, timeline, and concurrent actor** using Z3 in **~2 ms**.

**[Try the live Z3 WASM Playground →](https://martinptielemans.github.io/invar-ts/)** (runs real TypeScript AST → SMT-LIB2 → Z3 WebAssembly 100% in your browser, with counterexample traces & Vitest export).

---

## Why

Tests sample a few examples. Types check static shapes. Neither catches multi-step ledger math mistakes or concurrent read-check-write races—especially in AI-coded repositories.

`invar-ts` gives you:
* **Single source of truth** — one runnable `defineFlow(...)` object (no separate TLA+/Alloy specs to drift out of sync).
* **~2 ms end-to-end proofs** — direct TS-AST → SMT-LIB2 compilation over a persistent native `z3 -in` pipe (with automatic `z3-solver` WASM fallback when native Z3 isn't installed).
* **1-induction + `k`-induction + Houdini + Z3 Spacer (CHC/PDR)** — proves invariants for *all* symbolic inputs and *unbounded* steps (automatically synthesizing widening bounds, relational lemmas, and arbitrary linear inductive invariants via Spacer PDR, plus catching deep violations beyond `--max-depth`), or prints the shortest failing trace with compact changed-field diffs.
* **First-class concurrency, string enums & indexed tables (`actors`, `enums`, `records`)** — write each transition once; Z3 interleaves N concurrent workers/sessions, reasons over typed string enums (`"session" | "scoped-token"`), indexes multi-user/multi-tenant `records` tables dynamically (`records.users[args.userId]`), and verifies `.some()`, `.every()`, `.filter().length`, `.reduce()`, `Math.floor(a / b)`, and `Math.abs()`.
* **AI-coding, security auditing & drift guardrails** — automatic **anti-vacuity** (flags dead transitions), **source-anchor drift checking** (`source: "src/file.ts#L10-L40"` + `invar check-anchors`), **model-to-code conformance bridge** (`replayAgainstImpl`, `fuzzAgainstImpl`, `createConformanceTracker`), **Z3 semantic `invar diff main`**, **counterexample test export (`--emit-tests`)**, a **built-in MCP server + bundled `invar-ts` and `invar-audit` CEGAR skills (`invar setup`)**, and a reusable **GitHub Action**.

---

## Quick Example (Medusa Payment Ledger)

Modeled after [Medusa's Payment Module](https://github.com/medusajs/medusa) (`capturePayment`, `refundPayment`, `cancelPayment`):

```ts
import { defineFlow } from "invar-ts";

export const MedusaPaymentLedger = defineFlow({
  name: "Medusa · Payment Ledger",
  states: ["authorized", "captured", "canceled"] as const,
  params: {
    authorizedAmount: { min: 1 },
  },
  initial: () => ({
    status: "authorized" as "authorized" | "captured" | "canceled",
    capturedAmount: 0,
    refundedAmount: 0,
  }),
  derived: {
    remainingToCapture: ({ s, p }) =>
      s.status === "canceled" ? 0 : p.authorizedAmount - s.capturedAmount,
    refundable: ({ s }) => s.capturedAmount - s.refundedAmount,
  },
  invariants: {
    capturedWithinAuthorized: ({ s, p }) => s.capturedAmount <= p.authorizedAmount,
    refundedWithinCaptured: ({ s }) => s.refundedAmount <= s.capturedAmount,
    remainingNeverNegative: ({ d }) => d.remainingToCapture >= 0,
    refundableNeverNegative: ({ d }) => d.refundable >= 0,
    canceledNeverCaptured: ({ s }) =>
      s.status !== "canceled" || (s.capturedAmount === 0 && s.refundedAmount === 0),
  },
  transitions: (t) => ({
    capturePayment: t.on({
      from: ["authorized"],
      args: { amount: "int" },
      guard: ({ d, args }) => args.amount > 0 && args.amount <= d.remainingToCapture,
      apply: ({ s, p, args }) => {
        const nextCaptured = s.capturedAmount + args.amount;
        return {
          ...s,
          capturedAmount: nextCaptured,
          status: nextCaptured >= p.authorizedAmount ? "captured" : "authorized",
        };
      },
    }),
    refundPayment: t.on({
      from: ["authorized", "captured"],
      args: { amount: "int" },
      guard: ({ d, args }) => args.amount > 0 && args.amount <= d.refundable,
      apply: ({ s, args }) => ({ ...s, refundedAmount: s.refundedAmount + args.amount }),
    }),
  }),
});
```

Run it directly in production (either from `init` or hydrated from a persisted DB row with non-throwing `tryStep`):

```ts
// Fresh instance:
let inst = MedusaPaymentLedger.init({ authorizedAmount: 49900 });
inst = MedusaPaymentLedger.step(inst, "capturePayment", { args: { amount: 49900 } });

// Hydrate from persisted DB row + non-throwing guard/invariant enforcement:
const current = MedusaPaymentLedger.hydrate({
  p: { authorizedAmount: row.authorizedAmount },
  s: { status: row.status, capturedAmount: row.capturedAmount, refundedAmount: row.refundedAmount },
});
const res = MedusaPaymentLedger.tryStep(current, "capturePayment", { args: { amount: 12000 } });
if (!res.ok) return { error: res.reason, message: res.message }; // "guard_rejected" | "invalid_status" | ...
await db.save(res.next.s);
```

Scaffold a proven starter flow, GitHub Action, and coding-agent MCP setup in seconds:

```bash
npx invar-ts init payment-ledger --ci --agent all
npx invar-ts init --list     # payment-ledger, org-membership, rbac-ceiling, checkout-lock, oauth-state, job-lease, invite-flow
npx invar-ts verify          # or: npx invar check
npx invar-ts watch           # live ~2ms re-verification on every file save
```

```text
▸ Medusa · Payment Ledger (examples/medusa-payment-ledger.flow.ts · 3 states · 3 transitions · 1 symbolic params · 2 derived · native-z3)
  ✓ PROVEN  capturedWithinAuthorized (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  refundedWithinCaptured (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  remainingNeverNegative (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  refundableNeverNegative (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  canceledNeverCaptured (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  nonNegativeAmounts (∀ params/inputs, ∞ steps · 1ms)
  ✓ ANTI-VACUITY  All 3 transitions verified reachable from init
  6/6 invariants proven (2ms)
```

---

## Benchmarks (Warm End-to-End: TS Parse + Z3 Proofs + Anti-Vacuity)

| Example Flow | Modeled From | Solver | Time |
|---|---|---|---:|
| Payment Capture & Refund Ledger (6 invariants, 3 transitions, 2 derived) | `medusajs/medusa` | native Z3 | **1.9 ms** |
| Concurrent Capture `FOR UPDATE` Row Lock (2 actors, 4 invariants) | `medusajs/medusa` | native Z3 | **1.7 ms** |
| Semantic PR Invariant Diff (`invar diff`) | `medusajs/medusa` | native Z3 | **2.3 ms** |
| Worker Job Lease & Lock Tokens (2 actors, automatic `3-induction`) | `taskforcesh/bullmq` | native Z3 | **45.8 ms** |

Install native Z3 (`brew install z3` / `apt-get install z3`) for sub-3 ms runs; `invar-ts` falls back automatically to bundled `z3-solver` WASM (`INVAR_SOLVER=wasm`) when native Z3 is absent.

---

## Catching Real Concurrent Races

Declare `actors: { worker: { count: 2, initial: ... } }` and write each transition once. Without Medusa's `SELECT ... FOR UPDATE` row lock, two concurrent captures read a stale total and over-capture the payment—`invar-ts` prints the exact 4-step interleaving and confirms it via JS runtime replay:

```text
▸ Medusa · Concurrent Capture (No Row Lock) (1 states · 2 transitions · 1 symbolic params · actors: worker×2 · native-z3)
  ✗ VIOLATED  capturedWithinAuthorized (17ms)
    rule: s.capturedAmount <= p.authorizedAmount
    Counterexample found by Z3 with params { authorizedAmount=1 }:
      1. [worker#1] readCapturedTotal(amount=1) → capturedAmount=0
      2. [worker#0] readCapturedTotal(amount=1) → capturedAmount=0
      3. [worker#0] commitCapture()             → capturedAmount=1
      4. [worker#1] commitCapture()             → capturedAmount=2 ← BREAKS capturedWithinAuthorized
    ✓ replay confirmed (re-executed through real JS runtime; exact match)
```

With the `FOR UPDATE` guard ([examples/medusa-concurrent-capture.fixed.flow.ts](examples/medusa-concurrent-capture.fixed.flow.ts)), Z3 proves `capturedWithinAuthorized` for all positive amounts and unbounded interleavings in **1.7 ms**.

And for protocols whose invariants aren't 1-inductive—like monotonic lock tokens in [examples/bullmq-job-lease.flow.ts](examples/bullmq-job-lease.flow.ts)—`invar-ts` automatically closes the proof via **`k`-induction**:

```text
▸ BullMQ · Worker Job Lease (examples/bullmq-job-lease.flow.ts · 4 states · 4 transitions · actors: worker×2 · native-z3)
  ✓ PROVEN  completedAtMostOnce (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  attemptsWithinLimit (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  atMostOneValidLeaseHolder (∀ params/inputs, ∞ steps · 3-induction · 40ms)
  ✓ PROVEN  completedHasExactCount (∀ params/inputs, ∞ steps · 1ms)
  ✓ PROVEN  nonNegativeCounters (∀ params/inputs, ∞ steps · 1ms)
  ✓ ANTI-VACUITY  All 4 transitions verified reachable from init
  5/5 invariants proven (46ms)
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
          node-version: 24
      - uses: MartinPTielemans/invar-ts@v0.7.0
        with:
          check-anchors: "true"
          sarif-file: "invar.sarif" # optional: upload to GitHub Code Scanning
```

PR comments automatically include full collapsible Z3 counterexample traces (params, actor interleavings, replay confirmation, and regression test commands) whenever an invariant fails or weakens.

Z3 checks logical implication between `main` and your branch:
* **`≡ EQUIVALENT`** — safe refactor (even if syntax changed)
* **`↑ STRENGTHENED`** — strictly tighter guarantee
* **`⚠ WEAKENED` / `⚠ REMOVED`** — fails CI with a concrete witness state allowed by the PR

---

## Closing the Model ↔ Real Code Gap (`invar-ts/test`)

Verify your `.flow.ts` spec with Z3, then **bind it directly to your real service/DB tests** so production code can never drift from the proven model:

```ts
import { createConformanceTracker } from "invar-ts/test";
import { MedusaPaymentLedger } from "./medusa-payment-ledger.flow";

const tracker = createConformanceTracker(MedusaPaymentLedger, {
  params: { authorizedAmount: 1000 },
  initialObserved: { status: "authorized", capturedAmount: 0, refundedAmount: 0 },
});

// Run your real service / DB handler and verify observed state against the proven model:
const row = await paymentService.capture(paymentId, 400);
tracker.record("capturePayment", {
  args: { amount: 400 },
  observed: { status: row.status, capturedAmount: row.captured_amount },
});

// Verify rejected actions are also rejected by the spec:
tracker.expectRejected("capturePayment", { args: { amount: 900 } });
```

And whenever Z3 finds a bug, replay the counterexample directly against your real TypeScript implementation, fuzz-test guard/state parity, or export a runnable Vitest / `node:test` regression test:

```ts
import { replayAgainstImpl, fuzzAgainstImpl } from "invar-ts/test";

// Replay a Z3 violation trace against your real service adapter (checks guard parity + state drift)
await replayAgainstImpl(MedusaPaymentLedger, trace, adapter);

// Deterministic seeded model-based conformance fuzzing (default 100 steps)
await fuzzAgainstImpl(MedusaPaymentLedger, adapter, { seed: 42, steps: 200 });
```

Attach AST-resolved `source:` anchors to your flow or transitions (`source: "src/billing/payment.ts#PaymentService.capture"` or `#L40-L85`), stamp their SHA-256 hashes automatically, and detect code drift in CI without breaking on unrelated edits elsewhere in the file:

```bash
npx invar-ts check-anchors --stamp       # auto-stamp @sha256:<12-hex> onto symbol/line anchors
npx invar-ts verify --check-anchors      # verify invariants + AST symbol/hash drift together
npx invar-ts verify --sarif invar.sarif  # emit SARIF 2.1.0 for GitHub Code Scanning
npx invar-ts verify examples/medusa-concurrent-capture.buggy.flow.ts --emit-tests ./tests
```

---

## Agent-Native Setup: MCP Server + Bundled Skill (`invar setup`)

Install the `invar-ts` MCP server and bundled `SKILL.md` for Claude Code, Cursor, Codex, or T3 Code in one command:

```bash
# Preview configs & paths (dry-run)
npx invar-ts setup

# Install project-local MCP config + SKILL.md (safely merges existing .mcp.json)
npx invar-ts setup claude --write
npx invar-ts setup cursor --write
npx invar-ts setup all --write

# Print the bundled agent SKILL.md
npx invar-ts setup --skill
```

Or configure the stdio MCP server manually:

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
* `invar_generate_test` — generate runnable Vitest / `node:test` counterexample regression tests from any Z3 violation.
* `invar_list_flows` — discover all flows in a workspace with state/invariant/transition summaries.

---

## CLI Reference

```bash
# Scaffold a Z3-proven starter flow (+ optional CI workflow & agent MCP setup)
npx invar-ts init [template] [--list] [--dir flows] [--ci] [--agent all]

# Auto-discover and verify all **/*.flow.ts files
npx invar-ts verify                # alias: npx invar check

# Live ~2ms verification on every file save
npx invar-ts watch

# Export runnable regression tests from Z3 counterexamples or SARIF 2.1.0 for Code Scanning
npx invar-ts verify --emit-tests ./tests [--test-runner vitest|node]
npx invar-ts verify --check-anchors --sarif invar.sarif

# Verify with symbolic parameter assumptions, transition exclusions, and AST source-anchor checks
npx invar-ts verify auth.flow.ts --assume fixEnabled=false --expect-violated
npx invar-ts verify auth.flow.ts --assume fixEnabled=true --check-anchors
npx invar-ts verify auth.flow.ts --exclude 'login[role=admin]'
npx invar-ts check-anchors [--stamp]

# Machine-readable JSON or Markdown output, custom k-induction / Spacer timeout, or SMT-LIB2 export
npx invar-ts verify src/billing/payment.flow.ts --json
npx invar-ts verify --k-induction 4 --spacer-timeout 4000 --markdown
npx invar-ts verify --emit-smt ./smt-proofs

# Semantic invariant diff against git ref or two files
npx invar-ts diff main --markdown
npx invar-ts diff base.flow.ts head.flow.ts

# Install MCP config + bundled agent skill (Claude Code, Cursor, Codex, T3 Code)
npx invar-ts setup [claude|cursor|codex|t3|all] [--write] [--skill]

# Start stdio MCP server for coding agents
npx invar-ts mcp
```

## Trusting the Verifier

`invar-ts` cross-checks its own AST-to-Z3 translation three ways:
1. **Automatic Counterexample Replay** — Every `✗ VIOLATED` trace is re-executed through the real JavaScript runtime (`flow.stepUnchecked`), confirming zero false positives.
2. **Differential Semantics Fuzzing** — `tests/differential.test.ts` fuzzes 200 random states, derived fields, local `const` bindings, and multi-actor transitions to assert `JS runtime === Z3`.
3. **SMT-LIB2 Export (`--emit-smt`)** — Emits standalone `.smt2` files so independent solvers (CVC5, external Z3) can verify every `unsat` obligation directly.

## License

MIT
