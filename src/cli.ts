#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  diffFlowFiles,
  diffFlowSources,
  shutdownZ3,
  verifyFlowFiles,
  type DecodedSnapshot,
  type FlowDiffReport,
  type FlowVerificationReport,
} from "./verifier.js";

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
};

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo"]);

function discoverFlowFiles(rootDir: string): string[] {
  const found: string[] = [];
  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith(".flow.ts")) {
        found.push(path.join(dir, entry.name));
      }
    }
  }
  walk(rootDir);
  return found.sort();
}

function fmtObj(obj: Record<string, string | number | boolean>): string {
  return `{ ${Object.entries(obj)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(", ")} }`;
}

function fmtSnap(snap: DecodedSnapshot): string {
  const base = fmtObj(snap.s);
  if (!snap.actors) return base;
  const actorParts = Object.entries(snap.actors).map(
    ([group, list]) =>
      `${group}=[${list.map((a, i) => `#${i}:${fmtObj(a)}`).join(", ")}]`,
  );
  return `${base} ${c.dim}${actorParts.join(" ")}${c.reset}`;
}

function fmtCall(action: string, actorLabel?: string, args?: Record<string, number | boolean>) {
  const who = actorLabel ? `[${actorLabel}] ` : "";
  const argStr = args
    ? Object.entries(args)
        .map(([k, v]) => `${k}=${v}`)
        .join(",")
    : "";
  return `${who}${action}(${argStr})`;
}

function printReport(report: FlowVerificationReport) {
  const rel = path.relative(process.cwd(), report.filePath);
  const extras = [
    `${report.stateCount} states`,
    `${report.transitionCount} transitions`,
    ...(report.paramCount > 0 ? [`${report.paramCount} symbolic params`] : []),
    ...(report.derivedCount > 0 ? [`${report.derivedCount} derived`] : []),
    ...(report.actorSummary.length > 0 ? [`actors: ${report.actorSummary.join(", ")}`] : []),
    report.solver,
  ];
  console.log(
    `\n${c.bold}${c.cyan}▸ ${report.flowName}${c.reset} ${c.dim}(${rel} · ${extras.join(" · ")})${c.reset}`,
  );

  for (const r of report.results) {
    if (r.status === "proven") {
      console.log(
        `  ${c.green}✓ PROVEN${c.reset}  ${c.bold}${r.name}${c.reset} ${c.dim}(∀ params/inputs, ∞ steps · ${r.durationMs}ms)${c.reset}`,
      );
      console.log(`    ${c.dim}rule: ${r.source}${c.reset}`);
    } else if (r.status === "violated") {
      console.log(
        `  ${c.red}✗ VIOLATED${c.reset}  ${c.bold}${r.name}${c.reset} ${c.dim}(${r.durationMs}ms)${c.reset}`,
      );
      console.log(`    ${c.dim}rule: ${r.source}${c.reset}`);
      if (r.trace) {
        const hasParams = Object.keys(r.trace.params).length > 0;
        const pSuffix = hasParams ? ` with params ${fmtObj(r.trace.params)}` : "";
        console.log(`    ${c.red}Counterexample found by Z3${pSuffix}:${c.reset}`);
        console.log(`      0. init → ${fmtSnap(r.trace.initial)}`);
        r.trace.steps.forEach((step, idx) => {
          const call = fmtCall(step.action, step.actorLabel, step.args);
          const marker =
            idx === r.trace!.steps.length - 1
              ? ` ${c.red}← BREAKS ${r.name}${c.reset}`
              : "";
          console.log(`      ${idx + 1}. ${call} → ${fmtSnap(step.snapshot)}${marker}`);
        });
      }
      if (r.replay) {
        if (r.replay.status === "confirmed") {
          console.log(
            `    ${c.green}✓ replay confirmed${c.reset} ${c.dim}(re-executed through real JS runtime; exact match)${c.reset}`,
          );
        } else if (r.replay.status === "mismatch") {
          console.log(
            `    ${c.red}⚠ TRANSLATOR MISMATCH${c.reset} ${c.red}${r.replay.reason}${c.reset}`,
          );
        }
      }
    } else {
      console.log(
        `  ${c.yellow}! NOT INDUCTIVE${c.reset}  ${c.bold}${r.name}${c.reset} ${c.dim}(no reachable trace within max-depth · ${r.durationMs}ms)${c.reset}`,
      );
      if (r.inductiveWitness) {
        const w = r.inductiveWitness;
        console.log(
          `    ${c.dim}spurious step: ${fmtCall(w.action, w.actorLabel, w.args)} from ${fmtSnap(w.before)}${c.reset}`,
        );
      }
    }
  }

  if (report.reachability.length > 0) {
    const dead = report.reachability.filter((x) => !x.reachable);
    if (dead.length === 0) {
      console.log(
        `  ${c.green}✓ ANTI-VACUITY${c.reset}  All ${report.reachability.length} transitions verified reachable from init`,
      );
    } else {
      for (const d of dead) {
        console.log(
          `  ${c.yellow}⚠ DEAD TRANSITION${c.reset}  ${c.bold}${d.transition}${c.reset} ${c.dim}(unreachable from init — guard may be impossible or vacuously cheating)${c.reset}`,
        );
      }
    }
  }

  if (report.smtFiles && report.smtFiles.length > 0) {
    console.log(
      `  ${c.cyan}⎙ SMT-LIB2${c.reset}  Exported ${report.smtFiles.length} proof obligation(s) for independent solver verification`,
    );
  }

  const proven = report.results.filter((r) => r.status === "proven").length;
  const total = report.results.length;
  const deadCount = report.reachability.filter((x) => !x.reachable).length;
  const ok = proven === total && deadCount === 0;
  console.log(
    `  ${ok ? c.green : c.red}${proven}/${total} invariants proven${deadCount > 0 ? `, ${deadCount} dead transition(s)` : ""}${c.reset} ${c.dim}(${report.totalDurationMs}ms)${c.reset}`,
  );
}

