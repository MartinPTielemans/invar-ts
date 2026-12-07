import { defineFlow } from "invar-ts";

/**
 * Dogfood example modeled on Quits OSS's real invoice/receipt settlement ledger.
 * Uses `derived` fields (`available`, `payable`, `balanceDue`) and strict inferred `args`.
 * Proven by Z3 across ALL positive `invoiceTotal` and `receiptGross` values.
 */
export const QuitsSettlementFlow = defineFlow({
  name: "Quits · Settlement Ledger",
  states: ["sent", "paid", "credited"] as const,
  params: {
    invoiceTotal: { min: 1 },
    receiptGross: { min: 1 },
  },
  initial: {
    status: "sent" as "sent" | "paid" | "credited",
    amountPaid: 0,
    amountCredited: 0,
    receiptAllocated: 0,
    receiptRefunded: 0,
    receiptReversed: false as boolean,
  },
  derived: {
    available: ({ s, p }) =>
      s.receiptReversed ? 0 : p.receiptGross - s.receiptAllocated - s.receiptRefunded,
    payable: ({ s, p }) => Math.max(p.invoiceTotal - s.amountCredited, 0),
    balanceDue: ({ s, p }) =>
      Math.max(Math.max(p.invoiceTotal - s.amountCredited, 0) - s.amountPaid, 0),
  },
  invariants: {
    receiptConservation: ({ s, p }) =>
      s.receiptAllocated + s.receiptRefunded <= p.receiptGross,
    availableNeverNegative: ({ d }) => d.available >= 0,
    reversedReceiptEmpty: ({ s }) =>
      !s.receiptReversed || (s.receiptAllocated === 0 && s.receiptRefunded === 0),
    creditWithinInvoiceTotal: ({ s, p }) => s.amountCredited <= p.invoiceTotal,
    receiptAllocatedSubsetOfPaid: ({ s }) => s.receiptAllocated <= s.amountPaid,
    nonNegativeLedger: ({ s }) =>
      s.amountPaid >= 0 &&
      s.amountCredited >= 0 &&
      s.receiptAllocated >= 0 &&
      s.receiptRefunded >= 0,
  },
  transitions: (t) => ({
    allocateReceipt: t.on({
      from: ["sent", "paid"],
      args: { amount: "int" },
      guard: ({ s, d, args }) =>
        !s.receiptReversed &&
        args.amount > 0 &&
        args.amount <= d.available &&
        args.amount <= d.balanceDue,
      apply: ({ s, d, args }) => {
        const nextPaid = s.amountPaid + args.amount;
        return {
          ...s,
          receiptAllocated: s.receiptAllocated + args.amount,
          amountPaid: nextPaid,
          status: d.payable > 0 && nextPaid >= d.payable ? "paid" : s.status,
        };
      },
    }),

    issueCreditNote: t.on({
      from: ["sent", "paid"],
      args: { amount: "int" },
      guard: ({ s, d, p, args }) =>
        args.amount > 0 &&
        args.amount <= p.invoiceTotal - s.amountCredited &&
        !(args.amount > d.balanceDue && s.receiptAllocated > 0),
      apply: ({ s, p, args }) => {
        const nextCredited = s.amountCredited + args.amount;
        const nextPayable = Math.max(p.invoiceTotal - nextCredited, 0);
        return {
          ...s,
          amountCredited: nextCredited,
          status:
            nextCredited >= p.invoiceTotal
              ? "credited"
              : nextPayable > 0 && s.amountPaid >= nextPayable
                ? "paid"
                : "sent",
        };
      },
    }),

    refundReceipt: t.on({
      from: ["sent", "paid", "credited"],
      args: { amount: "int" },
      guard: ({ s, d, args }) =>
        !s.receiptReversed && args.amount > 0 && args.amount <= d.available,
      apply: ({ s, args }) => ({
        ...s,
        receiptRefunded: s.receiptRefunded + args.amount,
      }),
    }),

    reverseAllocation: t.on({
      from: ["sent", "paid", "credited"],
      args: { amount: "int" },
      guard: ({ s, args }) =>
        !s.receiptReversed &&
        args.amount > 0 &&
        args.amount <= s.receiptAllocated &&
        args.amount <= s.amountPaid,
      apply: ({ s, d, p, args }) => {
        const nextPaid = s.amountPaid - args.amount;
        return {
          ...s,
          receiptAllocated: s.receiptAllocated - args.amount,
          amountPaid: nextPaid,
          status:
            s.amountCredited >= p.invoiceTotal
              ? "credited"
              : d.payable > 0 && nextPaid >= d.payable
                ? "paid"
                : "sent",
        };
      },
    }),

    reverseReceipt: t.on({
      from: ["sent", "paid", "credited"],
      guard: ({ s }) =>
        !s.receiptReversed && s.receiptAllocated === 0 && s.receiptRefunded === 0,
      apply: ({ s }) => ({ ...s, receiptReversed: true }),
    }),
  }),
});
