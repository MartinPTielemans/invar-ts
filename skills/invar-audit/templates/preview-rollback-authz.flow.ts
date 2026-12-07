import { defineFlow } from "invar-ts";

/**
 * Audit Template 3: Elevated Preview Mutation Before Permission Check
 *
 * Models a transactional draft/version preview endpoint that applies an
 * unvalidated delta using an elevated service inside a transaction, then
 * evaluates row-level read permissions against the mutated row before rolling back.
 *
 * Z3 catches how a user can rewrite the policy-checked field (e.g. `visibility`
 * or `tenant`) inside the preview delta to bypass row-level read permissions.
 */
export const PreviewRollbackAuthzAudit = defineFlow({
  name: "PreviewRollbackAuthzAudit",
  states: ["idle", "inTx"],
  params: {
    checkAuthBeforeApplyingDelta: { type: "bool" },
  },
  records: {
    items: {
      count: 2,
      initial: (i) => ({
        visibility: (i === 0 ? "private" : "public") as "private" | "public",
        secretRevealed: false,
      }),
    },
  },
  initial: {
    status: "idle" as const,
    activeItemId: 0,
    origVisibility: "private" as "private" | "public",
    canReadOriginal: false,
    leakedPrivateItem: false,
  },
  invariants: {
    privateItemsNeverLeaked: ({ s }) => !s.leakedPrivateItem,
  },
  transitions: (t) => ({
    beginPreviewWithDelta: t.on({
      from: ["idle"],
      to: "inTx",
      args: {
        itemId: { type: "index", record: "items" },
        deltaVisibility: ["private", "public"] as const,
      },
      // Fix: check permission on the original persisted row BEFORE applying the preview delta.
      guard: ({ p, records, args }) =>
        !p.checkAuthBeforeApplyingDelta || records.items[args.itemId].visibility === "public",
      apply: ({ s, records, args }) => ({
        ...s,
        activeItemId: args.itemId,
        origVisibility: records.items[args.itemId].visibility,
        canReadOriginal: records.items[args.itemId].visibility === "public",
      }),
      applyRecords: {
        items: {
          at: ({ args }) => args.itemId,
          update: ({ record, args }) => ({ ...record, visibility: args.deltaVisibility }),
        },
      },
    }),

    readMutatedAndRollback: t.on({
      from: ["inTx"],
      to: "idle",
      // Evaluates read policy against the delta-mutated row inside the transaction
      guard: ({ s, records }) => records.items[s.activeItemId].visibility === "public",
      apply: ({ s }) => ({
        ...s,
        leakedPrivateItem: s.leakedPrivateItem || !s.canReadOriginal,
      }),
      applyRecords: {
        items: {
          at: ({ s }) => s.activeItemId,
          update: ({ record, s }) => ({ ...record, visibility: s.origVisibility }),
        },
      },
    }),
  }),
});