function printDiffReport(diff: FlowDiffReport) {
  console.log(
    `\n${c.bold}${c.magenta}⇄ Semantic Invariant Diff${c.reset} ${c.dim}(${diff.baseLabel} → ${diff.headLabel} · ${diff.durationMs}ms)${c.reset}`,
  );
  for (const e of diff.entries) {
    if (e.status === "equivalent") {
      console.log(`  ${c.green}≡ EQUIVALENT${c.reset}    ${c.bold}${e.name}${c.reset}`);
    } else if (e.status === "strengthened") {
      console.log(`  ${c.cyan}↑ STRENGTHENED${c.reset}  ${c.bold}${e.name}${c.reset}`);
      console.log(`    ${c.dim}base: ${e.baseSource}${c.reset}`);
      console.log(`    ${c.dim}head: ${e.headSource}${c.reset}`);
    } else if (e.status === "added") {
      console.log(`  ${c.green}+ ADDED${c.reset}         ${c.bold}${e.name}${c.reset}`);
      console.log(`    ${c.dim}rule: ${e.headSource}${c.reset}`);
    } else if (e.status === "removed") {
      console.log(`  ${c.red}⚠ REMOVED${c.reset}       ${c.bold}${e.name}${c.reset} ${c.red}(guarantee deleted!)${c.reset}`);
      console.log(`    ${c.dim}was:  ${e.baseSource}${c.reset}`);
    } else {
      const tag = e.status === "weakened" ? "⚠ WEAKENED" : "⚠ INCOMPARABLE";
      console.log(`  ${c.red}${tag}${c.reset}     ${c.bold}${e.name}${c.reset}`);
      console.log(`    ${c.dim}base: ${e.baseSource}${c.reset}`);
      console.log(`    ${c.dim}head: ${e.headSource}${c.reset}`);
      if (e.weakeningWitness) {
        const hasP = Object.keys(e.weakeningWitness.params).length > 0;
        console.log(
          `    ${c.red}State now allowed by head (previously forbidden):${c.reset} ${hasP ? `params=${fmtObj(e.weakeningWitness.params)} ` : ""}${fmtSnap(e.weakeningWitness.snapshot)}`,
        );
      }
    }
  }
}

