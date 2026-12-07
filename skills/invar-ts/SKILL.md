---
name: invar-ts
description: Formally verify TypeScript state machines, payment ledgers, auth/revocation flows, and concurrent lock/lease protocols with Z3 in ~2 ms, check PR semantic invariant diffs, export counterexample regression tests, and enforce runtime trace conformance against real code.
---

# Using `invar-ts`

Use `invar-ts` whenever you design, edit, or audit critical stateful logic in TypeScript:
- **Ledgers & billing**: balances, captures, refunds, quotas, credits, settlements.
- **Concurrency & locks**: row locks (`SELECT ... FOR UPDATE`), job leases, idempotency locks, multi-tab checkout, WAL read-then-write races.
- **Auth & access control**: pairing grants, token revocation, session renewal, role/scope transitions, approval gates.
- **Workflow & sync state machines**: retries, cancellations, handoffs, monotonic versions.

## Core Loop

1. **Model the protocol** in a `*.flow.ts` file using `defineFlow(...)` from `"invar-ts"`.
2. **Verify with Z3** using the `invar_verify` MCP tool (or `npx invar-ts verify`).
   - Fix every `✗ VIOLATED` invariant using the shortest Z3 counterexample trace and `repairHint`.
   - Fix every `⚠ DEAD TRANSITION` flagged by anti-vacuity (a transition whose guard is always false).
   - If an invariant is `! NOT INDUCTIVE`, add the missing strengthening invariant (or raise `kInduction`) — never weaken the target invariant.
3. **Export a regression test** for any bug you caught using `invar_generate_test` (or `npx invar-ts verify --emit-tests <dir>`).
4. **Bind the verified model to real code** in your unit/integration tests with `createConformanceTracker` or `assertTraceConforms` from `"invar-ts/test"` so production code cannot drift from the verified `.flow.ts` spec.
5. **Run semantic PR diff** before committing (`invar_diff` with `gitRef: "main"` or `npx invar-ts diff main`) to ensure no existing invariant was weakened or removed.

## Writing Clean `defineFlow(...)` Models

```ts
import { defineFlow } from "invar-ts";

export const MyFlow = defineFlow({
  name: "Domain · Flow Name",
  states: ["open", "closed"] as const,
  params: { limit: { min: 1 } },
  actors: { worker: { count: 2, initial: { holdingLock: false } } },
  initial: () => ({ status: "open" as "open" | "closed", total: 0 }),
  derived: {
    remaining: ({ s, p }) => p.limit - s.total,
  },
  invariants: {
    withinLimit: ({ s, p }) => s.total <= p.limit,
    atMostOneLock: ({ actors }) => actors.worker.filter((w) => w.holdingLock).length <= 1,
  },
  transitions: (t) => ({
    acquire: t.on({
      from: ["open"],
      actor: "worker",
      guard: ({ actor, others }) => !actor.holdingLock && others.every((o) => !o.holdingLock),
      apply: ({ s }) => s,
      applyActor: ({ actor }) => ({ ...actor, holdingLock: true }),
    }),
  }),
});
```

### Supported Modeling Subset
- **State, actor & record fields**: `status` (union of `states`), `number` (integers), `boolean`, and **string enums** (declared via `enums: { Role: ["member", "admin"] }`, `as "a" | "b"` union casts, `{ enum: ["a", "b"] }` params, or `args: { cred: ["session", "token"] as const }`).
- **Indexed `records` tables**: Fixed-size entity tables (`records: { users: { count: 2, initial: (i) => ({ ... }) } }`) with dynamic indexing (`records.users[args.userId].role`), bounded index args (`{ type: "index", record: "users" }`), and targeted updates (`applyRecords: { users: { at: ({ args }) => args.userId, update: ({ record }) => ({ ...record, ... }) } }`).
- **Expressions**: `+`, `-`, `*`, `<`, `<=`, `>`, `>=`, `===`, `!==`, `&&`, `||`, `!`, ternary `a ? b : c`, `Math.min`, `Math.max`, local `const` bindings.
- **Collections (`actors.*`, `records.*`, `others`)**: `.some(...)`, `.every(...)`, `.filter(...).length`, `.reduce((acc, item) => ..., init)`, `.length`, and both constant (`[0]`) and dynamic (`[args.id]`) indexing.
- **Two-phase races**: Model non-atomic read-check-write paths as separate transitions (`read...` then `commit...`) on a 2-actor group so Z3 automatically explores every interleaving.

## Binding Real Code to the Verified Model

```ts
import { createConformanceTracker } from "invar-ts/test";
import { MedusaPaymentLedger } from "./medusa-payment-ledger.flow";

const tracker = createConformanceTracker(MedusaPaymentLedger, {
  params: { authorizedAmount: 1000 },
  initialObserved: { status: "authorized", capturedAmount: 0, refundedAmount: 0 },
});

const row = await paymentService.capture(paymentId, 400);
tracker.record("capturePayment", {
  args: { amount: 400 },
  observed: { status: row.status, capturedAmount: row.captured_amount },
});
```

If real production code executes a forbidden transition or produces a state that disagrees with the verified `.flow.ts` model, `ConformanceError` fails the test with the exact field diff.
