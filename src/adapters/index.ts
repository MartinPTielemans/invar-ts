/**
 * Adapter registry & auto-detection.
 *
 * Honest no-adapter posture: there is no generic "TypeScript fallback" store adapter. When no
 * store adapter matches, extraction reports `0 writes discovered (no store adapter matched)`.
 */

import ts from "typescript";
import type { ExternalEffect, ExternalKind } from "../ir/facts.js";
import type { InvarConfig } from "../ir/rules.js";
import { dottedName, objectProp, unwrapExpr } from "../extract/ast.js";
import { convexAdapter } from "./convex.js";
import { DEFAULT_ENTRYPOINT_RECOGNIZERS } from "./entrypoints.js";
import { prismaAdapter } from "./prisma.js";
import { rawSqlAdapter } from "./raw-sql.js";
import { drizzleAdapter, knexAdapter, kyselyAdapter } from "./sql-builder.js";
import { supabaseAdapter } from "./supabase.js";
import { defineMatcher, type DataAdapter, type DetectContext, type DialectName, type EntrypointRecognizer, type OpContext, type RecognizedOp } from "./types.js";

export * from "./types.js";
export { convexAdapter, convexIdEntity } from "./convex.js";
export { prismaAdapter, parsePrismaSchema, loadPrismaSchema, prismaWhere } from "./prisma.js";
export { rawSqlAdapter, parseSql, sqlToOps, recognizeSqlArg } from "./raw-sql.js";
export { drizzleAdapter, kyselyAdapter, knexAdapter, parsePredicate, triplePredicate, objectEqualities, schemaPredicate } from "./sql-builder.js";
export { supabaseAdapter, supabaseAuthModel } from "./supabase.js";
export {
  DEFAULT_ENTRYPOINT_RECOGNIZERS,
  convexRecognizer,
  convexModuleOf,
  httpRouterRecognizer,
  nextjsRecognizer,
  recognizeEntrypoint,
  tanstackStartRecognizer,
  trpcRecognizer,
  workersRecognizer,
} from "./entrypoints.js";

// ───────────────────────────── Built-in externals ─────────────────────────────

const STRIPE_WRITE = /^(create|update|del|delete|cancel|capture|confirm|refund|pay|send|finalizeInvoice|voidInvoice|attach|detach|markUncollectible|approve|reject|close|expire|release|apply|resume|pause)$/;
const STRIPE_READ = /^(retrieve|list|search|constructEvent|constructEventAsync|retrieveUpcoming|listLineItems)$/;

function fetchEffect(init: ts.Expression | undefined, ctx: OpContext): ExternalEffect {
  if (!init) return "read";
  const method = objectProp(ctx.checker, init, "method");
  if (!method) return "read";
  const m = ctx.constString(method)?.toUpperCase();
  if (!m) return "unknown";
  return m === "GET" || m === "HEAD" || m === "OPTIONS" ? "read" : "write";
}

function external(kind: ExternalKind, effect: ExternalEffect, label: string): RecognizedOp {
  return { kind: "external", externalKind: kind, effect, label };
}

/**
 * Built-in External recognizer (always on, runs after store adapters): `fetch`, Stripe, email
 * providers, object storage (R2/S3/KV), queues. Calls into analyzed local helpers are left to
 * helper summaries (their bodies are analyzed instead).
 */
