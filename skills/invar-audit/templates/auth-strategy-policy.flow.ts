import { defineFlow } from "invar-ts";

/**
 * Audit Template 1: Auth Strategy vs Route Policy Confusion
 *
 * Models an API where two credential strategies ("session" vs "scoped-token")
 * authenticate as the same user record, while self-management endpoints only
 * check `isAuthenticated` without restricting credential strategy or scopes.
 *
 * Toggle `p.restrictSelfRoutesToSession` (or add the guard) to compare buggy vs fixed.
 */
export const AuthStrategyPolicyAudit = defineFlow({
  name: "AuthStrategyPolicyAudit",
  states: ["active"],
  enums: {
    Role: ["member", "admin"],
    CredKind: ["session", "scoped-token"],
    Owner: ["victim", "attacker"],
  },
  params: {
    restrictSelfRoutesToSession: { type: "bool" },
  },
  records: {
    users: {
      count: 2,
      initial: (i) => ({
        role: (i === 0 ? "admin" : "member") as "member" | "admin",
        emailOwner: (i === 0 ? "victim" : "attacker") as "victim" | "attacker",
        hasFullAccess: i === 0,
      }),
    },
  },
  initial: {
    status: "active" as const,
    attackerEscalatedToAdmin: false,
  },
  invariants: {
    scopedTokenCannotTakeOverAdmin: ({ s }) => !s.attackerEscalatedToAdmin,
    adminEmailStaysWithVictim: ({ records }) => records.users[0].emailOwner === "victim",
  },
  transitions: (t) => ({
    updateOwnEmail: t.on({
      from: ["active"],
      args: {
        userId: { type: "index", record: "users" },
        cred: ["session", "scoped-token"] as const,
        newOwner: ["victim", "attacker"] as const,
      },
      // Attacker holds a leaked scoped-token for user 0 (not user 0's interactive session).
      // Bug: when restrictSelfRoutesToSession === false, scoped-token passes isAuthenticated.
      guard: ({ p, args }) =>
        (args.cred !== "session" || args.userId !== 0 || args.newOwner === "victim") &&
        (!p.restrictSelfRoutesToSession || args.cred === "session"),
      apply: ({ s }) => s,
      applyRecords: {
        users: {
          at: ({ args }) => args.userId,
          update: ({ record, args }) => ({ ...record, emailOwner: args.newOwner }),
        },
      },
    }),

    passwordResetTakeover: t.on({
      from: ["active"],
      args: { userId: { type: "index", record: "users" } },
      guard: ({ records, args }) =>
        records.users[args.userId].role === "admin" &&
        records.users[args.userId].emailOwner === "attacker",
      apply: ({ s }) => ({ ...s, attackerEscalatedToAdmin: true }),
    }),
  }),
});
