import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(__dirname, "dist");

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

const examples = [
  {
    id: "medusa-race-buggy",
    label: "Medusa Race (Buggy)",
    fileName: "medusa-concurrent-capture.buggy.flow.ts",
    fixId: "medusa-race-fixed",
    code: fs.readFileSync(path.join(rootDir, "examples/medusa-concurrent-capture.buggy.flow.ts"), "utf8"),
  },
  {
    id: "medusa-race-fixed",
    label: "Medusa Race (FOR UPDATE Fix)",
    fileName: "medusa-concurrent-capture.fixed.flow.ts",
    code: fs.readFileSync(path.join(rootDir, "examples/medusa-concurrent-capture.fixed.flow.ts"), "utf8"),
  },
  {
    id: "medusa-ledger",
    label: "Medusa Payment Ledger",
    fileName: "medusa-payment-ledger.flow.ts",
    code: fs.readFileSync(path.join(rootDir, "examples/medusa-payment-ledger.flow.ts"), "utf8"),
  },
  {
    id: "bullmq-lease",
    label: "BullMQ Job Lease (3-ind)",
    fileName: "bullmq-job-lease.flow.ts",
    code: fs.readFileSync(path.join(rootDir, "examples/bullmq-job-lease.flow.ts"), "utf8"),
  },
  {
    id: "auth-strategy-audit",
    label: "Auth Strategy (Enums + Records)",
    fileName: "auth-strategy-policy.flow.ts",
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
            export function rmSync() {}
            export default { readFileSync, writeFileSync, mkdirSync, realpathSync, existsSync, rmSync };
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
