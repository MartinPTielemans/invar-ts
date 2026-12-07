import { defineFlow } from "invar-ts";

/**
 * Audit Template 4: Checkout Completion vs Payment Session Amount & Capture Race
 *
 * Models a checkout pipeline where cart items can change after payment session
 * creation, or webhooks can confirm payment on "approved" before actual "captured"
 * funds settle.
 */
export const CheckoutCaptureLedgerAudit = defineFlow({
  name: "CheckoutCaptureLedgerAudit",
  states: ["open", "completed"],
  params: {
    cartInitialTotal: { min: 100, max: 10000 },
    validateSessionMatchesCart: { type: "bool" },
    requireCapturedNotApproved: { type: "bool" },
  },
  initial: (p) => ({
    status: "open" as const,
    cartTotal: p.cartInitialTotal,
    sessionAmount: p.cartInitialTotal,
    paymentStatus: "pending" as "pending" | "approved" | "captured",
    capturedTotal: 0,
  }),
  invariants: {
    completedOrderIsFullyPaid: ({ s }) => s.status !== "completed" || s.capturedTotal >= s.cartTotal,
    capturedNeverExceedsSession: ({ s }) => s.capturedTotal <= s.sessionAmount,
  },
  transitions: (t) => ({
    addCartItem: t.on({
      from: ["open"],
      args: { delta: { type: "int", min: 1, max: 5000 } },
      apply: ({ s, args }) => ({ ...s, cartTotal: s.cartTotal + args.delta }),
    }),

    approvePayment: t.on({
      from: ["open"],
      guard: ({ s }) => s.paymentStatus === "pending",
      apply: ({ s }) => ({ ...s, paymentStatus: "approved" as "pending" | "approved" | "captured" }),
    }),

    capturePayment: t.on({
      from: ["open"],
      guard: ({ s }) => s.paymentStatus === "approved",
      apply: ({ s }) => ({
        ...s,
        paymentStatus: "captured" as "pending" | "approved" | "captured",
        capturedTotal: s.sessionAmount,
      }),
    }),

    completeCheckout: t.on({
      from: ["open"],
      to: "completed",
      guard: ({ p, s }) =>
        (p.requireCapturedNotApproved
          ? s.paymentStatus === "captured"
          : s.paymentStatus === "approved" || s.paymentStatus === "captured") &&
        (!p.validateSessionMatchesCart || s.sessionAmount >= s.cartTotal),
      apply: ({ s }) => s,
    }),
  }),
});
