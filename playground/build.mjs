import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(__dirname, "dist");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const medusaRaceBuggyCode = `import { defineFlow } from "invar-ts";

// Two concurrent capture requests read capturedAmount WITHOUT SELECT ... FOR UPDATE.
// Both pass the remaining-balance check and commit — over-capturing the payment.
export const ConcurrentCaptureBuggy = defineFlow({
  name: "Concurrent Payment Capture (No Row Lock)",
  states: ["open"] as const,
  params: {
    authorizedAmount: { min: 1 },
  },
  actors: {
    request: {
      count: 2,
      initial: {
        stage: "idle" as "idle" | "checked" | "committed",
        plannedCapture: 0,
      },
    },
  },
  initial: () => ({
    status: "open" as const,
    capturedAmount: 0,
  }),
  invariants: {
    capturedWithinAuthorized: ({ s, p }) => s.capturedAmount <= p.authorizedAmount,
    nonNegativeCaptured: ({ s }) => s.capturedAmount >= 0,
    plannedNonNegative: ({ actors }) => actors.request.every((r) => r.plannedCapture >= 0),
  },
  transitions: (t) => ({
    checkRemainingBalance: t.on({
      from: ["open"],
      actor: "request",
      args: { amount: "int" },
      guard: ({ s, p, actor, args }) =>
        actor.stage === "idle" &&
        args.amount > 0 &&
        s.capturedAmount + args.amount <= p.authorizedAmount,
      applyActor: ({ args }) => ({
        stage: "checked",
        plannedCapture: args.amount,
      }),
    }),
    commitCapture: t.on({
      from: ["open"],
      actor: "request",
      guard: ({ actor }) => actor.stage === "checked",
      apply: ({ s, actor }) => ({
        ...s,
        capturedAmount: s.capturedAmount + actor.plannedCapture,
      }),
      applyActor: ({ actor }) => ({ ...actor, stage: "committed" }),
    }),
  }),
});
`;

const medusaRaceFixedCode = `import { defineFlow } from "invar-ts";

// Fixed with SELECT ... FOR UPDATE: only one request holds the row lock at a time.
// Z3 proves capturedAmount <= authorizedAmount for all amounts and unbounded steps.
export const ConcurrentCaptureFixed = defineFlow({
  name: "Concurrent Payment Capture (FOR UPDATE Lock)",
  states: ["open"] as const,
  params: {
    authorizedAmount: { min: 1 },
  },
  actors: {
    request: {
      count: 2,
      initial: {
        stage: "idle" as "idle" | "locked" | "committed",
        plannedCapture: 0,
      },
    },
  },
  initial: () => ({
    status: "open" as const,
    capturedAmount: 0,
  }),
  invariants: {
    capturedWithinAuthorized: ({ s, p }) => s.capturedAmount <= p.authorizedAmount,
    atMostOneLockHolder: ({ actors }) =>
      actors.request.filter((r) => r.stage === "locked").length <= 1,
    plannedWithinRemaining: ({ s, p, actors }) =>
      actors.request.every(
        (r) => r.stage !== "locked" || (r.plannedCapture > 0 && s.capturedAmount + r.plannedCapture <= p.authorizedAmount),
      ),
    nonNegativeCaptured: ({ s }) => s.capturedAmount >= 0,
  },
  transitions: (t) => ({
    lockAndCheckBalance: t.on({
      from: ["open"],
      actor: "request",
      args: { amount: "int" },
      guard: ({ s, p, actor, others, args }) =>
        actor.stage === "idle" &&
        others.every((o) => o.stage !== "locked") &&
        args.amount > 0 &&
        s.capturedAmount + args.amount <= p.authorizedAmount,
      applyActor: ({ args }) => ({
        stage: "locked",
        plannedCapture: args.amount,
      }),
    }),
    commitAndUnlock: t.on({
      from: ["open"],
      actor: "request",
      guard: ({ actor }) => actor.stage === "locked",
      apply: ({ s, actor }) => ({
        ...s,
        capturedAmount: s.capturedAmount + actor.plannedCapture,
      }),
      applyActor: () => ({ stage: "committed", plannedCapture: 0 }),
    }),
  }),
});
`;

