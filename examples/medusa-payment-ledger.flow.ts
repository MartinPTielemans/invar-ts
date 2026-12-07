import { defineFlow } from "invar-ts";

/**
 * Payment capture, refund, and cancellation invariants modeled after
 * Medusa's Payment Module (`medusajs/medusa`, payment-module.ts).
 */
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
    nonNegativeAmounts: ({ s }) => s.capturedAmount >= 0 && s.refundedAmount >= 0,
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
      apply: ({ s, args }) => ({
        ...s,
        refundedAmount: s.refundedAmount + args.amount,
      }),
    }),

    cancelPayment: t.on({
      from: ["authorized"],
      to: "canceled",
      guard: ({ s }) => s.capturedAmount === 0 && s.refundedAmount === 0,
      apply: ({ s }) => ({ ...s }),
    }),
  }),
});
