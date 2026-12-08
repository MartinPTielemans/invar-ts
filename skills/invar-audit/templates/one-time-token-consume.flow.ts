import { defineFlow } from "invar-ts";

/**
 * Starter audit template: Non-atomic one-time-token / OTP / magic-link consumption race.
 *
 * Pattern: A handler reads a one-time token row (SELECT), awaits validation / side effects,
 * and deletes the token in a separate statement (DELETE) without a transaction or atomic
 * `DELETE ... RETURNING`. Two concurrent requests can both pass the read check and execute
 * the single-use action twice.
 *
 * Run:
 *   npx invar-ts verify one-time-token-consume.flow.ts --assume fixEnabled=false --expect-violated
 *   npx invar-ts verify one-time-token-consume.flow.ts --assume fixEnabled=true
 */
export const OneTimeTokenConsumeAudit = defineFlow({
  name: "OneTimeTokenConsumeAudit",
  states: ["active"] as const,
  params: {
    fixEnabled: { type: "bool" },
  },
  actors: {
    req: {
      count: 2,
      initial: {
        stage: "idle" as "idle" | "validated",
      },
    },
  },
  initial: () => ({
    tokenExists: true,
    accepted: 0,
  }),
  invariants: {
    singleUse: ({ s }) => s.accepted <= 1,
  },
  transitions: (t) => ({
    // Step 1 (buggy): SELECT token without consuming; (fixed): atomic DELETE ... RETURNING
    checkAndConsume: t.on({
      from: "active",
      actor: "req",
      guard: ({ s, actor }) => actor.stage === "idle" && s.tokenExists,
      apply: ({ s, p }) => ({
        ...s,
        tokenExists: p.fixEnabled ? false : s.tokenExists,
      }),
      applyActor: ({ actor }) => ({
        ...actor,
        stage: "validated" as const,
      }),
    }),

    // Step 2: perform the privileged action and clean up token (non-atomic in buggy path)
    cleanupAndAct: t.on({
      from: "active",
      actor: "req",
      guard: ({ actor }) => actor.stage === "validated",
      apply: ({ s }) => ({
        ...s,
        tokenExists: false,
        accepted: s.accepted + 1,
      }),
      applyActor: ({ actor }) => ({
        ...actor,
        stage: "idle" as const,
      }),
    }),
  }),
});
