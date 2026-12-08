# Neuro-Symbolic Stateful Auditing with `invar-ts` and Z3

Traditional static analyzers and unit tests struggle with multi-step business-logic bugs: authorization ceilings bypassed across sibling endpoints, stale credentials surviving member removal, OAuth/SSO account linking races, and concurrent read-modify-write overspends. Each individual line of code looks reasonable; the bug only appears when two handlers or two concurrent actors compose in an unexpected order.

`invar-ts` pairs **local code transcription** with **exhaustive Z3 SMT verification** in a Counterexample-Guided Abstraction Refinement (CEGAR) loop.

---

## Core Loop

1. **Scope a cohesive stateful boundary (2–8 handlers sharing state):**
   - Authentication & credential lifecycles (sessions, OAuth tokens, PATs, service accounts, impersonation, offboarding).
   - Authorization & role delegation (org/project/space RBAC, permission ceilings, invites, SSO domain routing).
   - Accounting, quotas & locks (payment captures/refunds, seat caps, one-time tokens, worker job leases).
2. **Transcribe real reads, guards, and writes into a single `*.flow.ts` model:**
   - Use `enums` for roles and credential types, `records` for multi-user / multi-tenant tables, and `actors` for concurrent requests.
   - Pin every flow and transition to exact source files/lines via `source: "src/path.ts#L10-L45"` so `invar check-anchors` detects drift as the codebase evolves.
   - Gate candidate remediations behind a single symbolic boolean parameter (`params: { fixEnabled: { type: "bool" } }`).
3. **Run Z3 (`invar verify`):**
   - With `--assume fixEnabled=false --expect-violated`, Z3 searches all symbolic inputs and actor interleavings for the shortest failing trace and replays it through the real JS runtime to eliminate model-vs-solver mismatches.
   - Use `--exclude 'transition[field=val]'` to suppress a first counterexample and uncover secondary attack paths in the same model without editing code.
   - Check anti-vacuity: every transition must be reachable from `init` so a broken guard cannot vacuously pass.
4. **Validate or refine every counterexample against source code:**
   - Map each step `1..k` in Z3's trace back to the exact middleware, service, and SQL/ORM query in the repository.
   - If an upstream middleware, DB unique constraint, or `SELECT ... FOR UPDATE` lock blocks step `k`, add that real guard to the model and re-run Z3 (the CEGAR refinement step).
   - If no upstream check blocks any step, the trace corresponds to a real reachable defect.
5. **Prove the minimal defensive fix:**
   - Run `invar verify model.flow.ts --assume fixEnabled=true --check-anchors`.
   - `invar-ts` layers four automatic proof engines: **widening interval bounds**, **Houdini fixed-point 1-induction**, **`k`-induction**, and **Z3 Spacer (CHC/PDR)**—closing unbounded proofs across all symbolic parameters and arbitrarily long traces without hand-written helper invariants.
6. **Lock the model to production code (`invar-ts/test`):**
   - Replay Z3 counterexamples directly against real TypeScript service adapters via `replayAgainstImpl(...)`.
   - Run deterministic seeded conformance fuzzing via `fuzzAgainstImpl(...)` and enforce `invar diff main` + `invar check-anchors` in CI so future PRs cannot weaken proven guarantees.

---

## Common Stateful Bug Patterns Caught by This Loop

| Pattern | Typical Invariant Violated | Why Tests Miss It |
|---|---|---|
| **Sibling-endpoint ceiling bypass** | Caller can never grant scopes exceeding their own on target resource | Role-set endpoint enforces ceiling; legacy or alternate upsert endpoint omits it |
| **Offboarding credential survival** | Removed/deactivated member cannot authenticate via any token class | Session middleware revokes cookies, while OAuth/MCP/PAT/API-key auth skips membership re-checks |
| **Cross-tenant / cross-project scope bleed** | Permissions on project/org A never authorize mutations on project/org B | Rule-flattening helpers strip resource conditions (`projectUuid`, `organizationUuid`) |
| **Impersonation boundary leakage** | Impersonating sessions cannot escalate permanently or mint persistent credentials | Guard applied to PAT routes, omitted on role-assignment or service-account routes |
| **Non-atomic read-modify-write races** | `captured <= authorized`, `redemptions <= 1`, `uses <= maxUses` | Single-actor unit tests pass; two interleaved actors read the same pre-write total |

---

## Responsible Auditing Standards

When applying `invar-ts` to third-party open-source software:
- Keep repository checkouts strictly read-only; write all `*.flow.ts` models outside the target tree.
- Perform hostile-maintainer triage against the project's threat model and `SECURITY.md` before drafting any private advisory.
- Follow coordinated private disclosure channels exclusively, and never publish unpatched vulnerability details.
