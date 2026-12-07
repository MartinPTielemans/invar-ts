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

const c = { r: "\x1b[0m", b: "\x1b[1m", d: "\x1b[2m", g: "\x1b[32m", red: "\x1b[31m", y: "\x1b[33m", cy: "\x1b[36m", m: "\x1b[35m" };
const IGNORE = new Set(["node_modules", ".git", "dist", "build", ".next", ".turbo"]);

function discoverFlows(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !IGNORE.has(e.name)) walk(path.join(dir, e.name));
      else if (e.isFile() && e.name.endsWith(".flow.ts")) out.push(path.join(dir, e.name));
    }
  };
  walk(root);
  return out.sort();
}

const fmtObj = (o: Record<string, string | number | boolean>) => `{ ${Object.entries(o).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")} }`;
const fmtSnap = (snap: DecodedSnapshot) => {
  const base = fmtObj(snap.s);
  if (!snap.actors) return base;
  return `${base} ${c.d}${Object.entries(snap.actors).map(([g, l]) => `${g}=[${l.map((a, i) => `#${i}:${fmtObj(a)}`).join(", ")}]`).join(" ")}${c.r}`;
};
const fmtCall = (action: string, actor?: string, args?: Record<string, number | boolean>) =>
  `${actor ? `[${actor}] ` : ""}${action}(${args ? Object.entries(args).map(([k, v]) => `${k}=${v}`).join(",") : ""})`;

function printReport(r: FlowVerificationReport) {
  const rel = path.relative(process.cwd(), r.filePath);
  const meta = [
    `${r.stateCount} states`, `${r.transitionCount} transitions`,
    ...(r.paramCount ? [`${r.paramCount} symbolic params`] : []),
    ...(r.derivedCount ? [`${r.derivedCount} derived`] : []),
    ...(r.actorSummary.length ? [`actors: ${r.actorSummary.join(", ")}`] : []),
    r.solver,
  ];
  console.log(`\n${c.b}${c.cy}▸ ${r.flowName}${c.r} ${c.d}(${rel} · ${meta.join(" · ")})${c.r}`);

  for (const res of r.results) {
    if (res.status === "proven") {
      console.log(`  ${c.g}✓ PROVEN${c.r}  ${c.b}${res.name}${c.r} ${c.d}(∀ params/inputs, ∞ steps · ${res.durationMs}ms)${c.r}\n    ${c.d}rule: ${res.source}${c.r}`);
    } else if (res.status === "violated") {
      console.log(`  ${c.red}✗ VIOLATED${c.r}  ${c.b}${res.name}${c.r} ${c.d}(${res.durationMs}ms)${c.r}\n    ${c.d}rule: ${res.source}${c.r}`);
      if (res.trace) {
        const pTxt = Object.keys(res.trace.params).length ? ` with params ${fmtObj(res.trace.params)}` : "";
        console.log(`    ${c.red}Counterexample found by Z3${pTxt}:${c.r}\n      0. init → ${fmtSnap(res.trace.initial)}`);
        res.trace.steps.forEach((st, i) => {
          const mark = i === res.trace!.steps.length - 1 ? ` ${c.red}← BREAKS ${res.name}${c.r}` : "";
          console.log(`      ${i + 1}. ${fmtCall(st.action, st.actorLabel, st.args)} → ${fmtSnap(st.snapshot)}${mark}`);
        });
      }
      if (res.replay?.status === "confirmed") console.log(`    ${c.g}✓ replay confirmed${c.r} ${c.d}(re-executed through real JS runtime; exact match)${c.r}`);
      else if (res.replay?.status === "mismatch") console.log(`    ${c.red}⚠ TRANSLATOR MISMATCH ${res.replay.reason}${c.r}`);
    } else {
      console.log(`  ${c.y}! NOT INDUCTIVE${c.r}  ${c.b}${res.name}${c.r} ${c.d}(${res.durationMs}ms)${c.r}`);
      if (res.inductiveWitness) {
        const w = res.inductiveWitness;
        console.log(`    ${c.d}spurious step: ${fmtCall(w.action, w.actorLabel, w.args)} from ${fmtSnap(w.before)}${c.r}`);
      }
    }
  }

  const dead = r.reachability.filter((x) => !x.reachable);
  if (r.reachability.length) {
    if (dead.length === 0) console.log(`  ${c.g}✓ ANTI-VACUITY${c.r}  All ${r.reachability.length} transitions verified reachable from init`);
    else dead.forEach((d) => console.log(`  ${c.y}⚠ DEAD TRANSITION${c.r}  ${c.b}${d.transition}${c.r} ${c.d}(unreachable from init)${c.r}`));
  }
  if (r.smtFiles?.length) console.log(`  ${c.cy}⎙ SMT-LIB2${c.r}  Exported ${r.smtFiles.length} proof obligation(s)`);

  const proven = r.results.filter((x) => x.status === "proven").length;
  const ok = proven === r.results.length && dead.length === 0;
  console.log(`  ${ok ? c.g : c.red}${proven}/${r.results.length} invariants proven${dead.length ? `, ${dead.length} dead transition(s)` : ""}${c.r} ${c.d}(${r.totalDurationMs}ms)${c.r}`);
}