const examples = [
  {
    id: "medusa-race-buggy",
    label: "Payment Race (Buggy)",
    fileName: "concurrent-capture.buggy.flow.ts",
    story: "Two concurrent capture requests both read capturedAmount = 0 before either writes, both pass the remaining-balance check, and together over-capture the payment.",
    fixId: "medusa-race-fixed",
    code: medusaRaceBuggyCode,
  },
  {
    id: "medusa-race-fixed",
    label: "Payment Race (FOR UPDATE Fix)",
    fileName: "concurrent-capture.fixed.flow.ts",
    story: "With a SELECT … FOR UPDATE row lock, only one request holds the capture lock at a time — Z3 proves over-capture is impossible for any authorized amount and any number of steps.",
    code: medusaRaceFixedCode,
  },
  {
    id: "medusa-ledger",
    label: "Payment Ledger",
    fileName: "medusa-payment-ledger.flow.ts",
    story: "Models authorize, partial capture, refund, and cancel transitions — Z3 proves captured ≤ authorized and refunded ≤ captured across every possible sequence of amounts.",
    code: fs.readFileSync(path.join(rootDir, "examples/medusa-payment-ledger.flow.ts"), "utf8"),
  },
  {
    id: "bullmq-lease",
    label: "BullMQ Job Lease (3-ind)",
    fileName: "bullmq-job-lease.flow.ts",
    story: "Two workers race to claim, stall, and complete a job with monotonic lock tokens — Z3 automatically proves via 3-induction that a stalled worker can never complete a re-claimed job.",
    code: fs.readFileSync(path.join(rootDir, "examples/bullmq-job-lease.flow.ts"), "utf8"),
  },
  {
    id: "auth-strategy-audit",
    label: "Auth Strategy (Enums + Records)",
    fileName: "auth-strategy-policy.flow.ts",
    story: "A scoped API token reaches a profile update handler that only checks for an authenticated user instead of a session — Z3 produces the exact privilege escalation trace.",
    code: fs.readFileSync(path.join(rootDir, "skills/invar-audit/templates/auth-strategy-policy.flow.ts"), "utf8"),
  },
];

const NODE_BUILTINS = new Set([
  "fs",
  "path",
  "url",
  "os",
  "crypto",
  "child_process",
  "inspector",
  "perf_hooks",
  "module",
  "buffer",
  "stream",
  "util",
  "events",
  "tty",
  "net",
  "http",
  "https",
  "zlib",
  "worker_threads",
  "process",
]);

const nodeShimPlugin = {
  name: "invar-browser-node-shims",
  setup(b) {
    b.onResolve({ filter: /^node:/ }, (args) => ({
      path: args.path.slice(5),
      namespace: "node-shim",
    }));
    b.onResolve({ filter: /^[a-z_]+$/ }, (args) => {
      if (NODE_BUILTINS.has(args.path)) {
        return { path: args.path, namespace: "node-shim" };
      }
      return null;
    });
    b.onLoad({ filter: /.*/, namespace: "node-shim" }, (args) => {
      if (args.path === "path") {
        return {
          contents: `
            export const sep = "/";
            export const posix = { sep: "/" };
            export function basename(p) { return String(p).split(/[\\\\/]/).pop() || ""; }
            export function dirname(p) { const parts = String(p).split(/[\\\\/]/); parts.pop(); return parts.join("/") || "."; }
            export function resolve(...parts) { return parts.join("/"); }
            export function relative(_from, to) { return to; }
            export function join(...parts) { return parts.filter(Boolean).join("/"); }
            export default { sep, posix, basename, dirname, resolve, relative, join };
          `,
          loader: "js",
        };
      }
      if (args.path === "fs") {
        return {
          contents: `
            export function readFileSync() { throw new Error("fs.readFileSync is unavailable in browser"); }
            export function writeFileSync() {}
            export function mkdirSync() {}
            export function realpathSync(p) { return p; }
            export function existsSync() { return false; }
            export function statSync() { return { isFile: () => false }; }
            export function rmSync() {}
            export default { readFileSync, writeFileSync, mkdirSync, realpathSync, existsSync, statSync, rmSync };
          `,
          loader: "js",
        };
      }
      if (args.path === "os") {
        return {
          contents: `
            export function tmpdir() { return "/tmp"; }
            export default { tmpdir };
          `,
          loader: "js",
        };
      }
      if (args.path === "url") {
        return {
          contents: `
            export function pathToFileURL(p) { return { href: "file://" + p }; }
            export function fileURLToPath(u) { return String(u).replace(/^file:\\/\\//, ""); }
            export default { pathToFileURL, fileURLToPath };
          `,
          loader: "js",
        };
      }
      if (args.path === "child_process") {
        return {
          contents: `
            export function execFileSync() { throw new Error("child_process unavailable in browser"); }
            export function spawn() { throw new Error("child_process unavailable in browser"); }
            export default { execFileSync, spawn };
          `,
          loader: "js",
        };
      }
      return {
        contents: `export default {};`,
        loader: "js",
      };
    });
  },
};

await build({
  entryPoints: [path.join(__dirname, "app.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  outfile: path.join(outDir, "app.js"),
  define: {
    global: "globalThis",
    "process.env.NODE_ENV": '"production"',
    "process.env.INVAR_SOLVER": '"wasm"',
    __PLAYGROUND_EXAMPLES__: JSON.stringify(examples),
  },
  plugins: [nodeShimPlugin],
});

for (const file of ["index.html", "styles.css", "coi-serviceworker.js"]) {
  fs.copyFileSync(path.join(__dirname, file), path.join(outDir, file));
}

const z3BuildDir = path.join(rootDir, "node_modules/z3-solver/build");
for (const file of ["z3-built.js", "z3-built.wasm"]) {
  fs.copyFileSync(path.join(z3BuildDir, file), path.join(outDir, file));
}

fs.writeFileSync(path.join(outDir, ".nojekyll"), "", "utf8");

const sizes = fs
  .readdirSync(outDir)
  .map((f) => `${f} (${(fs.statSync(path.join(outDir, f)).size / 1024).toFixed(1)} KB)`)
  .join(", ");
console.log(`Built invar-ts playground -> ${outDir}: ${sizes}`);
