import * as fs from "node:fs";
import * as path from "node:path";
import { runSetup, type SetupResult, type SetupTarget } from "./setup.js";

export interface FlowStarterTemplate {
  readonly id: string;
  readonly fileName: string;
  readonly title: string;
  readonly summary: string;
  readonly source: string;
}

export const STARTER_TEMPLATES: readonly FlowStarterTemplate[] = [
  {
    id: "payment-ledger",
    fileName: "payment-ledger.flow.ts",
    title: "Payment Capture & Refund Ledger",
    summary: "Proves captured <= authorized, refunded <= captured, and canceled orders never capture.",
    source: `import { defineFlow } from "invar-ts";

export const PaymentLedgerFlow = defineFlow({
  name: "Payment Ledger",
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
    nonNegativeAmounts: ({ s }) => s.capturedAmount >= 0 && s.refundedAmount >= 0,
    canceledNeverCaptured: ({ s }) =>
      s.status !== "canceled" || (s.capturedAmount === 0 && s.refundedAmount === 0),
  },
  transitions: (t) => ({
    capture: t.on({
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
    refund: t.on({
      from: ["authorized", "captured"],
      args: { amount: "int" },
      guard: ({ d, args }) => args.amount > 0 && args.amount <= d.refundable,
      apply: ({ s, args }) => ({
        ...s,
        refundedAmount: s.refundedAmount + args.amount,
      }),
    }),
    cancel: t.on({
      from: ["authorized"],
      to: "canceled",
      guard: ({ s }) => s.capturedAmount === 0 && s.refundedAmount === 0,
      apply: ({ s }) => ({ ...s }),
    }),
  }),
});
`,
  },
  {
    id: "org-membership",
    fileName: "org-membership.flow.ts",
    title: "Org Membership & Session Revocation",
    summary: "Proves removed org members cannot keep using existing sessions or mint org API keys.",
    source: `import { defineFlow } from "invar-ts";

export const OrgMembershipFlow = defineFlow({
  name: "Org Membership & Session Revocation",
  states: ["active"] as const,
  records: {
    members: {
      count: 2,
      initial: (i) => ({
        isMember: true,
        hasSession: i === 0,
        hasApiKey: false,
      }),
    },
  },
  initial: () => ({
    status: "active" as const,
    lastActorWasRemoved: false,
  }),
  invariants: {
    removedMemberNeverActs: ({ s }) => !s.lastActorWasRemoved,
    removedMemberHasNoActiveCredentials: ({ records }) =>
      records.members.every((m) => m.isMember || (!m.hasSession && !m.hasApiKey)),
  },
  transitions: (t) => ({
    signIn: t.on({
      from: "active",
      args: { uid: { type: "index", record: "members" } },
      guard: ({ records, args }) => records.members[args.uid].isMember,
      applyRecords: {
        members: {
          at: ({ args }) => args.uid,
          update: ({ record }) => ({ ...record, hasSession: true }),
        },
      },
    }),
    mintApiKey: t.on({
      from: "active",
      args: { uid: { type: "index", record: "members" } },
      guard: ({ records, args }) =>
        records.members[args.uid].isMember && records.members[args.uid].hasSession,
      applyRecords: {
        members: {
          at: ({ args }) => args.uid,
          update: ({ record }) => ({ ...record, hasApiKey: true }),
        },
      },
    }),
    accessOrgData: t.on({
      from: "active",
      args: { uid: { type: "index", record: "members" } },
      guard: ({ records, args }) => {
        const m = records.members[args.uid];
        return m.isMember && (m.hasSession || m.hasApiKey);
      },
      apply: ({ s, records, args }) => ({
        ...s,
        lastActorWasRemoved: !records.members[args.uid].isMember,
      }),
    }),
    removeMember: t.on({
      from: "active",
      args: { uid: { type: "index", record: "members" } },
      guard: ({ records, args }) => records.members[args.uid].isMember,
      applyRecords: {
        members: {
          at: ({ args }) => args.uid,
          update: ({ record }) => ({
            ...record,
            isMember: false,
            hasSession: false,
            hasApiKey: false,
          }),
        },
      },
    }),
  }),
});
`,
  },
  {
    id: "rbac-ceiling",
    fileName: "rbac-ceiling.flow.ts",
    title: "RBAC Delegation Privilege Ceiling",
    summary: "Proves delegated user managers can never assign a role higher than their own rank.",
    source: `import { defineFlow } from "invar-ts";

// Role rank: 1 = viewer, 2 = manager (can manage users), 3 = admin
export const RbacCeilingFlow = defineFlow({
  name: "RBAC Delegation Privilege Ceiling",
  states: ["active"] as const,
  records: {
    users: {
      count: 3,
      initial: (i) => ({
        roleRank: i === 0 ? 3 : i === 1 ? 2 : 1,
        escalatedByDelegate: false,
      }),
    },
  },
  initial: () => ({
    status: "active" as const,
  }),
  invariants: {
    noPrivilegeCeilingBypass: ({ records }) =>
      records.users.every((u) => !u.escalatedByDelegate),
    rankInBounds: ({ records }) =>
      records.users.every((u) => u.roleRank >= 1 && u.roleRank <= 3),
  },
  transitions: (t) => ({
    assignRole: t.on({
      from: "active",
      args: {
        actorId: { type: "index", record: "users" },
        targetId: { type: "index", record: "users" },
        newRank: { type: "int", min: 1, max: 3 },
      },
      guard: ({ records, args }) => {
        const actor = records.users[args.actorId];
        const target = records.users[args.targetId];
        return (
          actor.roleRank >= 2 &&
          args.actorId !== args.targetId &&
          args.newRank <= actor.roleRank &&
          target.roleRank <= actor.roleRank
        );
      },
      applyRecords: {
        users: {
          at: ({ args }) => args.targetId,
          update: ({ record, records, args }) => ({
            ...record,
            roleRank: args.newRank,
            escalatedByDelegate:
              record.escalatedByDelegate || args.newRank > records.users[args.actorId].roleRank,
          }),
        },
      },
    }),
  }),
});
`,
  },
  {
    id: "checkout-lock",
    fileName: "checkout-lock.flow.ts",
    title: "Concurrent Per-User Checkout Lock",
    summary: "Proves two racing browser tabs can never create duplicate live subscriptions.",
    source: `import { defineFlow } from "invar-ts";

// Actor stage: 0 = idle, 1 = ready, 2 = processingLockHeld, 3 = succeeded, 4 = failed
export const CheckoutLockFlow = defineFlow({
  name: "Concurrent Checkout Lock",
  states: ["open"] as const,
  actors: {
    tab: {
      count: 2,
      initial: {
        stage: 0,
        createdSub: false,
      },
    },
  },
  initial: () => ({
    status: "open" as const,
    liveSubscriptions: 0,
  }),
  invariants: {
    atMostOneLiveSub: ({ s }) => s.liveSubscriptions <= 1,
    atMostOneLockHolder: ({ actors }) =>
      actors.tab.filter((a) => a.stage === 2).length <= 1,
    nonNegativeSubs: ({ s }) => s.liveSubscriptions >= 0,
  },
  transitions: (t) => ({
    prepare: t.on({
      from: "open",
      actor: "tab",
      guard: ({ actor }) => actor.stage === 0 || actor.stage === 4,
      applyActor: ({ actor }) => ({ ...actor, stage: 1, createdSub: false }),
    }),
    acquireLock: t.on({
      from: "open",
      actor: "tab",
      guard: ({ actor, others }) =>
        actor.stage === 1 && others.every((o) => o.stage !== 2),
      applyActor: ({ actor }) => ({ ...actor, stage: 2 }),
    }),
    createSubscription: t.on({
      from: "open",
      actor: "tab",
      guard: ({ s, actor }) =>
        actor.stage === 2 && !actor.createdSub && s.liveSubscriptions === 0,
      apply: ({ s }) => ({ ...s, liveSubscriptions: s.liveSubscriptions + 1 }),
      applyActor: ({ actor }) => ({ ...actor, createdSub: true }),
    }),
    finishSuccess: t.on({
      from: "open",
      actor: "tab",
      guard: ({ actor }) => actor.stage === 2 && actor.createdSub,
      applyActor: ({ actor }) => ({ ...actor, stage: 3 }),
    }),
    finishFailure: t.on({
      from: "open",
      actor: "tab",
      guard: ({ actor }) => actor.stage === 2 && !actor.createdSub,
      applyActor: ({ actor }) => ({ ...actor, stage: 4 }),
    }),
    cancelSubscription: t.on({
      from: "open",
      guard: ({ s }) => s.liveSubscriptions > 0,
      apply: ({ s }) => ({ ...s, liveSubscriptions: s.liveSubscriptions - 1 }),
    }),
  }),
});
`,
  },
  {
    id: "oauth-state",
    fileName: "oauth-state.flow.ts",
    title: "Session-Bound OAuth Callback State",
    summary: "Proves OAuth callbacks can only link an identity to the session that initiated the nonce.",
    source: `import { defineFlow } from "invar-ts";

export const OAuthStateFlow = defineFlow({
  name: "Session-Bound OAuth State",
  states: ["ready"] as const,
  records: {
    users: {
      count: 2,
      initial: () => ({
        pendingNonceOwner: -1,
        linkedProviderOwner: -1,
      }),
    },
  },
  initial: () => ({
    status: "ready" as const,
    crossAccountLinkOccurred: false,
  }),
  invariants: {
    noCrossAccountLink: ({ s }) => !s.crossAccountLinkOccurred,
    linkedProviderMatchesOwner: ({ records }) =>
      records.users.every((u, idx) => u.linkedProviderOwner === -1 || u.linkedProviderOwner === idx),
  },
  transitions: (t) => ({
    startOAuth: t.on({
      from: "ready",
      args: { sessionUser: { type: "index", record: "users" } },
      applyRecords: {
        users: {
          at: ({ args }) => args.sessionUser,
          update: ({ record, args }) => ({
            ...record,
            pendingNonceOwner: args.sessionUser,
          }),
        },
      },
    }),
    completeCallback: t.on({
      from: "ready",
      args: {
        sessionUser: { type: "index", record: "users" },
        targetUser: { type: "index", record: "users" },
      },
      guard: ({ records, args }) =>
        records.users[args.targetUser].pendingNonceOwner === args.sessionUser &&
        args.sessionUser === args.targetUser,
      apply: ({ s, args }) => ({
        ...s,
        crossAccountLinkOccurred:
          s.crossAccountLinkOccurred || args.sessionUser !== args.targetUser,
      }),
      applyRecords: {
        users: {
          at: ({ args }) => args.targetUser,
          update: ({ record, args }) => ({
            ...record,
            pendingNonceOwner: -1,
            linkedProviderOwner: args.sessionUser,
          }),
        },
      },
    }),
  }),
});
`,
  },
  {
    id: "job-lease",
    fileName: "job-lease.flow.ts",
    title: "Worker Job Lease & Fencing Tokens",
    summary: "Proves monotonic lease epochs guarantee at-most-once completion across concurrent workers.",
    source: `import { defineFlow } from "invar-ts";

export const JobLeaseFlow = defineFlow({
  name: "Worker Job Lease",
  states: ["waiting", "active", "completed", "failed"] as const,
  params: {
    maxAttempts: { min: 1, max: 5 },
  },
  actors: {
    worker: {
      count: 2,
      initial: { holding: false, token: 0 },
    },
  },
  initial: () => ({
    status: "waiting" as "waiting" | "active" | "completed" | "failed",
    epoch: 0,
    attempts: 0,
    completedCount: 0,
  }),
  invariants: {
    completedAtMostOnce: ({ s }) => s.completedCount <= 1,
    attemptsWithinLimit: ({ s, p }) => s.attempts <= p.maxAttempts,
    atMostOneValidLeaseHolder: ({ s, actors }) =>
      actors.worker.filter((w) => w.holding && w.token === s.epoch && s.status === "active").length <= 1,
    nonNegativeCounters: ({ s }) => s.epoch >= 0 && s.attempts >= 0 && s.completedCount >= 0,
  },
  transitions: (t) => ({
    claim: t.on({
      from: ["waiting"],
      to: "active",
      actor: "worker",
      guard: ({ s, p, actor }) => !actor.holding && s.attempts < p.maxAttempts,
      apply: ({ s }) => ({ ...s, epoch: s.epoch + 1, attempts: s.attempts + 1 }),
      applyActor: ({ s }) => ({ holding: true, token: s.epoch + 1 }),
    }),
    stall: t.on({
      from: ["active"],
      to: "waiting",
      guard: ({ s, p }) => s.attempts < p.maxAttempts,
      apply: ({ s }) => ({ ...s, epoch: s.epoch + 1 }),
    }),
    complete: t.on({
      from: ["active"],
      to: "completed",
      actor: "worker",
      guard: ({ s, actor }) => actor.holding && actor.token === s.epoch,
      apply: ({ s }) => ({ ...s, completedCount: s.completedCount + 1 }),
      applyActor: () => ({ holding: false, token: 0 }),
    }),
    failFinal: t.on({
      from: ["active"],
      to: "failed",
      actor: "worker",
      guard: ({ s, p, actor }) =>
        actor.holding && actor.token === s.epoch && s.attempts >= p.maxAttempts,
      apply: ({ s }) => ({ ...s }),
      applyActor: () => ({ holding: false, token: 0 }),
    }),
  }),
});
`,
  },
  {
    id: "invite-flow",
    fileName: "invite-flow.flow.ts",
    title: "Email-Verified Invite Provisioning",
    summary: "Proves an invited privileged role is only granted after email ownership is verified.",
    source: `import { defineFlow } from "invar-ts";

export const InviteFlow = defineFlow({
  name: "Email-Verified Invite Provisioning",
  states: ["pending", "verified", "provisioned", "revoked"] as const,
  initial: () => ({
    status: "pending" as "pending" | "verified" | "provisioned" | "revoked",
    emailVerified: false,
    roleGranted: false,
  }),
  invariants: {
    roleRequiresVerifiedEmail: ({ s }) => !s.roleGranted || s.emailVerified,
    revokedNeverProvisioned: ({ s }) => s.status !== "revoked" || !s.roleGranted,
  },
  transitions: (t) => ({
    verifyEmailToken: t.on({
      from: ["pending"],
      to: "verified",
      apply: ({ s }) => ({ ...s, emailVerified: true }),
    }),
    provisionAccount: t.on({
      from: ["verified"],
      to: "provisioned",
      guard: ({ s }) => s.emailVerified,
      apply: ({ s }) => ({ ...s, roleGranted: true }),
    }),
    revokeInvite: t.on({
      from: ["pending", "verified"],
      to: "revoked",
      guard: ({ s }) => !s.roleGranted,
      apply: ({ s }) => ({ ...s }),
    }),
  }),
});
`,
  },
];