function readGitFile(ref: string, relPath: string): string | null {
  try {
    const normalized = relPath.split(path.sep).join("/");
    return execFileSync("git", ["show", `${ref}:${normalized}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function printHelp() {
  console.log(`
${c.bold}invar-ts${c.reset} — Compile-time formal invariants & PR guardrails for TypeScript

${c.bold}Usage:${c.reset}
  invar verify [files...] [--max-depth N] [--no-reachability] [--no-replay] [--emit-smt <dir>] [--json]
      Prove invariants on all **/*.flow.ts files (or given paths) using Z3.
      Counterexamples are automatically replayed against the real JS runtime.
      Use --emit-smt <dir> to export standard .smt2 files for CVC5 / external Z3.

  invar diff <base.flow.ts> <head.flow.ts> [--json]
      Semantically compare invariants between two flow files.

  invar diff <git-ref> [files...] [--json]
      Compare working-tree **/*.flow.ts invariants against a git ref (e.g. main, HEAD~1).
      Exits non-zero if any guarantee was weakened or removed.
`);
}

async function main() {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.length === 0 || rawArgs.includes("--help") || rawArgs.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  let jsonMode = false;
  let checkReachability = true;
  let replay = true;
  let emitSmtDir: string | undefined;
  let maxDepth = 6;
  const positional: string[] = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a === "--json") jsonMode = true;
    else if (a === "--no-reachability") checkReachability = false;
    else if (a === "--no-replay") replay = false;
    else if (a === "--emit-smt") {
      emitSmtDir = rawArgs[++i];
      if (!emitSmtDir) {
        console.error("--emit-smt requires a directory path");
        process.exit(2);
      }
      emitSmtDir = path.resolve(process.cwd(), emitSmtDir);
    } else if (a === "--max-depth") {
      maxDepth = Number(rawArgs[++i]);
      if (!Number.isInteger(maxDepth) || maxDepth < 1) {
        console.error("--max-depth must be a positive integer");
        process.exit(2);
      }
    } else {
      positional.push(a);
    }
  }

  const cmd = positional[0];
  const rest = positional.slice(1);

  if (cmd === "diff") {
    if (rest.length === 0) {
      console.error("Usage: invar diff <base.flow.ts> <head.flow.ts> | invar diff <git-ref> [files...]");
      process.exit(2);
    }

    const firstIsFile = fs.existsSync(path.resolve(process.cwd(), rest[0]));
    const secondIsFile = rest[1] ? fs.existsSync(path.resolve(process.cwd(), rest[1])) : false;

    const diffs: FlowDiffReport[] = [];

    if (firstIsFile && secondIsFile && rest.length === 2) {
      diffs.push(
        await diffFlowFiles(
          path.resolve(process.cwd(), rest[0]),
          path.resolve(process.cwd(), rest[1]),
        ),
      );
    } else {
      // Git ref mode: `invar diff main [files...]`
      const ref = rest[0];
      const files =
        rest.length > 1
          ? rest.slice(1).map((p) => path.resolve(process.cwd(), p))
          : discoverFlowFiles(process.cwd());

      if (files.length === 0) {
        console.error("No *.flow.ts files found to diff.");
        process.exit(1);
      }

      for (const absPath of files) {
        const rel = path.relative(process.cwd(), absPath);
        const baseSource = readGitFile(ref, rel);
        if (baseSource === null) continue; // Newly added file, no prior invariants to weaken
        const headSource = fs.readFileSync(absPath, "utf8");
        diffs.push(
          await diffFlowSources(
            { source: baseSource, label: `${ref}:${rel}` },
            { source: headSource, label: rel },
          ),
        );
      }
    }

    if (jsonMode) {
      console.log(JSON.stringify(diffs, null, 2));
    } else if (diffs.length === 0) {
      console.log(`\n${c.green}✓ No previously committed *.flow.ts files were modified.${c.reset}\n`);
    } else {
      for (const d of diffs) printDiffReport(d);
      console.log("");
    }

    const unsafe = diffs.some((d) =>
      d.entries.some(
        (e) => e.status === "weakened" || e.status === "removed" || e.status === "incomparable",
      ),
    );
    await shutdownZ3();
    process.exit(unsafe ? 1 : 0);
  }

  // Default or `verify` command
  const fileArgs = cmd === "verify" ? rest : positional;
  const files =
    fileArgs.length > 0
      ? fileArgs.map((p) => path.resolve(process.cwd(), p))
      : discoverFlowFiles(process.cwd());

  if (files.length === 0) {
    console.error("No *.flow.ts files found.");
    process.exit(1);
  }

  const reports = await verifyFlowFiles(files, {
    maxDepth,
    checkReachability,
    replay,
    emitSmtDir,
  });

  if (jsonMode) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) printReport(r);
    console.log("");
  }

  const failed = reports.some(
    (r) =>
      r.results.some((x) => x.status !== "proven") ||
      r.reachability.some((x) => !x.reachable),
  );
  await shutdownZ3();
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
