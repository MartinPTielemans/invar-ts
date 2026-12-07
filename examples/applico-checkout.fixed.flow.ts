import { defineFlow } from "invar-ts";

/**
 * Fixed Stripe SetupIntent checkout with atomic per-user lock in `startProcessing`.
 * Z3 mathematically proves `atMostOneLiveStripeSub` across all interleavings of 2 tabs.
 */
export const ApplicoCheckoutFixed = defineFlow({
  name: "Applico · Checkout (Fixed Per-User Lock)",
  states: ["idle", "has_sub"] as const,
  actors: {
    session: {
      count: 2,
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
    atMostOneActiveOrSucceededSession: ({ actors }) =>
      actors.session.filter((a) => a.stage === 2 || a.stage === 3).length <= 1,
    createdOnlyWhenProcessingOrSucceeded: ({ actors }) =>
      actors.session.every((a) => !a.createdInStripe || a.stage === 2 || a.stage === 3),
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
    // FIX: reject if another session for this user is already processing or succeeded
    startProcessing: t.on({
      actor: "session",
      from: ["idle", "has_sub"],
      guard: ({ actor, others }) =>
        (actor.stage === 1 || actor.stage === 4) &&
        !others.some((o) => o.stage === 2 || o.stage === 3),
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
