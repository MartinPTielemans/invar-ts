import { defineFlow } from "invar-ts";

/**
 * Multi-tab Stripe SetupIntent race condition (dogfooded from real subscription checkout).
 * Z3 automatically interleaves `session#0` and `session#1` and finds the exact 6-step
 * double-subscription counterexample.
 */
export const ApplicoCheckoutBuggy = defineFlow({
  name: "Applico · Checkout (Multi-Tab Race)",
  states: ["idle", "has_sub"] as const,
  actors: {
    session: {
      count: 2,
      // stage: 0=none, 1=setupCreated, 2=processing, 3=succeeded, 4=failed
      initial: { stage: 0, createdInStripe: false as boolean },
    },
  },
  initial: {
    status: "idle" as "idle" | "has_sub",
    localSubStatus: 0,
    stripeLiveSubs: 0,
  },
  invariants: {
    atMostOneLiveStripeSub: ({ s }) => s.stripeLiveSubs <= 1,
    subsMatchCreatedCount: ({ s, actors }) =>
      s.stripeLiveSubs === actors.session.filter((a) => a.createdInStripe).length,
    nonNegativeSubs: ({ s }) => s.stripeLiveSubs >= 0,
  },
  transitions: (t) => ({
    createSetup: t.on({
      actor: "session",
      from: ["idle", "has_sub"],
      guard: ({ s, actor }) =>
        actor.stage === 0 && s.localSubStatus !== 1 && s.localSubStatus !== 2,
      apply: ({ s }) => ({ ...s }),
      applyActor: ({ actor }) => ({ ...actor, stage: 1 }),
    }),
    // BUG: locks per setupIntentId only — no per-user lock across sessions!
    startProcessing: t.on({
      actor: "session",
      from: ["idle", "has_sub"],
      guard: ({ actor }) => actor.stage === 1 || actor.stage === 4,
      apply: ({ s }) => ({ ...s }),
      applyActor: ({ actor }) => ({ ...actor, stage: 2 }),
    }),
    stripeCreateSub: t.on({
      actor: "session",
      from: ["idle", "has_sub"],
      to: "has_sub",
      guard: ({ s, actor }) =>
        actor.stage === 2 &&
        !actor.createdInStripe &&
        s.localSubStatus !== 1 &&
        s.localSubStatus !== 2,
      apply: ({ s }) => ({ ...s, stripeLiveSubs: s.stripeLiveSubs + 1 }),
      applyActor: ({ actor }) => ({ ...actor, createdInStripe: true }),
    }),
    completeSucceeded: t.on({
      actor: "session",
      from: ["has_sub"],
      guard: ({ actor }) => actor.stage === 2 && actor.createdInStripe,
      apply: ({ s }) => ({ ...s }),
      applyActor: ({ actor }) => ({ ...actor, stage: 3 }),
    }),
    markFailed: t.on({
      actor: "session",
      from: ["idle", "has_sub"],
      guard: ({ actor }) => actor.stage === 2 && !actor.createdInStripe,
      apply: ({ s }) => ({ ...s }),
      applyActor: ({ actor }) => ({ ...actor, stage: 4 }),
    }),
    webhookSyncActive: t.on({
      from: ["has_sub"],
      guard: ({ s }) => s.stripeLiveSubs > 0 && s.localSubStatus === 0,
      apply: ({ s }) => ({ ...s, localSubStatus: 1 }),
    }),
  }),
});
