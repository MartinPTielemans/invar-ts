import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { checkBypasses, parseProtectFlagSpec } from "./bypasses.js";
import { parseFlowsFromFile } from "./parser.js";
import { generateCounterexampleTest, writeCounterexampleTests } from "./codegen.js";
import { renderInferredRulesTs, runProjectAnalysis } from "./v09-runner.js";
import { diffFlowFiles, diffFlowSources, shutdownZ3, verifyFlowFiles, verifyFlowSource } from "./verifier.js";
const IGNORE = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo", ".claude", ".cursor", ".agents"]);
export function discoverFlowFiles(root) {
    const out = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (e.isDirectory() && !IGNORE.has(e.name))
                walk(path.join(dir, e.name));
            else if (e.isFile() && e.name.endsWith(".flow.ts"))
                out.push(path.join(dir, e.name));
        }
    };
    if (fs.existsSync(root))
        walk(root);
    return out.sort();
}
const TOOLS = [
    {
        name: "invar_verify",
        description: "Formally verify TypeScript defineFlow(...) state machines with Z3 in milliseconds. Returns proven invariants (1-induction or k-induction), shortest concrete counterexamples with JS replay confirmation, anti-vacuity reachability, and repair hints.",
        inputSchema: {
            type: "object",
            properties: {
                files: { type: "array", items: { type: "string" }, description: "Paths to *.flow.ts files to verify." },
                source: { type: "string", description: "Optional inline TypeScript source containing defineFlow(...) to verify without writing a file." },
                cwd: { type: "string", description: "Workspace directory to auto-discover *.flow.ts files when files and source are omitted." },
                maxDepth: { type: "number", description: "Max BMC counterexample depth (default 6)." },
                kInduction: { type: "number", description: "Max k-induction depth (default 3)." },
                checkReachability: { type: "boolean", description: "Run anti-vacuity transition reachability (default true)." },
                assume: { type: "object", description: "Optional parameter pin map (e.g. { fixEnabled: true }) to verify under fixed config assumptions." },
            },
        },
    },
    {
        name: "invar_diff",
        description: "Run Z3 semantic invariant diff between base and head flows (two files, two inline sources, or a git ref like 'main' vs working tree). Detects weakened, removed, or incomparable invariants with concrete witness states.",
        inputSchema: {
            type: "object",
            properties: {
                baseFile: { type: "string" },
                headFile: { type: "string" },
                baseSource: { type: "string" },
                headSource: { type: "string" },
                gitRef: { type: "string", description: "Git ref (e.g. 'main' or 'HEAD') to compare working tree *.flow.ts files against." },
                files: { type: "array", items: { type: "string" } },
                cwd: { type: "string" },
            },
        },
    },
    {
        name: "invar_list_flows",
        description: "Discover all *.flow.ts files in a workspace and summarize their states, params, actors, invariants, and transitions.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: { type: "string", description: "Directory to scan (defaults to process.cwd())." },
            },
        },
    },
    {
        name: "invar_generate_test",
        description: "Verify *.flow.ts file(s) or inline source and generate runnable Vitest or node:test counterexample regression test file(s) for any violated invariant(s). Optionally writes them to outDir.",
        inputSchema: {
            type: "object",
            properties: {
                files: { type: "array", items: { type: "string" }, description: "Paths to *.flow.ts files." },
                source: { type: "string", description: "Optional inline TypeScript source containing defineFlow(...)." },
                runner: { type: "string", enum: ["vitest", "node"], description: "Test runner syntax (default 'vitest')." },
                outDir: { type: "string", description: "Optional output directory to write *.counterexample.test.ts files into." },
                maxDepth: { type: "number", description: "Max BMC depth (default 6)." },
                cwd: { type: "string" },
            },
        },
    },
    {
        name: "invar_check_bypasses",
        description: "Scan a TypeScript workspace for direct database writes (Drizzle/Prisma/Kysely/Knex) to protected tables/columns that bypass verified invar-ts flow transitions or bindStore.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: { type: "string", description: "Workspace directory to scan (defaults to process.cwd())." },
                files: { type: "array", items: { type: "string" }, description: "Optional *.flow.ts files declaring protects rules." },
                protect: { type: "array", items: { type: "string" }, description: "Optional extra rules in table[:col1,col2] format (e.g. 'milestones:status')." },
            },
        },
    },
    {
        name: "invar_status",
        description: "Run stack-agnostic v0.9 static + Z3 invariant analysis across a TypeScript repository (Drizzle, Prisma, Convex, Kysely, Supabase, raw SQL). Returns Layer 1 universal findings, Layer 2 rule rollups, opaque sites, handle escapes, and assumptions.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: { type: "string", description: "Repository root directory (defaults to process.cwd())." },
                rulesFile: { type: "string", description: "Optional path to invar.rules.ts." },
                noZ3: { type: "boolean", description: "Skip Z3 obligations (faster structural check)." },
                includeTests: { type: "boolean", description: "Include test/seed files." },
            },
        },
    },
    {
        name: "invar_rules",
        description: "List active Layer 1 + Layer 2 invariant rules, per-site proof tiers (PROVEN/SEQUENTIAL/RUNTIME/OPAQUE/UNCHECKED/VIOLATED), and weakest-link rollups for a TypeScript repository.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: { type: "string", description: "Repository root directory (defaults to process.cwd())." },
                rulesFile: { type: "string", description: "Optional path to invar.rules.ts." },
                noZ3: { type: "boolean" },
            },
        },
    },
    {
        name: "invar_infer",
        description: "Infer candidate Layer 2 lifecycle, frozen, unique, and scoped rules from schema enums and observed writes in a TypeScript repository, returning both structured data and a ready-to-paste invar.rules.ts draft.",
        inputSchema: {
            type: "object",
            properties: {
                cwd: { type: "string", description: "Repository root directory (defaults to process.cwd())." },
                entityField: { type: "string", description: "Optional entity or entity.field filter (e.g. 'milestones.status')." },
                noZ3: { type: "boolean" },
            },
        },
    },
];
async function handleToolCall(name, args = {}) {
    const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
    if (name === "invar_list_flows") {
        const files = discoverFlowFiles(cwd);
        const flows = files.flatMap((file) => parseFlowsFromFile(file).map((f) => ({
            file: path.relative(cwd, file),
            name: f.name,
            states: f.states,
            params: f.params.map((p) => p.name),
            actors: f.actors.map((a) => `${a.name}×${a.count}`),
            records: f.records.map((r) => `${r.name}×${r.count}`),
            invariants: f.invariants.map((i) => i.name),
            transitions: f.transitions.map((t) => t.name),
        })));
        return { ok: true, count: flows.length, flows };
    }
    if (name === "invar_verify") {
        const opts = {
            maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : 6,
            kInduction: typeof args.kInduction === "number" ? args.kInduction : 3,
            checkReachability: args.checkReachability !== false,
            ...(args.assume && typeof args.assume === "object" ? { assume: args.assume } : {}),
        };
        const reports = typeof args.source === "string"
            ? await verifyFlowSource(args.source, path.join(cwd, "<inline>.flow.ts"), { ...opts, replay: false })
            : await verifyFlowFiles(Array.isArray(args.files) && args.files.length > 0
                ? args.files.map((f) => path.resolve(cwd, f))
                : discoverFlowFiles(cwd), opts);
        const ok = reports.every((r) => r.results.every((x) => x.status === "proven") && r.reachability.every((x) => x.reachable || x.disabledByAssume));
        return { ok, reports };
    }
    if (name === "invar_diff") {
        if (typeof args.baseSource === "string" && typeof args.headSource === "string") {
            const diff = await diffFlowSources({ source: args.baseSource, label: "base" }, { source: args.headSource, label: "head" });
            const unsafe = diff.entries.some((e) => e.status === "weakened" || e.status === "removed" || e.status === "incomparable");
            return { ok: !unsafe, diffs: [diff] };
        }
        if (args.baseFile && args.headFile) {
            const diff = await diffFlowFiles(path.resolve(cwd, args.baseFile), path.resolve(cwd, args.headFile));
            const unsafe = diff.entries.some((e) => e.status === "weakened" || e.status === "removed" || e.status === "incomparable");
            return { ok: !unsafe, diffs: [diff] };
        }
        const ref = String(args.gitRef || "main");
        const files = Array.isArray(args.files) && args.files.length > 0
            ? args.files.map((f) => path.resolve(cwd, f))
            : discoverFlowFiles(cwd);
        const diffs = [];
        for (const f of files) {
            const rel = path.relative(cwd, f).split(path.sep).join("/");
            try {
                const base = execFileSync("git", ["show", `${ref}:${rel}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
                diffs.push(await diffFlowSources({ source: base, label: `${ref}:${rel}` }, { source: fs.readFileSync(f, "utf8"), label: rel }));
            }
            catch {
                // File did not exist at gitRef
            }
        }
        const unsafe = diffs.some((d) => d.entries.some((e) => e.status === "weakened" || e.status === "removed" || e.status === "incomparable"));
        return { ok: !unsafe, diffs };
    }
    if (name === "invar_generate_test") {
        const runner = args.runner === "node" ? "node" : "vitest";
        const opts = {
            maxDepth: typeof args.maxDepth === "number" ? args.maxDepth : 6,
            kInduction: 1,
            checkReachability: false,
        };
        const reports = typeof args.source === "string"
            ? await verifyFlowSource(args.source, path.join(cwd, "<inline>.flow.ts"), { ...opts, replay: false })
            : await verifyFlowFiles(Array.isArray(args.files) && args.files.length > 0
                ? args.files.map((f) => path.resolve(cwd, f))
                : discoverFlowFiles(cwd), opts);
        const outDir = typeof args.outDir === "string" ? path.resolve(cwd, args.outDir) : undefined;
        const generated = reports
            .map((r) => generateCounterexampleTest(r, { runner, testDir: outDir }))
            .filter((x) => x !== null);
        const writtenFiles = outDir ? writeCounterexampleTests(reports, outDir, { runner }) : [];
        return { ok: true, count: generated.length, writtenFiles, tests: generated };
    }
    if (name === "invar_check_bypasses") {
        const flowFiles = Array.isArray(args.files) && args.files.length > 0
            ? args.files.map((f) => path.resolve(cwd, f))
            : discoverFlowFiles(cwd);
        const extraRules = Array.isArray(args.protect)
            ? args.protect.map((s) => parseProtectFlagSpec(String(s)))
            : [];
        return checkBypasses({ cwd, flowFiles, extraRules });
    }
    if (name === "invar_status" || name === "invar_rules") {
        const res = await runProjectAnalysis({
            rootDir: cwd,
            rulesFile: typeof args.rulesFile === "string" ? args.rulesFile : undefined,
            noZ3: Boolean(args.noZ3),
            includeTests: Boolean(args.includeTests),
        });
        return {
            ok: res.report.summary.errors === 0,
            report: res.report,
            ...(res.constantHydrates.length ? { constantHydrates: res.constantHydrates } : {}),
        };
    }
    if (name === "invar_infer") {
        const res = await runProjectAnalysis({
            rootDir: cwd,
            noZ3: Boolean(args.noZ3),
        });
        let inferred = res.inferred;
        if (typeof args.entityField === "string" && args.entityField.trim()) {
            const [ent, field] = args.entityField.trim().split(".");
            inferred = {
                entities: inferred.entities
                    .filter((e) => e.entity === ent)
                    .map((e) => ({
                    ...e,
                    lifecycles: field ? e.lifecycles.filter((l) => l.field === field) : e.lifecycles,
                })),
                ungoverned: inferred.ungoverned.filter((u) => u.entity === ent && (!field || u.field === field)),
            };
        }
        return {
            ok: true,
            inferred,
            source: renderInferredRulesTs(inferred, { includeGoverned: Boolean(args.entityField) }),
        };
    }
    throw new Error(`Unknown tool: ${name}`);
}
export async function runMcpServer() {
    const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const rawLine of rl) {
        const line = rawLine.trim();
        if (!line)
            continue;
        let req;
        try {
            req = JSON.parse(line);
        }
        catch {
            continue;
        }
        if (req.id === undefined || req.id === null)
            continue; // Notification
        try {
            if (req.method === "initialize") {
                send({
                    jsonrpc: "2.0",
                    id: req.id,
                    result: {
                        protocolVersion: req.params?.protocolVersion ?? "2024-11-05",
                        capabilities: { tools: {} },
                        serverInfo: { name: "invar-ts", version: "0.9.3" },
                    },
                });
            }
            else if (req.method === "ping") {
                send({ jsonrpc: "2.0", id: req.id, result: {} });
            }
            else if (req.method === "tools/list") {
                send({ jsonrpc: "2.0", id: req.id, result: { tools: TOOLS } });
            }
            else if (req.method === "tools/call") {
                const out = await handleToolCall(req.params?.name, req.params?.arguments ?? {});
                send({
                    jsonrpc: "2.0",
                    id: req.id,
                    result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }], isError: false },
                });
            }
            else {
                send({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: `Method not found: ${req.method}` } });
            }
        }
        catch (err) {
            send({
                jsonrpc: "2.0",
                id: req.id,
                result: { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true },
            });
        }
    }
    await shutdownZ3();
}
//# sourceMappingURL=mcp.js.map