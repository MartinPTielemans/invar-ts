import { defineFlow } from "invar-ts";

/**
 * Concurrent capture race modeled after Medusa's Payment Module
 * (`medusajs/medusa`, payment-module.ts:813) WITHOUT `SELECT ... FOR UPDATE`.
 *
 * Two concurrent capture requests both read a stale `capturedAmount`, pass the
 * `seenCaptured + amount <= authorizedAmount` check, and commit — over-capturing
 * the payment.
 *
 * Worker stages: 0 = idle, 1 = readStaleTotal, 2 = committed
 */
export const MedusaConcurrentCaptureBuggy = defineFlow({
  name: "Medusa · Concurrent Capture (No Row Lock)",
  states: ["open"] as const,
  params: {
    authorizedAmount: { min: 1 },
  },
  actors: {
    worker: {
      count: 2,
      initial: {
        stage: 0,
        seenCaptured: 0,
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
    nonNegativeCaptured: ({ s }) => s.capturedAmount >= 0,
    plannedNonNegative: ({ actors }) => actors.worker.every((w) => w.plannedCapture >= 0),
  },
  transitions: (t) => ({
    readCapturedTotal: t.on({
      from: ["open"],
      actor: "worker",
      args: { amount: "int" },
      guard: ({ s, p, actor, args }) =>
        actor.stage === 0 && args.amount > 0 && s.capturedAmount + args.amount <= p.authorizedAmount,
      apply: ({ s }) => ({ ...s }),
      applyActor: ({ s, actor, args }) => ({
        ...actor,
        stage: 1,
        seenCaptured: s.capturedAmount,
        plannedCapture: args.amount,
      }),
    }),

    commitCapture: t.on({
      from: ["open"],
      actor: "worker",
      guard: ({ actor }) => actor.stage === 1,
      apply: ({ s, actor }) => ({
        ...s,
        capturedAmount: s.capturedAmount + actor.plannedCapture,
      }),
      applyActor: ({ actor }) => ({ ...actor, stage: 2 }),
    }),
  }),
});
