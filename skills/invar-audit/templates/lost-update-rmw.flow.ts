import { defineFlow } from "invar-ts";

/**
 * Audit Template 2: Non-Atomic Read-Modify-Write Lost Update
 *
 * Models concurrent session refresh / login handlers that read a full user row,
 * await slow work (e.g. password hashing), and write the whole row back without
 * optimistic concurrency control (version / CAS).
 *
 * Z3 finds the interleaving where an in-flight refresh overwrites a concurrent
 * password reset or session revocation.
 */
export const LostUpdateRmwAudit = defineFlow({
  name: "LostUpdateRmwAudit",
  states: ["active"],
  params: {
    useOptimisticLock: { type: "bool" },
  },
  records: {
    accounts: {
      count: 1,
      initial: {
        version: 1,
        passwordRev: 1,
        revoked: false,
        activeSessions: 1,
      },
    },
  },
  actors: {
    req: {
      count: 2,
      initial: {
        stage: "idle" as "idle" | "loaded",
        seenVersion: 0,
        seenPasswordRev: 0,
        seenRevoked: false,
      },
    },
  },
  initial: {
    status: "active" as const,
    latestPasswordRev: 1,
    wasRevoked: false,
  },
  invariants: {
    passwordResetNeverRolledBack: ({ s, records }) => records.accounts[0].passwordRev >= s.latestPasswordRev,
    revocationNeverRolledBack: ({ s, records }) => !s.wasRevoked || records.accounts[0].revoked,
  },
  transitions: (t) => ({
    beginRefresh: t.on({
      from: ["active"],
      actor: "req",
      guard: ({ actor }) => actor.stage === "idle",
      apply: ({ s }) => s,
      applyActor: ({ records }) => ({
        stage: "loaded" as "idle" | "loaded",
        seenVersion: records.accounts[0].version,
        seenPasswordRev: records.accounts[0].passwordRev,
        seenRevoked: records.accounts[0].revoked,
      }),
    }),

    commitRefreshFullRowWrite: t.on({
      from: ["active"],
      actor: "req",
      guard: ({ p, actor, records }) =>
        actor.stage === "loaded" &&
        (!p.useOptimisticLock || actor.seenVersion === records.accounts[0].version),
      apply: ({ s }) => s,
      applyActor: ({ actor }) => ({ ...actor, stage: "idle" as "idle" | "loaded" }),
      applyRecords: {
        accounts: {
          at: () => 0,
          update: ({ record, actor }) => ({
            ...record,
            version: record.version + 1,
            passwordRev: actor.seenPasswordRev,
            revoked: actor.seenRevoked,
            activeSessions: record.activeSessions + 1,
          }),
        },
      },
    }),

    resetPasswordAndRevoke: t.on({
      from: ["active"],
      guard: ({ s }) => !s.wasRevoked,
      apply: ({ s }) => ({ ...s, latestPasswordRev: s.latestPasswordRev + 1, wasRevoked: true }),
      applyRecords: {
        accounts: {
          at: () => 0,
          update: ({ record }) => ({
            ...record,
            version: record.version + 1,
            passwordRev: record.passwordRev + 1,
            revoked: true,
            activeSessions: 0,
          }),
        },
      },
    }),
  }),
});
