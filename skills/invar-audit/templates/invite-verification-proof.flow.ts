import { defineFlow } from "invar-ts";

const hasMailboxProof = (caller: string, mailboxOwner: string, hasToken: boolean) =>
  caller === mailboxOwner && hasToken;

/**
 * Audit Template 6: Invitation Status Mistaken for Mailbox Ownership Proof
 *
 * Models a sign-up / invitation pipeline where an API-created or pre-accepted
 * invitation causes password sign-up to mark an account `verified: true` and
 * provision the invited role without proving control of the mailbox.
 *
 * Run `invar verify invite-verification-proof.flow.ts` to catch the bug, and
 * `invar verify invite-verification-proof.flow.ts --assume requireMailboxProof=true`
 * to prove the fix with the exact same file!
 */
export const InviteVerificationProofAudit = defineFlow({
  name: "InviteVerificationProofAudit",
  states: ["active"],
  params: {
    requireMailboxProof: { type: "bool" },
  },
  records: {
    mailboxes: {
      count: 2,
      initial: (i) => ({
        owner: (i === 0 ? "victim" : "attacker") as "victim" | "attacker",
        inviteStatus: "none" as "none" | "pending" | "accepted",
        invitedRole: "none" as "none" | "member" | "admin",
        accountHolder: "none" as "none" | "victim" | "attacker",
        accountVerified: false,
        grantedRole: "none" as "none" | "member" | "admin",
      }),
    },
  },
  initial: { status: "active" as const },
  invariants: {
    attackerNeverGetsVictimAdminRole: ({ records }) =>
      records.mailboxes[0].accountHolder !== "attacker" || records.mailboxes[0].grantedRole !== "admin",
    verifiedVictimAccountBelongsToVictim: ({ records }) =>
      !records.mailboxes[0].accountVerified || records.mailboxes[0].accountHolder === "victim",
  },
  transitions: (t) => ({
    sendApiInvite: t.on({
      from: ["active"],
      args: {
        boxId: { type: "index", record: "mailboxes" },
        role: ["member", "admin"] as const,
      },
      guard: ({ records, args }) => records.mailboxes[args.boxId].inviteStatus === "none",
      applyRecords: {
        mailboxes: {
          at: ({ args }) => args.boxId,
          update: ({ record, args }) => ({
            ...record,
            inviteStatus: "accepted" as "none" | "pending" | "accepted",
            invitedRole: args.role,
          }),
        },
      },
    }),

    passwordSignUp: t.on({
      from: ["active"],
      args: {
        boxId: { type: "index", record: "mailboxes" },
        caller: ["victim", "attacker"] as const,
        hasEmailOtp: { type: "bool" },
      },
      // Attacker never possesses a valid email OTP for the victim's mailbox
      guard: ({ records, args }) =>
        records.mailboxes[args.boxId].accountHolder === "none" &&
        (args.caller === records.mailboxes[args.boxId].owner || !args.hasEmailOtp),
      applyRecords: {
        mailboxes: {
          at: ({ args }) => args.boxId,
          update: ({ p, record, args }) => {
            const verified = p.requireMailboxProof
              ? hasMailboxProof(args.caller, record.owner, args.hasEmailOtp)
              : record.inviteStatus === "accepted" || hasMailboxProof(args.caller, record.owner, args.hasEmailOtp);
            const granted = verified && record.inviteStatus === "accepted" ? record.invitedRole : "none";
            return {
              ...record,
              accountHolder: args.caller,
              accountVerified: verified,
              grantedRole: granted as "none" | "member" | "admin",
            };
          },
        },
      },
    }),
  }),
});