export const externalsAdapter: DataAdapter = {
  name: "externals",
  detect: () => true,
  recognize(chain, call, ctx) {
    if (ctx.resolvesToAnalyzedFunction(call)) return undefined;
    const rootName = dottedName(chain.root) ?? "";
    const rootLast = rootName.split(".").pop() ?? "";
    const links = chain.links;
    const last = links[links.length - 1];
    const lastCall = [...links].reverse().find((l) => l.args);
    // fetch(url, init) / fetcher(url, init) / globalThis.fetch(...)
    if (chain.rootCall && links.length <= 3 && (/^(fetch|fetcher|ofetch|\$fetch|got|ky|undici\.request)$/i.test(rootLast) || /typeof fetch/.test(ctx.typeText(chain.root)))) {
      const init = chain.rootCall.args[1];
      return external("http", fetchEffect(init, ctx), `fetch ${chain.rootCall.args[0] ? chain.rootCall.args[0].getText().slice(0, 60) : ""}`.trim());
    }
    if (/^(axios|ky|got|\$fetch|ofetch)$/.test(rootLast) && links[0]?.args) {
      const m = links[0].name.toLowerCase();
      return external("http", m === "get" || m === "head" ? "read" : "write", `${rootLast}.${links[0].name}`);
    }
    // Stripe
    const stripeLike = /stripe/i.test(rootName) || /\bStripe\b/.test(ctx.typeText(chain.root));
    if (stripeLike && lastCall) {
      if (STRIPE_READ.test(lastCall.name)) return external("sdk", "read", `stripe.${links.map((l) => l.name).join(".")}`);
      if (STRIPE_WRITE.test(lastCall.name)) return external("sdk", "write", `stripe.${links.map((l) => l.name).join(".")}`);
      return external("sdk", "unknown", `stripe.${links.map((l) => l.name).join(".")}`);
    }
    // Email
    const path = [rootName, ...links.map((l) => l.name)].join(".");
    if (/(^|\.)(resend|sendgrid|sgMail|postmark|mailgun|mailer|transporter|ses|sesClient|loops|brevo|nodemailer|plunk)(\.|$)/i.test(path) && lastCall && /^(send|sendMail|sendEmail|create|sendBatch|sendTransactional|batch)$/.test(lastCall.name)) {
      return external("email", "write", path);
    }
    if (chain.rootCall && links.length === 0 && /^send\w*(Email|Mail|Sms|Notification)s?$/i.test(rootLast)) {
      return external("email", "write", rootLast);
    }
    // Object storage / KV / queues on env bindings or clients
    const storageLike = /(^|\.)(bucket|BUCKET|FILES|R2|r2|s3|S3|storage|KV|kv|CACHE|blob|Blob|UPLOADS|ASSETS)$/.test(rootName.split(".").slice(-1)[0] ?? "") || /\b(R2Bucket|KVNamespace|S3Client|Bucket)\b/.test(ctx.typeText(chain.root));
    if (storageLike && lastCall) {
      if (/^(put|delete|upload|putObject|deleteObject|deleteObjects|copyObject|createMultipartUpload|send)$/.test(lastCall.name)) return external("storage", "write", path);
      if (/^(get|head|list|getObject|getWithMetadata|headObject|listObjects)$/.test(lastCall.name)) return external("storage", "read", path);
    }
    if (/(^|\.)(QUEUE|queue|Queue|[A-Z_]+_QUEUE)$/.test(rootName) && lastCall && /^(send|sendBatch|add|addBulk|publish|enqueue)$/.test(lastCall.name)) {
      return external("sdk", "write", path);
    }
    // Generic SDK clients by type name (OpenAI, Anthropic, Twilio, ...).
    if (lastCall && /\b(OpenAI|Anthropic|Twilio|Slack|WebClient|Octokit|PostHog|Sentry)\b/.test(ctx.typeText(chain.root))) {
      return external("sdk", /^(list|get|retrieve|search)/.test(lastCall.name) ? "read" : "unknown", path);
    }
    return undefined;
  },
};

// ───────────────────────────── Registry ─────────────────────────────

/** Store adapters in recognition priority order (built-in externals always last). */
export const DEFAULT_ADAPTERS: readonly DataAdapter[] = [convexAdapter, prismaAdapter, drizzleAdapter, kyselyAdapter, knexAdapter, supabaseAdapter, rawSqlAdapter];

export interface AdapterSelection {
  /** Active store adapters + custom matchers + built-in externals (recognition order). */
  readonly adapters: readonly DataAdapter[];
  /** Names of detected store adapters (excluding raw-sql/externals). */
  readonly detected: readonly string[];
  readonly dialect: DialectName;
  readonly entrypointRecognizers: readonly EntrypointRecognizer[];
}

/** Auto-detects store adapters and the dialect; config overrides win. */
export function selectAdapters(ctx: DetectContext, config?: InvarConfig, adapters: readonly DataAdapter[] = DEFAULT_ADAPTERS): AdapterSelection {
  const detected = adapters.filter((a) => {
    try {
      return a.detect(ctx);
    } catch {
      return false;
    }
  });
  const custom = (config?.matchers ?? []).map((m) => defineMatcher(m));
  let dialect: DialectName = config?.dialect?.dialect ?? "unknown";
  if (dialect === "unknown") {
    const priority = ["drizzle", "prisma", "kysely", "knex", "supabase", "convex", "raw-sql"];
    for (const name of priority) {
      const a = detected.find((d) => d.name === name);
      const d = a?.dialect?.(ctx);
      if (d && d !== "unknown") {
        dialect = d;
        break;
      }
    }
  }
  return {
    adapters: [...custom, ...detected, externalsAdapter],
    detected: detected.filter((d) => d.name !== "raw-sql").map((d) => d.name),
    dialect,
    entrypointRecognizers: DEFAULT_ENTRYPOINT_RECOGNIZERS,
  };
}