export const GITHUB_WORKFLOW_TEMPLATE = `name: Formal Invariants
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read
  pull-requests: write

jobs:
  invar:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - uses: MartinPTielemans/invar-ts@v0.7.0
        with:
          check-anchors: "true"
`;

export interface InitOptions {
  readonly cwd: string;
  readonly template?: string;
  readonly dir?: string;
  readonly ci?: boolean;
  readonly agent?: SetupTarget;
  readonly force?: boolean;
}

export interface InitFileAction {
  readonly kind: "flow" | "ci";
  readonly path: string;
  readonly status: "written" | "overwritten" | "skipped";
}

export interface InitResult {
  readonly template: string;
  readonly files: readonly InitFileAction[];
  readonly setup?: SetupResult;
}

export function getStarterTemplate(id: string): FlowStarterTemplate | undefined {
  return STARTER_TEMPLATES.find((t) => t.id === id);
}

export function runInit(options: InitOptions): InitResult {
  const templateId = options.template ?? "payment-ledger";
  const tpl = getStarterTemplate(templateId);
  if (!tpl) {
    const names = STARTER_TEMPLATES.map((t) => t.id).join(", ");
    throw new Error(`Unknown template "${templateId}". Available templates: ${names}`);
  }

  const flowDir = path.resolve(options.cwd, options.dir ?? "flows");
  const flowPath = path.join(flowDir, tpl.fileName);
  const files: InitFileAction[] = [];

  const writeFileSafe = (kind: "flow" | "ci", targetPath: string, content: string) => {
    const existed = fs.existsSync(targetPath);
    if (existed && !options.force) {
      files.push({ kind, path: targetPath, status: "skipped" });
      return;
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, content, "utf8");
    files.push({ kind, path: targetPath, status: existed ? "overwritten" : "written" });
  };

  writeFileSafe("flow", flowPath, tpl.source);

  if (options.ci) {
    const ciPath = path.resolve(options.cwd, ".github/workflows/invar.yml");
    writeFileSafe("ci", ciPath, GITHUB_WORKFLOW_TEMPLATE);
  }

  const setup = options.agent
    ? runSetup({ target: options.agent, write: true, cwd: options.cwd })
    : undefined;

  return { template: tpl.id, files, setup };
}
