import { defineFlow } from "invar-ts";

/**
 * Fixed concurrent capture flow modeled after Medusa's Payment Module
 * (`medusajs/medusa`, payment-module.ts:832) WITH `SELECT ... FOR UPDATE`.
 *
 * Only one worker holds the payment row lock at a time (`stage === 1`), so
 * read-check-write executes as a critical section and over-capture is impossible.
 */
export const MedusaConcurrentCaptureFixed = defineFlow({
  name: "Medusa · Concurrent Capture (FOR UPDATE Lock)",
  states: ["open"] as const,
  params: {
    authorizedAmount: { min: 1 },
  },
  actors: {
    worker: {
      count: 2,
      initial: {
        stage: 0,
        plannedCapture: 0,
      },
    },
  },
  initial: () => ({
    status: "open" as const,
    capturedAmount: 0,
  }),
  invariants: {
    capturedWithinAuthorized: ({ s, p }) => s.capturedAmount <= p.authorizedAmount,
    atMostOneLockHolder: ({ actors }) =>
      actors.worker.filter((w) => w.stage === 1).length <= 1,
    plannedWithinRemaining: ({ s, p, actors }) =>
      actors.worker.every(
        (w) => w.stage !== 1 || (w.plannedCapture > 0 && s.capturedAmount + w.plannedCapture <= p.authorizedAmount),
      ),
    nonNegativeCaptured: ({ s }) => s.capturedAmount >= 0,
  },
  transitions: (t) => ({
    lockAndValidateCapture: t.on({
      from: ["open"],
      actor: "worker",
      args: { amount: "int" },
      // `FOR UPDATE`: no other worker may hold stage === 1 simultaneously
      guard: ({ s, p, actor, others, args }) =>
        actor.stage === 0 &&
        others.every((o) => o.stage !== 1) &&
        args.amount > 0 &&
        s.capturedAmount + args.amount <= p.authorizedAmount,
      apply: ({ s }) => ({ ...s }),
      applyActor: ({ actor, args }) => ({
        ...actor,
        stage: 1,
        plannedCapture: args.amount,
      }),
    }),

    commitCaptureAndUnlock: t.on({
      from: ["open"],
      actor: "worker",
      guard: ({ actor }) => actor.stage === 1,
      apply: ({ s, actor }) => ({
        ...s,
        capturedAmount: s.capturedAmount + actor.plannedCapture,
      }),
      applyActor: ({ actor }) => ({ ...actor, stage: 2, plannedCapture: 0 }),
    }),
  }),
});
