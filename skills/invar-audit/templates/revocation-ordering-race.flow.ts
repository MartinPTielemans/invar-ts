import { defineFlow } from "invar-ts";

/**
 * Audit Template 5: Two-Step Revocation Ordering vs Concurrent Token Mint
 *
 * Models a session revocation / password reset handler that performs two
 * non-atomic writes (rotating `tokenVersion` and deleting all refresh tokens)
 * concurrently with a refresh handler that reads the refresh row and mints a JWT.
 *
 * When `deleteBeforeRotate === false`, Z3 catches the interleaving where a
 * concurrent refresh mints a valid post-revocation JWT before its refresh row
 * is deleted. Showcases bulk `applyRecords` (`where` / `all: true`).
 */
export const RevocationOrderingRaceAudit = defineFlow({
  name: "RevocationOrderingRaceAudit",
  states: ["active"],
  params: {
    deleteBeforeRotate: { type: "bool" },
  },
  records: {
    refreshTokens: {
      count: 2,
      initial: (i) => ({ userId: 0, alive: i === 0 }),
    },
  },
  actors: {
    refresher: {
      count: 1,
      initial: {
        stage: "idle" as "idle" | "rowChecked" | "userRead",
        seenVersion: 0,
        mintedVersion: 0,
      },
    },
  },
  initial: {
    status: "active" as const,
    tokenVersion: 1,
    revokeStage: "idle" as "idle" | "step1Done" | "done",
    revokedVersion: 0,
  },
  invariants: {
    revokedHolderHasNoLiveJwt: ({ s, actors }) =>
      s.revokeStage !== "done" || actors.refresher[0].mintedVersion < s.tokenVersion,
  },
  transitions: (t) => ({
    beginRefreshCheckRow: t.on({
      from: ["active"],
      actor: "refresher",
      guard: ({ actor, records }) => actor.stage === "idle" && records.refreshTokens[0].alive,
      apply: ({ s }) => s,
      applyActor: ({ actor }) => ({ ...actor, stage: "rowChecked" as "idle" | "rowChecked" | "userRead" }),
    }),

    refreshReadUserVersion: t.on({
      from: ["active"],
      actor: "refresher",
      guard: ({ actor }) => actor.stage === "rowChecked",
      apply: ({ s }) => s,
      applyActor: ({ actor, s }) => ({
        ...actor,
        stage: "userRead" as "idle" | "rowChecked" | "userRead",
        seenVersion: s.tokenVersion,
      }),
    }),

    refreshCasAndMintJwt: t.on({
      from: ["active"],
      actor: "refresher",
      guard: ({ actor, records }) => actor.stage === "userRead" && records.refreshTokens[0].alive,
      apply: ({ s }) => s,
      applyActor: ({ actor }) => ({
        ...actor,
        stage: "idle" as "idle" | "rowChecked" | "userRead",
        mintedVersion: actor.seenVersion,
      }),
    }),

    revokeStep1: t.on({
      from: ["active"],
      guard: ({ s }) => s.revokeStage === "idle",
      apply: ({ p, s }) =>
        p.deleteBeforeRotate
          ? { ...s, revokeStage: "step1Done" as "idle" | "step1Done" | "done" }
          : {
              ...s,
              tokenVersion: s.tokenVersion + 1,
              revokedVersion: s.tokenVersion + 1,
              revokeStage: "step1Done" as "idle" | "step1Done" | "done",
            },
      applyRecords: {
        refreshTokens: {
          where: ({ p, record }) => p.deleteBeforeRotate && record.userId === 0,
          update: ({ record }) => ({ ...record, alive: false }),
        },
      },
    }),

    revokeStep2: t.on({
      from: ["active"],
      guard: ({ s }) => s.revokeStage === "step1Done",
      apply: ({ p, s }) =>
        p.deleteBeforeRotate
          ? {
              ...s,
              tokenVersion: s.tokenVersion + 1,
              revokedVersion: s.tokenVersion + 1,
              revokeStage: "done" as "idle" | "step1Done" | "done",
            }
          : { ...s, revokeStage: "done" as "idle" | "step1Done" | "done" },
      applyRecords: {
        refreshTokens: {
          all: true,
          update: ({ record }) => ({ ...record, alive: false }),
        },
      },
    }),
  }),
});
