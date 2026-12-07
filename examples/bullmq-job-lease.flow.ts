import { defineFlow } from "invar-ts";

/**
 * Job lock-token lease & bounded retry invariants modeled after BullMQ's
 * worker lease protocol (`taskforcesh/bullmq`).
 *
 * Two workers compete to claim a queued job using monotonic lock tokens.
 * A stalled worker with an older token can no longer mark the job completed
 * after another worker re-claims it with a higher token.
 */
export const BullMqJobLease = defineFlow({
  name: "BullMQ · Worker Job Lease",
  states: ["waiting", "active", "completed", "failed"] as const,
  params: {
    maxAttempts: { min: 1 },
  },
  actors: {
    worker: {
      count: 2,
      initial: {
        holding: false,
        token: 0,
      },
    },
  },
  initial: () => ({
    status: "waiting" as "waiting" | "active" | "completed" | "failed",
    attempts: 0,
    currentToken: 0,
    completions: 0,
  }),
  invariants: {
    completedAtMostOnce: ({ s }) => s.completions <= 1,
    attemptsWithinLimit: ({ s, p }) => s.attempts <= p.maxAttempts,
    atMostOneValidLeaseHolder: ({ s, actors }) =>
      actors.worker.filter((w) => w.holding && w.token === s.currentToken).length <= 1,
    completedHasExactCount: ({ s }) =>
      (s.status === "completed") === (s.completions === 1),
    nonNegativeCounters: ({ s }) => s.attempts >= 0 && s.currentToken >= 0 && s.completions >= 0,
  },
  transitions: (t) => ({
    claimJob: t.on({
      from: ["waiting"],
      to: "active",
      actor: "worker",
      guard: ({ s, p, actor }) => !actor.holding && s.attempts < p.maxAttempts,
      apply: ({ s }) => ({
        ...s,
        attempts: s.attempts + 1,
        currentToken: s.currentToken + 1,
      }),
      applyActor: ({ s, actor }) => ({
        ...actor,
        holding: true,
        token: s.currentToken + 1,
      }),
    }),

    completeJob: t.on({
      from: ["active"],
      to: "completed",
      actor: "worker",
      guard: ({ s, actor }) => actor.holding && actor.token === s.currentToken,
      apply: ({ s }) => ({
        ...s,
        completions: s.completions + 1,
      }),
      applyActor: ({ actor }) => ({ ...actor, holding: false }),
    }),

    stallAndRequeue: t.on({
      from: ["active"],
      to: "waiting",
      guard: ({ s, p }) => s.attempts < p.maxAttempts,
      apply: ({ s }) => ({
        ...s,
        currentToken: s.currentToken + 1,
      }),
    }),

    failPermanently: t.on({
      from: ["active"],
      to: "failed",
      guard: ({ s, p }) => s.attempts >= p.maxAttempts,
      apply: ({ s }) => ({
        ...s,
        currentToken: s.currentToken + 1,
      }),
    }),
  }),
});