function printDiff(diff: FlowDiffReport) {
  console.log(`\n${c.b}${c.m}⇄ Semantic Invariant Diff${c.r} ${c.d}(${diff.baseLabel} → ${diff.headLabel} · ${diff.durationMs}ms)${c.r}`);
  for (const e of diff.entries) {
    if (e.status === "equivalent") console.log(`  ${c.g}≡ EQUIVALENT${c.r}    ${c.b}${e.name}${c.r}`);
    else if (e.status === "strengthened") console.log(`  ${c.cy}↑ STRENGTHENED${c.r}  ${c.b}${e.name}${c.r}\n    ${c.d}base: ${e.baseSource}\n    head: ${e.headSource}${c.r}`);
    else if (e.status === "added") console.log(`  ${c.g}+ ADDED${c.r}         ${c.b}${e.name}${c.r}\n    ${c.d}rule: ${e.headSource}${c.r}`);
    else if (e.status === "removed") console.log(`  ${c.red}⚠ REMOVED${c.r}       ${c.b}${e.name}${c.r} ${c.red}(guarantee deleted!)${c.r}\n    ${c.d}was:  ${e.baseSource}${c.r}`);
    else {
      console.log(`  ${c.red}${e.status === "weakened" ? "⚠ WEAKENED" : "⚠ INCOMPARABLE"}${c.r}     ${c.b}${e.name}${c.r}\n    ${c.d}base: ${e.baseSource}\n    head: ${e.headSource}${c.r}`);
      if (e.weakeningWitness) {
        const pTxt = Object.keys(e.weakeningWitness.params).length ? `params=${fmtObj(e.weakeningWitness.params)} ` : "";
        console.log(`    ${c.red}State now allowed by head:${c.r} ${pTxt}${fmtSnap(e.weakeningWitness.snapshot)}`);
      }
    }
  }
}

function readGit(ref: string, rel: string): string | null {
  try { return execFileSync("git", ["show", `${ref}:${rel.split(path.sep).join("/")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
  catch { return null; }
}

async function main() {
  const raw = process.argv.slice(2);
  if (!raw.length || raw.includes("--help") || raw.includes("-h")) {
    console.log(`\n${c.b}invar-ts${c.r} — Compile-time formal invariants & PR guardrails for TypeScript\n\n  invar verify [files...] [--max-depth N] [--no-reachability] [--no-replay] [--emit-smt <dir>] [--json]\n  invar diff <base.flow.ts> <head.flow.ts> [--json]\n  invar diff <git-ref> [files...] [--json]\n`);
    process.exit(0);
  }

  let json = false, checkReachability = true, replay = true, maxDepth = 6;
  let emitSmtDir: string | undefined;
  const pos: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    if (a === "--json") json = true;
    else if (a === "--no-reachability") checkReachability = false;
    else if (a === "--no-replay") replay = false;
    else if (a === "--emit-smt") emitSmtDir = path.resolve(process.cwd(), raw[++i]);
    else if (a === "--max-depth") maxDepth = Number(raw[++i]);
    else pos.push(a);
  }

  const [cmd, ...rest] = pos;
  if (cmd === "diff") {
    const diffs: FlowDiffReport[] = [];
    if (rest.length === 2 && fs.existsSync(path.resolve(rest[0])) && fs.existsSync(path.resolve(rest[1]))) {
      diffs.push(await diffFlowFiles(path.resolve(rest[0]), path.resolve(rest[1])));
    } else {
      const [ref, ...fileArgs] = rest;
      const files = fileArgs.length ? fileArgs.map((p) => path.resolve(p)) : discoverFlows(process.cwd());
      for (const f of files) {
        const rel = path.relative(process.cwd(), f);
        const base = readGit(ref, rel);
        if (base !== null) diffs.push(await diffFlowSources({ source: base, label: `${ref}:${rel}` }, { source: fs.readFileSync(f, "utf8"), label: rel }));
      }
    }
    if (json) console.log(JSON.stringify(diffs, null, 2));
    else if (!diffs.length) console.log(`\n${c.g}✓ No previously committed *.flow.ts files were modified.${c.r}\n`);
    else { diffs.forEach(printDiff); console.log(""); }
    const unsafe = diffs.some((d) => d.entries.some((e) => e.status === "weakened" || e.status === "removed" || e.status === "incomparable"));
    await shutdownZ3();
    process.exit(unsafe ? 1 : 0);
  }

  const fileArgs = cmd === "verify" ? rest : pos;
  const files = fileArgs.length ? fileArgs.map((p) => path.resolve(p)) : discoverFlows(process.cwd());
  if (!files.length) { console.error("No *.flow.ts files found."); process.exit(1); }

  const reports = await verifyFlowFiles(files, { maxDepth, checkReachability, replay, emitSmtDir });
  if (json) console.log(JSON.stringify(reports, null, 2));
  else { reports.forEach(printReport); console.log(""); }

  const failed = reports.some((r) => r.results.some((x) => x.status !== "proven") || r.reachability.some((x) => !x.reachable));
  await shutdownZ3();
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
