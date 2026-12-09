#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkSourceAnchors, stampSourceAnchors } from "./anchors.js";
import { checkBypasses, parseProtectFlagSpec } from "./bypasses.js";
import { writeCounterexampleTests } from "./codegen.js";
import { runInit, STARTER_TEMPLATES } from "./init.js";
import { discoverFlowFiles, runMcpServer } from "./mcp.js";
import { createBaseline, diffAgainstBaseline, diffFails, formatDiff as formatBaselineDiff, formatRules, formatSarifV09, formatStatus, formatVerify, readBaseline, writeBaseline, } from "./report/index.js";
import { formatVerifySarif } from "./sarif.js";
import { formatSetupSummary, readBundledSkill, runSetup } from "./setup.js";
import { discoverRulesFile, renderInferredRulesTs, runProjectAnalysis } from "./v09-runner.js";
import { diffFlowFiles, diffFlowSources, shutdownZ3, verifyFlowFiles, } from "./verifier.js";
const useColor = Boolean(process.stdout.isTTY) && !("NO_COLOR" in process.env) && process.env.FORCE_COLOR !== "0";
const c = useColor
    ? { r: "\x1b[0m", b: "\x1b[1m", d: "\x1b[2m", g: "\x1b[32m", red: "\x1b[31m", y: "\x1b[33m", cy: "\x1b[36m", m: "\x1b[35m" }
    : { r: "", b: "", d: "", g: "", red: "", y: "", cy: "", m: "" };
const fmtObj = (o) => `{ ${Object.entries(o).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ")} }`;
const rowEq = (a, b) => {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};
const fmtSnap = (snap, prev, multiline = false) => {
    const sObj = prev
        ? Object.fromEntries(Object.entries(snap.s).filter(([k, v]) => prev.s[k] !== v))
        : snap.s;
    const parts = [];
    if (!prev || Object.keys(sObj).length > 0)
        parts.push(fmtObj(sObj));
    const fmtTable = (name, rows) => {
        const flatTbl = `${name}=[${rows.join(", ")}]`;
        if (multiline && rows.length > 1 && flatTbl.length > 110) {
            return `${name}=[\n          ${rows.join(",\n          ")}\n        ]`;
        }
        return flatTbl;
    };
    if (snap.actors) {
        const groups = Object.entries(snap.actors)
            .map(([g, l]) => {
            const prevL = prev?.actors?.[g];
            const rows = l
                .map((a, i) => (!prevL || !prevL[i] || !rowEq(a, prevL[i]) ? `#${i}:${fmtObj(a)}` : null))
                .filter((x) => x !== null);
            return rows.length > 0 ? fmtTable(g, rows) : null;
        })
            .filter((x) => x !== null);
        if (groups.length > 0)
            parts.push(`${c.d}${groups.join(multiline ? "\n        " : " ")}${c.r}`);
    }
    if (snap.records) {
        const tables = Object.entries(snap.records)
            .map(([r, l]) => {
            const prevL = prev?.records?.[r];
            const rows = l
                .map((row, i) => (!prevL || !prevL[i] || !rowEq(row, prevL[i]) ? `[${i}]:${fmtObj(row)}` : null))
                .filter((x) => x !== null);
            return rows.length > 0 ? fmtTable(r, rows) : null;
        })
            .filter((x) => x !== null);
        if (tables.length > 0)
            parts.push(`${c.d}${tables.join(multiline ? "\n        " : " ")}${c.r}`);
    }
    if (parts.length === 0)
        return `${c.d}(unchanged)${c.r}`;
    const flat = parts.join(" ");
    if (multiline && parts.length > 1 && (flat.length > 110 || flat.includes("\n"))) {
        return `${parts[0]}\n        ${parts.slice(1).join("\n        ")}`;
    }
    return flat;
};
const fmtCall = (action, actor, args) => `${actor ? `[${actor}] ` : ""}${action}(${args ? Object.entries(args).map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v) : v}`).join(",") : ""})`;
function printReport(r, quiet = false, maxDepthOpt, kInduction = 3) {
    const maxDepth = r.maxDepth ?? maxDepthOpt ?? 6;
    const relRaw = path.relative(process.cwd(), r.filePath);
    const rel = relRaw.startsWith("..") ? path.basename(r.filePath) : relRaw;
    const assumedCount = Object.keys(r.assumedParams ?? {}).length;
    const freeParamCount = Math.max(0, r.paramCount - assumedCount);
    const paramMeta = r.paramCount === 0
        ? []
        : assumedCount === 0
            ? [`${r.paramCount} symbolic ${r.paramCount === 1 ? "param" : "params"}`]
            : freeParamCount === 0
                ? [`${assumedCount} assumed ${assumedCount === 1 ? "param" : "params"}`]
                : [`${freeParamCount} symbolic, ${assumedCount} assumed params`];
    const meta = [
        `${r.stateCount} ${r.stateCount === 1 ? "state" : "states"}`, `${r.transitionCount} ${r.transitionCount === 1 ? "transition" : "transitions"}`,
        ...paramMeta,
        ...(r.derivedCount ? [`${r.derivedCount} derived`] : []),
        ...(r.actorSummary.length ? [`actors: ${r.actorSummary.join(", ")}`] : []),
        ...(r.recordSummary?.length ? [`records: ${r.recordSummary.join(", ")}`] : []),
        ...(r.excludedTransitions?.length ? [`excluding: ${r.excludedTransitions.join(", ")}`] : []),
        `max-depth ${maxDepth}`,
        r.solver,
    ];
    console.log(`\n${c.b}${c.cy}▸ ${r.flowName}${c.r} ${c.d}(${rel} · ${meta.join(" · ")})${c.r}`);
    const assumeEntries = Object.entries(r.assumedParams ?? {});
    const assumeScope = assumeEntries.length > 0
        ? `under --assume ${assumeEntries.map(([k, v]) => `${k}=${v}`).join(",")} · ${assumeEntries.length >= r.paramCount ? "∀ inputs" : "∀ free params/inputs"}, ∞ steps`
        : "∀ params/inputs, ∞ steps";
    const exclScope = r.excludedTransitions?.length ? ` · excluding ${r.excludedTransitions.join(",")}` : "";
    for (const res of r.results) {
        if (res.status === "proven") {
            if (res.vacuousByAssume) {
                console.log(`  ${c.y}✓ PROVEN${c.r}  ${c.b}${res.name}${c.r} ${c.y}(vacuous under --assume · ${res.durationMs}ms)${c.r}${quiet ? "" : `\n    ${c.d}rule: ${res.source}${c.r}`}`);
            }
            else {
                const kParts = [];
                if (res.proofMethod === "k-induction")
                    kParts.push(`${res.kInductionDepth}-induction`);
                if (res.proofMethod === "spacer-pdr")
                    kParts.push("spacer-pdr");
                if (res.proofMethod === "houdini-synthesis" && res.autoLemmas?.length) {
                    kParts.push(`auto-lemma: ${res.autoLemmas.join(", ")}`);
                }
                if (res.provedJointlyWith?.length) {
                    kParts.push(`jointly with: ${res.provedJointlyWith.join(", ")}`);
                }
                const kTag = kParts.length > 0 ? ` · ${kParts.join(" · ")}` : "";
                console.log(`  ${c.g}✓ PROVEN${c.r}  ${c.b}${res.name}${c.r} ${c.d}(${assumeScope}${exclScope}${kTag} · ${res.durationMs}ms)${c.r}${quiet ? "" : `\n    ${c.d}rule: ${res.source}${c.r}`}`);
            }
        }
        else if (res.status === "violated") {
            console.log(`  ${c.red}✗ VIOLATED${c.r}  ${c.b}${res.name}${c.r} ${c.d}(${res.durationMs}ms)${c.r}${quiet ? "" : `\n    ${c.d}rule: ${res.source}${c.r}`}`);
            if (res.trace) {
                const pTxt = Object.keys(res.trace.params).length ? ` with params ${fmtObj(res.trace.params)}` : "";
                const initNote = res.trace.steps.length === 0 ? " (violated in initial state)" : "";
                const hiddenInitRows = quiet && res.trace.steps.length > 0
                    ? Object.values(res.trace.initial.actors ?? {}).reduce((a, l) => a + l.length, 0) +
                        Object.values(res.trace.initial.records ?? {}).reduce((a, l) => a + l.length, 0)
                    : 0;
                const initDisplay = hiddenInitRows > 0
                    ? `${fmtObj(res.trace.initial.s)} ${c.d}(${hiddenInitRows} actor/record rows omitted in --quiet)${c.r}`
                    : fmtSnap(res.trace.initial, undefined, true);
                console.log(`    ${c.red}Counterexample found by Z3${pTxt}${initNote}:${c.r}\n      0. init → ${initDisplay}`);
                res.trace.steps.forEach((st, i) => {
                    const prevSnap = i === 0 ? res.trace.initial : res.trace.steps[i - 1].snapshot;
                    const mark = i === res.trace.steps.length - 1 ? ` ${c.red}← BREAKS ${res.name}${c.r}` : "";
                    console.log(`      ${i + 1}. ${fmtCall(st.action, st.actorLabel, st.args)} → ${fmtSnap(st.snapshot, prevSnap)}${mark}`);
                });
            }
            if (res.replay?.status === "confirmed")
                console.log(`    ${c.g}✓ replay confirmed${c.r} ${c.d}(re-executed through real JS runtime; exact match)${c.r}`);
            else if (res.replay?.status === "mismatch")
                console.log(`    ${c.red}⚠ TRANSLATOR MISMATCH ${res.replay.reason}${c.r}`);
        }
        else {
            console.log(`  ${c.y}! NOT INDUCTIVE${c.r}  ${c.b}${res.name}${c.r} ${c.d}(${res.durationMs}ms)${c.r}`);
            if (res.inductiveWitness) {
                const w = res.inductiveWitness;
                const pTxt = Object.keys(w.params).length ? ` with params ${fmtObj(w.params)}` : "";
                const beforeStr = fmtSnapPlain(w.before);
                if (beforeStr.length > 100) {
                    console.log(`    ${c.d}spurious step${pTxt}: ${fmtCall(w.action, w.actorLabel, w.args)}\n      from ${beforeStr}${c.r}`);
                }
                else {
                    console.log(`    ${c.d}spurious step${pTxt}: ${fmtCall(w.action, w.actorLabel, w.args)} from ${beforeStr}${c.r}`);
                }
            }
            if (res.suggestedLemmas?.length) {
                console.log(`    ${c.cy}suggested helper(s):${c.r} ${res.suggestedLemmas.join(", ")}`);
            }
            console.log(`    ${c.y}⚠ NOT PROVEN — a real bug may still exist beyond --max-depth ${maxDepth}${c.r} ${c.d}(k-induction tried up to k=${Math.min(kInduction, maxDepth)}; re-run with --max-depth ${Math.max(12, maxDepth + 4)} or add a strengthening helper invariant)${c.r}`);
            if (res.houdiniStats) {
                console.log(`    ${c.d}synthesis: tried ${res.houdiniStats.candidatesTried} candidate(s), ${res.houdiniStats.surviving} inductive (${res.houdiniStats.rounds} round(s)), still not sufficient${c.r}`);
            }
        }
    }
    const dead = r.reachability.filter((x) => !x.reachable && !x.disabledByAssume && !x.disabledByExclude && !x.unreachableDueToExclude);
    const disabledByAssume = r.reachability.filter((x) => !x.reachable && x.disabledByAssume);
    const disabledByExclude = r.reachability.filter((x) => !x.reachable && x.disabledByExclude);
    const unreachDueToExcl = r.reachability.filter((x) => !x.reachable && x.unreachableDueToExclude);
    if (r.reachability.length) {
        if (dead.length === 0 && disabledByAssume.length === 0 && disabledByExclude.length === 0 && unreachDueToExcl.length === 0) {
            const partialExcl = (r.excludedTransitions ?? []).filter((e) => e.includes("["));
            const partialNote = partialExcl.length > 0 ? ` ${c.d}(partial --exclude active: ${partialExcl.join(", ")})${c.r}` : "";
            console.log(`  ${c.g}✓ ANTI-VACUITY${c.r}  All ${r.reachability.length} transitions verified reachable from init${partialNote}`);
        }
        else {
            const notes = [];
            if (disabledByAssume.length > 0)
                notes.push(`${disabledByAssume.length} disabled by --assume: ${disabledByAssume.map((d) => d.transition).join(", ")}`);
            if (disabledByExclude.length > 0)
                notes.push(`${disabledByExclude.length} excluded: ${disabledByExclude.map((d) => d.transition).join(", ")}`);
            if (unreachDueToExcl.length > 0)
                notes.push(`${unreachDueToExcl.length} unreachable due to exclusions: ${unreachDueToExcl.map((d) => d.transition).join(", ")}`);
            if (notes.length > 0) {
                const activeReachable = r.reachability.length - dead.length - disabledByAssume.length - disabledByExclude.length - unreachDueToExcl.length;
                const badge = disabledByAssume.length > 0 ? `${c.y}⚠ ANTI-VACUITY${c.r}` : `${c.g}✓ ANTI-VACUITY${c.r}`;
                console.log(`  ${badge}  ${activeReachable}/${r.reachability.length} reachable (${notes.join("; ")})`);
            }
            dead.forEach((d) => console.log(`  ${c.y}⚠ DEAD TRANSITION${c.r}  ${c.b}${d.transition}${c.r} ${c.d}(not reached within --max-depth ${maxDepth}; raise --max-depth if deeper)${c.r}`));
        }
    }
    if (r.smtFiles?.length)
        console.log(`  ${c.cy}⎙ SMT-LIB2${c.r}  Exported ${r.smtFiles.length} proof obligation(s)`);
    const proven = r.results.filter((x) => x.status === "proven").length;
    const vacuous = r.results.filter((x) => x.vacuousByAssume).length;
    const ok = proven === r.results.length && dead.length === 0;
    const vacNote = vacuous > 0 ? ` (${vacuous} vacuous under --assume)` : "";
    console.log(`  ${ok ? c.g : c.red}${proven}/${r.results.length} invariants proven${vacNote}${dead.length ? `, ${dead.length} dead transition(s)` : ""}${c.r} ${c.d}(${r.totalDurationMs}ms)${c.r}`);
    if (r.boolParamSplits?.length) {
        for (const sp of r.boolParamSplits) {
            const oppTxt = sp.oppositeAllProven
                ? `${c.g}${sp.oppositeValue} → ${sp.oppositeProven}/${sp.oppositeTotal} proven${c.r}`
                : `${c.y}${sp.oppositeValue} → ${sp.oppositeProven}/${sp.oppositeTotal} proven${c.r}`;
            console.log(`  ${c.cy}↳ param ${sp.param}:${c.r} ${c.red}${sp.violatedValue} → violated${c.r} · ${oppTxt} ${c.d}(use --assume ${sp.param}=${sp.oppositeValue})${c.r}`);
        }
    }
}
function fmtSnapPlain(snap) {
    const parts = [fmtObj(snap.s)];
    if (snap.actors) {
        parts.push(Object.entries(snap.actors).map(([g, l]) => `${g}=[${l.map((a, i) => `#${i}:${fmtObj(a)}`).join(", ")}]`).join(" "));
    }
    if (snap.records) {
        parts.push(Object.entries(snap.records).map(([r, l]) => `${r}=[${l.map((row, i) => `[${i}]:${fmtObj(row)}`).join(", ")}]`).join(" "));
    }
    return parts.join(" ");
}
function formatVerifyMarkdown(reports, anchorReport, bypassReport) {
    const lines = ["### `invar-ts` Formal Verification Report", ""];
    for (const r of reports) {
        const relRaw = path.relative(process.cwd(), r.filePath);
        const rel = relRaw.startsWith("..") ? path.basename(r.filePath) : relRaw;
        const dead = r.reachability.filter((x) => !x.reachable && !x.disabledByAssume && !x.disabledByExclude && !x.unreachableDueToExclude);
        const proven = r.results.filter((x) => x.status === "proven").length;
        const icon = proven === r.results.length && dead.length === 0 ? "✅" : "❌";
        lines.push(`#### ${icon} ${r.flowName} (\`${rel}\` · ${r.totalDurationMs}ms · ${r.solver})`);
        lines.push("| Invariant | Status | Details |", "|---|---|---|");
        for (const res of r.results) {
            const badge = res.status === "proven"
                ? (res.proofMethod === "k-induction" ? `✅ Proven (${res.kInductionDepth}-ind)` : res.proofMethod === "spacer-pdr" ? "✅ Proven (spacer)" : "✅ Proven")
                : res.status === "violated" ? "❌ Violated" : "⚠️ Not inductive";
            const detail = res.repairHint ? res.repairHint : `\`${res.source}\``;
            lines.push(`| \`${res.name}\` | ${badge} | ${detail} |`);
        }
        const violatedWithTrace = r.results.filter((x) => x.status === "violated" && x.trace);
        for (const res of violatedWithTrace) {
            const trace = res.trace;
            const pTxt = Object.keys(trace.params).length ? ` with params \`${fmtObj(trace.params)}\`` : "";
            lines.push("");
            lines.push(`<details open><summary><strong>Counterexample for <code>${res.name}</code></strong>${pTxt}</summary>`);
            lines.push("");
            lines.push("```text");
            lines.push(`0. init -> ${fmtSnapPlain(trace.initial)}`);
            trace.steps.forEach((st, i) => {
                const mark = i === trace.steps.length - 1 ? ` <- BREAKS ${res.name}` : "";
                lines.push(`${i + 1}. ${fmtCall(st.action, st.actorLabel, st.args)} -> ${fmtSnapPlain(st.snapshot)}${mark}`);
            });
            if (res.replay?.status === "confirmed") {
                lines.push("✓ replay confirmed (re-executed through real JS runtime; exact match)");
            }
            lines.push("```");
            lines.push("");
            lines.push(`Export a regression test: \`npx invar-ts verify ${rel} --emit-tests ./tests\``);
            lines.push("</details>");
        }
        if (dead.length)
            lines.push("", `> ⚠️ Dead transitions: ${dead.map((d) => `\`${d.transition}\``).join(", ")}`);
        lines.push("");
    }
    if (anchorReport && anchorReport.checked > 0) {
        if (anchorReport.ok) {
            lines.push(`✅ **Source Anchors:** All ${anchorReport.checked} anchor(s) verified clean.`);
        }
        else {
            lines.push(`❌ **Source Anchors:** ${anchorReport.failed}/${anchorReport.checked} anchor(s) drifted:`);
            for (const item of anchorReport.items.filter((x) => x.status !== "ok")) {
                lines.push(`- **${item.flowName}** (\`${item.owner}\`): ${item.message}`);
            }
        }
        lines.push("");
    }
    if (bypassReport && bypassReport.rulesChecked > 0) {
        if (bypassReport.ok) {
            lines.push(`✅ **Write-Path Bypasses:** All ${bypassReport.verifiedSites} mutation(s) across ${bypassReport.rulesChecked} protected table rule(s) verified.`);
        }
        else {
            lines.push(`❌ **Write-Path Bypasses:** ${bypassReport.bypasses} unguarded mutation(s) bypass verified transitions:`);
            for (const item of bypassReport.items.filter((x) => x.status === "bypass")) {
                const fn = item.enclosingFunction ? ` in \`${item.enclosingFunction}()\`` : "";
                lines.push(`- \`${item.relPath}:${item.line}\`${fn}: ${item.reason}`);
            }
        }
        lines.push("");
    }
    return lines.join("\n");
}
function printDiff(diff) {
    console.log(`\n${c.b}${c.m}⇄ Semantic Invariant Diff${c.r} ${c.d}(${diff.baseLabel} → ${diff.headLabel} · ${diff.durationMs}ms)${c.r}`);
    for (const e of diff.entries) {
        if (e.status === "equivalent")
            console.log(`  ${c.g}≡ EQUIVALENT${c.r}    ${c.b}${e.name}${c.r}`);
        else if (e.status === "strengthened")
            console.log(`  ${c.cy}↑ STRENGTHENED${c.r}  ${c.b}${e.name}${c.r}\n    ${c.d}base: ${e.baseSource}\n    head: ${e.headSource}${c.r}`);
        else if (e.status === "added")
            console.log(`  ${c.g}+ ADDED${c.r}         ${c.b}${e.name}${c.r}\n    ${c.d}rule: ${e.headSource}${c.r}`);
        else if (e.status === "removed")
            console.log(`  ${c.red}⚠ REMOVED${c.r}       ${c.b}${e.name}${c.r} ${c.red}(guarantee deleted!)${c.r}\n    ${c.d}was:  ${e.baseSource}${c.r}`);
        else {
            console.log(`  ${c.red}${e.status === "weakened" ? "⚠ WEAKENED" : "⚠ INCOMPARABLE"}${c.r}     ${c.b}${e.name}${c.r}\n    ${c.d}base: ${e.baseSource}\n    head: ${e.headSource}${c.r}`);
            if (e.weakeningWitness) {
                const pTxt = Object.keys(e.weakeningWitness.params).length ? `params=${fmtObj(e.weakeningWitness.params)} ` : "";
                console.log(`    ${c.red}State now allowed by head:${c.r} ${pTxt}${fmtSnap(e.weakeningWitness.snapshot)}`);
            }
        }
    }
}
function formatDiffMarkdown(diffs) {
    if (!diffs.length)
        return "### `invar-ts` Semantic Diff\n\n✅ No previously committed `*.flow.ts` invariants changed.\n";
    const lines = ["### `invar-ts` Semantic Invariant Diff", ""];
    for (const d of diffs) {
        lines.push(`#### \`${d.baseLabel}\` → \`${d.headLabel}\` (${d.durationMs}ms)`);
        lines.push("| Invariant | Change | Notes |", "|---|---|---|");
        for (const e of d.entries) {
            const icon = { equivalent: "✅ Equivalent", strengthened: "⬆️ Strengthened", added: "➕ Added", weakened: "🚨 Weakened", removed: "🚨 Removed", incomparable: "🚨 Incomparable" }[e.status];
            const note = e.weakeningWitness
                ? `Allowed by head: \`${Object.keys(e.weakeningWitness.params).length ? `params=${fmtObj(e.weakeningWitness.params)} ` : ""}${fmtSnapPlain(e.weakeningWitness.snapshot)}\``
                : e.headSource ? `\`${e.headSource}\`` : `Was: \`${e.baseSource}\``;
            lines.push(`| \`${e.name}\` | ${icon} | ${note} |`);
        }
        lines.push("");
    }
    return lines.join("\n");
}
function readGit(ref, rel) {
    try {
        return execFileSync("git", ["show", `${ref}:${rel.split(path.sep).join("/")}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    }
    catch {
        return null;
    }
}
async function runWatch(files, opts) {
    const runOnce = async (trigger) => {
        const t0 = performance.now();
        if (trigger)
            console.log(`\n${c.d}[${new Date().toLocaleTimeString()}] Changed ${path.relative(process.cwd(), trigger)} — re-verifying...${c.r}`);
        try {
            const reports = await verifyFlowFiles(files, opts);
            reports.forEach((r) => printReport(r, opts.quiet, opts.maxDepth, opts.kInduction));
            console.log(`${c.d}Watching ${files.length} flow file(s) (${Math.round(performance.now() - t0)}ms) · Ctrl+C to exit${c.r}`);
        }
        catch (err) {
            console.error(`${c.red}Parse/verify error:${c.r} ${err instanceof Error ? err.message : String(err)}`);
        }
    };
    await runOnce();
    let timer;
    const watchers = files.map((f) => fs.watch(f, () => {
        clearTimeout(timer);
        timer = setTimeout(() => { void runOnce(f); }, 60);
    }));
    const cleanup = async () => { watchers.forEach((w) => w.close()); await shutdownZ3(); process.exit(0); };
    process.on("SIGINT", () => { void cleanup(); });
    process.on("SIGTERM", () => { void cleanup(); });
    await new Promise(() => { });
}
async function main() {
    const raw = process.argv.slice(2);
    const pkgPath = path.resolve(import.meta.dirname, "../package.json");
    const pkgVersion = (() => {
        try {
            return JSON.parse(fs.readFileSync(pkgPath, "utf8")).version ?? "0.8.0";
        }
        catch {
            return "0.8.0";
        }
    })();
    if (raw.includes("--version") || raw.includes("-v")) {
        console.log(pkgVersion);
        process.exit(0);
    }
    if (!raw.length || raw.includes("--help") || raw.includes("-h")) {
        console.log(`\n${c.b}invar-ts${c.r} — Zero-ceremony formal invariants, stack-agnostic static & Z3 verification, MCP server & CI guardrails\n\n  invar status [dir] [--by rule|entity|handler] [--opaque] [--rules <file>] [--no-z3] [--include-tests] [--sarif [file]] [--json]\n  invar rules [dir] [--rules <file>] [--no-z3] [--json]\n  invar infer [dir] [entity.field] [--write [file]] [--no-z3] [--json]\n  invar verify [dir | files...] [--rules <file>] [--baseline [file]] [--update-baseline [file]] [--strict] [--no-z3] [--sarif [file]] [--json|--markdown]\n  invar diff --baseline <file> [dir] [--rules <file>] [--no-z3] [--json]\n  invar diff <base.flow.ts> <head.flow.ts> [--json|--markdown]\n  invar diff <git-ref> [files...] [--json|--markdown]\n  invar init [template] [--list] [--dir <dir>] [--ci] [--agent [claude|cursor|codex|t3|all]] [--force] [--json]\n  invar check-bypasses [files...] [--protect table[:col1,col2]] [--cwd <dir>] [--json|--markdown]\n  invar check-anchors [files...] [--stamp|--update] [--hash-length N] [--cwd <dir>] [--json]\n  invar watch [files...] [--max-depth N] [--k-induction N] [--quiet|-q]\n  invar setup [claude|cursor|codex|t3|all] [--write] [--skill]\n  invar mcp\n`);
        process.exit(0);
    }
    let json = false, markdown = false, quiet = false, checkReachability = true, replay = true, spacer = true, checkAnchorsFlag = false, checkBypassesFlag = false, stampAnchorsFlag = false, writeSetup = false, printSkill = false, expectViolated = false, kInduction = 3;
    let statusBy = "rule";
    let opaqueOnly = false;
    let strictMode = false;
    let noZ3 = false;
    let includeTests = false;
    let rulesFileOpt;
    let baselineFileOpt;
    let updateBaselineFileOpt;
    let inferWritePath;
    const onlyRules = [];
    const protectRules = [];
    let initList = false, initCi = false, initForce = false;
    let initDir;
    let initAgent;
    let hashLength;
    let sarifEnabled = false;
    let sarifFile;
    let maxDepth;
    let spacerTimeoutMs;
    let anchorCwd;
    let emitSmtDir;
    let emitTestsDir;
    let testRunner = "vitest";
    const assume = {};
    const excludeList = [];
    const parseExcludeList = (rawSpec) => {
        for (const name of rawSpec.split(",").map((s) => s.trim()).filter(Boolean))
            excludeList.push(name);
    };
    const parseAssumePairs = (rawSpec) => {
        for (const pair of rawSpec.split(",").filter(Boolean)) {
            const eq = pair.indexOf("=");
            if (eq <= 0) {
                console.error(`Invalid --assume "${pair}". Expected key=value (e.g. --assume fixEnabled=true).`);
                process.exit(1);
            }
            const k = pair.slice(0, eq).trim();
            const v = pair.slice(eq + 1).trim();
            assume[k] = v === "true" ? true : v === "false" ? false : /^-?\d+$/.test(v) ? Number(v) : v;
        }
    };
    const pos = [];
    for (let i = 0; i < raw.length; i++) {
        const a = raw[i];
        if (a === "--json")
            json = true;
        else if (a === "--markdown")
            markdown = true;
        else if (a === "--quiet" || a === "-q")
            quiet = true;
        else if (a === "--no-reachability")
            checkReachability = false;
        else if (a === "--no-replay")
            replay = false;
        else if (a === "--no-spacer")
            spacer = false;
        else if (a === "--spacer-timeout")
            spacerTimeoutMs = Number(raw[++i]);
        else if (a === "--check-anchors")
            checkAnchorsFlag = true;
        else if (a === "--check-bypasses")
            checkBypassesFlag = true;
        else if (a === "--protect") {
            checkBypassesFlag = true;
            protectRules.push(parseProtectFlagSpec(raw[++i] ?? ""));
        }
        else if (a.startsWith("--protect=")) {
            checkBypassesFlag = true;
            protectRules.push(parseProtectFlagSpec(a.slice("--protect=".length)));
        }
        else if (a === "--stamp" || a === "--update")
            stampAnchorsFlag = true;
        else if (a === "--hash-length")
            hashLength = Number(raw[++i]);
        else if (a === "--cwd")
            anchorCwd = path.resolve(process.cwd(), raw[++i]);
        else if (a === "--expect-violated")
            expectViolated = true;
        else if (a === "--opaque")
            opaqueOnly = true;
        else if (a === "--strict")
            strictMode = true;
        else if (a === "--no-z3")
            noZ3 = true;
        else if (a === "--include-tests")
            includeTests = true;
        else if (a === "--by") {
            const val = raw[++i];
            if (val !== "rule" && val !== "entity" && val !== "handler") {
                console.error(`Invalid --by "${val}". Expected rule, entity, or handler.`);
                process.exit(1);
            }
            statusBy = val;
        }
        else if (a.startsWith("--by=")) {
            const val = a.slice("--by=".length);
            if (val !== "rule" && val !== "entity" && val !== "handler") {
                console.error(`Invalid --by "${val}". Expected rule, entity, or handler.`);
                process.exit(1);
            }
            statusBy = val;
        }
        else if (a === "--rules")
            rulesFileOpt = raw[++i];
        else if (a.startsWith("--rules="))
            rulesFileOpt = a.slice("--rules=".length);
        else if (a === "--only")
            onlyRules.push(...(raw[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
        else if (a.startsWith("--only="))
            onlyRules.push(...a.slice("--only=".length).split(",").map((s) => s.trim()).filter(Boolean));
        else if (a === "--baseline") {
            const next = raw[i + 1];
            if (next && !next.startsWith("-") && (next.endsWith(".json") || fs.existsSync(next))) {
                baselineFileOpt = next;
                i++;
            }
            else {
                baselineFileOpt = "invar.baseline.json";
            }
        }
        else if (a.startsWith("--baseline="))
            baselineFileOpt = a.slice("--baseline=".length) || "invar.baseline.json";
        else if (a === "--update-baseline") {
            const next = raw[i + 1];
            if (next && !next.startsWith("-") && next.endsWith(".json")) {
                updateBaselineFileOpt = next;
                i++;
            }
            else {
                updateBaselineFileOpt = "invar.baseline.json";
            }
        }
        else if (a.startsWith("--update-baseline="))
            updateBaselineFileOpt = a.slice("--update-baseline=".length) || "invar.baseline.json";
        else if (a === "--write") {
            writeSetup = true;
            const next = raw[i + 1];
            if (next && !next.startsWith("-") && next.endsWith(".ts")) {
                inferWritePath = next;
                i++;
            }
        }
        else if (a === "--skill")
            printSkill = true;
        else if (a === "--list")
            initList = true;
        else if (a === "--ci")
            initCi = true;
        else if (a === "--force")
            initForce = true;
        else if (a === "--dir")
            initDir = raw[++i];
        else if (a.startsWith("--dir="))
            initDir = a.slice("--dir=".length);
        else if (a === "--agent") {
            const next = raw[i + 1];
            if (next && ["claude", "cursor", "codex", "t3", "all"].includes(next)) {
                initAgent = next;
                i++;
            }
            else {
                initAgent = "all";
            }
        }
        else if (a.startsWith("--agent=")) {
            const val = a.slice("--agent=".length);
            if (!["claude", "cursor", "codex", "t3", "all"].includes(val)) {
                console.error(`Invalid --agent "${val}". Expected claude, cursor, codex, t3, or all.`);
                process.exit(1);
            }
            initAgent = val;
        }
        else if (a === "--sarif") {
            sarifEnabled = true;
            const next = raw[i + 1];
            if (next && !next.startsWith("-") && !next.endsWith(".flow.ts")) {
                sarifFile = path.resolve(process.cwd(), next);
                i++;
            }
            else if (next === "-") {
                i++;
            }
        }
        else if (a.startsWith("--sarif=")) {
            sarifEnabled = true;
            const val = a.slice("--sarif=".length);
            if (val && val !== "-")
                sarifFile = path.resolve(process.cwd(), val);
        }
        else if (a === "--assume")
            parseAssumePairs(raw[++i] ?? "");
        else if (a.startsWith("--assume="))
            parseAssumePairs(a.slice("--assume=".length));
        else if (a === "--exclude")
            parseExcludeList(raw[++i] ?? "");
        else if (a.startsWith("--exclude="))
            parseExcludeList(a.slice("--exclude=".length));
        else if (a === "--emit-smt")
            emitSmtDir = path.resolve(process.cwd(), raw[++i]);
        else if (a === "--emit-tests")
            emitTestsDir = path.resolve(process.cwd(), raw[++i]);
        else if (a === "--test-runner") {
            const val = raw[++i];
            if (val !== "vitest" && val !== "node") {
                console.error(`Invalid --test-runner "${val}". Expected "vitest" or "node".`);
                process.exit(1);
            }
            testRunner = val;
        }
        else if (a === "--max-depth")
            maxDepth = Number(raw[++i]);
        else if (a === "--k-induction")
            kInduction = Number(raw[++i]);
        else if (a.startsWith("-")) {
            console.error(`Unknown option "${a}". Run "invar --help" to see supported flags.`);
            process.exit(1);
        }
        else
            pos.push(a);
    }
    const assumeOpt = Object.keys(assume).length > 0 ? assume : undefined;
    const excludeOpt = excludeList.length > 0 ? excludeList : undefined;
    const [cmd, ...rest] = pos;
    if (cmd === "mcp") {
        await runMcpServer();
        return;
    }
    const resolveProjectDir = (arg) => arg && fs.existsSync(path.resolve(arg)) && fs.statSync(path.resolve(arg)).isDirectory()
        ? path.resolve(arg)
        : anchorCwd ?? process.cwd();
    if (cmd === "status" || cmd === "rules" || cmd === "infer") {
        const firstIsDir = Boolean(rest[0] && fs.existsSync(path.resolve(rest[0])) && fs.statSync(path.resolve(rest[0])).isDirectory());
        const targetDir = firstIsDir ? path.resolve(rest[0]) : anchorCwd ?? process.cwd();
        const targetFilter = firstIsDir ? rest[1] : rest[0];
        const analysis = await runProjectAnalysis({
            rootDir: targetDir,
            rulesFile: rulesFileOpt,
            includeTests,
            noZ3,
            only: onlyRules.length ? onlyRules : undefined,
        });
        if (cmd === "infer") {
            let inferred = analysis.inferred;
            if (targetFilter) {
                const [ent, field] = targetFilter.split(".");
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
            const rendered = renderInferredRulesTs(inferred, { includeGoverned: Boolean(targetFilter) });
            if (writeSetup) {
                const outFile = path.resolve(targetDir, inferWritePath ?? "invar.rules.ts");
                fs.mkdirSync(path.dirname(outFile), { recursive: true });
                fs.writeFileSync(outFile, rendered, "utf8");
                if (json)
                    console.log(JSON.stringify({ ok: true, file: outFile, inferred }, null, 2));
                else
                    console.log(`\n${c.g}✓ Wrote inferred rules to ${path.relative(process.cwd(), outFile) || outFile}${c.r}\n`);
            }
            else if (json) {
                console.log(JSON.stringify({ inferred, source: rendered }, null, 2));
            }
            else {
                process.stdout.write(rendered);
            }
            await shutdownZ3();
            return;
        }
        if (sarifEnabled) {
            const sarifJson = `${formatSarifV09(analysis.report, { toolVersion: pkgVersion })}\n`;
            if (sarifFile) {
                fs.mkdirSync(path.dirname(sarifFile), { recursive: true });
                fs.writeFileSync(sarifFile, sarifJson, "utf8");
            }
            else if (!json) {
                console.log(sarifJson);
            }
        }
        if (json) {
            console.log(JSON.stringify({ ...analysis.report, ...(analysis.constantHydrates.length ? { constantHydrates: analysis.constantHydrates } : {}) }, null, 2));
        }
        else if (!sarifEnabled || sarifFile) {
            const text = cmd === "rules"
                ? formatRules(analysis.report, { color: useColor })
                : formatStatus(analysis.report, { color: useColor, by: statusBy, opaque: opaqueOnly });
            console.log(`\n${text}`);
            if (analysis.constantHydrates.length > 0) {
                console.log(`\n${c.y}Legacy constant-hydrate lint (${analysis.constantHydrates.length}):${c.r}`);
                for (const h of analysis.constantHydrates) {
                    console.log(`  ${c.y}⚠${c.r} ${h.file}:${h.line} — ${h.message}`);
                }
            }
            if (sarifFile) {
                console.log(`\n  ${c.cy}⎙ SARIF${c.r}  Wrote SARIF 2.1.0 report to ${c.d}${path.relative(process.cwd(), sarifFile) || sarifFile}${c.r}`);
            }
            console.log("");
        }
        await shutdownZ3();
        return;
    }
    if (cmd === "init") {
        if (initList) {
            if (json) {
                console.log(JSON.stringify(STARTER_TEMPLATES.map(({ id, fileName, title, summary }) => ({ id, fileName, title, summary })), null, 2));
            }
            else {
                console.log(`\n${c.b}invar-ts starter templates${c.r}\n`);
                for (const t of STARTER_TEMPLATES) {
                    console.log(`  ${c.cy}${t.id.padEnd(16)}${c.r} ${c.b}${t.title}${c.r}`);
                    console.log(`                   ${c.d}${t.summary}${c.r}`);
                }
                console.log(`\n  Usage: npx invar-ts init <template> [--dir flows] [--ci] [--agent all]\n`);
            }
            return;
        }
        const targetCwd = anchorCwd ?? process.cwd();
        const res = runInit({
            cwd: targetCwd,
            template: rest[0],
            dir: initDir,
            ci: initCi,
            agent: initAgent,
            force: initForce,
        });
        if (json) {
            console.log(JSON.stringify(res, null, 2));
        }
        else {
            console.log(`\n${c.b}${c.g}✓ invar-ts initialized${c.r} ${c.d}(template: ${res.template})${c.r}\n`);
            for (const f of res.files) {
                const rel = path.relative(targetCwd, f.path) || f.path;
                const badge = f.status === "skipped" ? `${c.y}[skipped]${c.r}` : `${c.g}[${f.status}]${c.r}`;
                console.log(`  ${badge} ${rel}`);
            }
            if (res.setup) {
                console.log("");
                console.log(formatSetupSummary(res.setup, targetCwd, true));
            }
            console.log(`\n  Next: ${c.cy}npx invar-ts verify${c.r}\n`);
        }
        return;
    }
    if (cmd === "setup") {
        if (printSkill) {
            process.stdout.write(readBundledSkill());
            return;
        }
        const rawTarget = rest[0] ?? "all";
        if (!["claude", "cursor", "codex", "t3", "all"].includes(rawTarget)) {
            console.error(`Invalid setup target "${rawTarget}". Expected claude, cursor, codex, t3, or all.`);
            process.exit(1);
        }
        const result = runSetup({ target: rawTarget, write: writeSetup, cwd: process.cwd() });
        if (json)
            console.log(JSON.stringify(result, null, 2));
        else
            console.log(`\n${formatSetupSummary(result, process.cwd(), writeSetup)}\n`);
        return;
    }
    if (cmd === "diff") {
        if (baselineFileOpt) {
            const targetDir = resolveProjectDir(rest[0]);
            const basePath = path.resolve(targetDir, baselineFileOpt);
            const baseline = readBaseline(basePath);
            if (!baseline) {
                console.error(`Baseline file not found: ${basePath}`);
                process.exit(1);
            }
            const analysis = await runProjectAnalysis({ rootDir: targetDir, rulesFile: rulesFileOpt, includeTests, noZ3, only: onlyRules.length ? onlyRules : undefined });
            const diff = diffAgainstBaseline(analysis.report, baseline);
            if (json)
                console.log(JSON.stringify({ diff, report: analysis.report }, null, 2));
            else
                console.log(`\n${formatBaselineDiff(diff, analysis.report, { color: useColor })}\n`);
            await shutdownZ3();
            process.exit(diffFails(diff, strictMode ? "warn" : "error") ? 1 : 0);
        }
        if (assumeOpt) {
            console.error(`--assume is not supported by "invar diff" (diff compares invariant predicates symbolically).`);
            process.exit(1);
        }
        const diffs = [];
        if (rest.length === 2 && fs.existsSync(path.resolve(rest[0])) && fs.existsSync(path.resolve(rest[1]))) {
            diffs.push(await diffFlowFiles(path.resolve(rest[0]), path.resolve(rest[1])));
        }
        else {
            const [ref, ...fileArgs] = rest;
            const files = fileArgs.length ? fileArgs.map((p) => path.resolve(p)) : discoverFlowFiles(process.cwd());
            for (const f of files) {
                const rel = path.relative(process.cwd(), f);
                const base = readGit(ref, rel);
                if (base !== null)
                    diffs.push(await diffFlowSources({ source: base, label: `${ref}:${rel}` }, { source: fs.readFileSync(f, "utf8"), label: rel }));
            }
        }
        if (json)
            console.log(JSON.stringify(diffs, null, 2));
        else if (markdown)
            console.log(formatDiffMarkdown(diffs));
        else if (!diffs.length)
            console.log(`\n${c.g}✓ No previously committed *.flow.ts files were modified.${c.r}\n`);
        else {
            diffs.forEach(printDiff);
            console.log("");
        }
        const unsafe = diffs.some((d) => d.entries.some((e) => e.status === "weakened" || e.status === "removed" || e.status === "incomparable"));
        await shutdownZ3();
        process.exit(unsafe ? 1 : 0);
    }
    const printAnchorReport = (ar) => {
        if (ar.checked === 0) {
            console.log(`  ${c.d}No source anchors declared in inspected flow file(s).${c.r}`);
            return;
        }
        if (ar.ok) {
            console.log(`  ${c.g}✓ ANCHORS${c.r}  All ${ar.checked} source anchor(s) verified clean`);
        }
        else {
            console.log(`  ${c.red}✗ ANCHORS${c.r}  ${ar.failed}/${ar.checked} source anchor(s) drifted:`);
            for (const item of ar.items.filter((x) => x.status !== "ok")) {
                console.log(`    ${c.red}•${c.r} ${item.flowName} (${item.owner}): ${item.message}`);
            }
        }
    };
    const printStampReport = (sr) => {
        if (sr.changes.length === 0) {
            console.log(`  ${c.d}No source anchors declared in inspected flow file(s).${c.r}`);
            return;
        }
        console.log(`  ${sr.ok ? c.g + "✓ STAMPED" : c.red + "✗ STAMPED"}${c.r}  ${sr.stamped} updated, ${sr.unchanged} unchanged, ${sr.errors} error(s) across ${sr.filesModified} file(s)`);
        for (const ch of sr.changes) {
            const rel = path.relative(process.cwd(), ch.flowFile) || ch.flowFile;
            if (ch.status === "stamped") {
                console.log(`    ${c.cy}•${c.r} ${rel}:${ch.line}  ${c.d}${ch.previous}${c.r} → ${c.g}${ch.next}${c.r}`);
            }
            else if (ch.status === "error") {
                console.log(`    ${c.red}•${c.r} ${rel}:${ch.line}  ${ch.message}`);
            }
        }
    };
    const printBypassReport = (br) => {
        if (br.rulesChecked === 0) {
            console.log(`  ${c.d}No protected table rules declared (add protects: { table, columns } to a flow, defineLaws(), or pass --protect table:col).${c.r}`);
            return;
        }
        if (br.ok) {
            console.log(`  ${c.g}✓ BYPASSES${c.r}  All ${br.verifiedSites} write site(s) across ${br.rulesChecked} rule(s) verified (${br.scannedFiles} TS files scanned)`);
        }
        else {
            console.log(`  ${c.red}✗ BYPASSES${c.r}  ${br.bypasses} unguarded write bypass(es) found (${br.verifiedSites} verified · ${br.scannedFiles} TS files scanned):`);
            for (const item of br.items.filter((x) => x.status === "bypass")) {
                const fn = item.enclosingFunction ? ` in ${item.enclosingFunction}()` : "";
                console.log(`    ${c.red}•${c.r} ${c.b}${item.relPath}:${item.line}${c.r}${c.d}${fn}${c.r} — ${item.reason}`);
                console.log(`      ${c.d}${item.snippet}${c.r}`);
            }
        }
    };
    if (cmd === "check-bypasses") {
        const targetCwd = anchorCwd ?? process.cwd();
        const flowFiles = rest.length ? rest.map((p) => path.resolve(p)) : discoverFlowFiles(targetCwd);
        const br = checkBypasses({ cwd: targetCwd, flowFiles, extraRules: protectRules });
        if (json)
            console.log(JSON.stringify(br, null, 2));
        else if (markdown)
            console.log(formatVerifyMarkdown([], undefined, br));
        else {
            console.log("");
            printBypassReport(br);
            console.log("");
        }
        process.exit(br.ok ? 0 : 1);
    }
    if (cmd === "check-anchors" || cmd === "stamp-anchors") {
        const files = rest.length ? rest.map((p) => path.resolve(p)) : discoverFlowFiles(process.cwd());
        if (!files.length) {
            console.error("No *.flow.ts files found.");
            process.exit(1);
        }
        if (cmd === "stamp-anchors" || stampAnchorsFlag) {
            const sr = stampSourceAnchors(files, { cwd: anchorCwd ?? process.cwd(), write: true, hashLength });
            if (json)
                console.log(JSON.stringify(sr, null, 2));
            else {
                console.log("");
                printStampReport(sr);
                console.log("");
            }
            process.exit(sr.ok ? 0 : 1);
        }
        const ar = checkSourceAnchors(files, { cwd: anchorCwd ?? process.cwd() });
        if (json)
            console.log(JSON.stringify(ar, null, 2));
        else {
            console.log("");
            printAnchorReport(ar);
            console.log("");
        }
        process.exit(ar.ok ? 0 : 1);
    }
    const fileArgs = cmd === "verify" || cmd === "check" || cmd === "watch" ? rest : pos;
    const isV09Verify = (cmd === "verify" || cmd === "check") &&
        (Boolean(rulesFileOpt || baselineFileOpt || updateBaselineFileOpt || strictMode || noZ3 || opaqueOnly || onlyRules.length) ||
            (fileArgs.length === 1 && fs.existsSync(path.resolve(fileArgs[0])) && fs.statSync(path.resolve(fileArgs[0])).isDirectory()) ||
            (fileArgs.length === 0 && (Boolean(discoverRulesFile(anchorCwd ?? process.cwd())) || discoverFlowFiles(anchorCwd ?? process.cwd()).length === 0)));
    if (isV09Verify) {
        const targetDir = resolveProjectDir(fileArgs[0]);
        const analysis = await runProjectAnalysis({
            rootDir: targetDir,
            rulesFile: rulesFileOpt,
            includeTests,
            noZ3,
            only: onlyRules.length ? onlyRules : undefined,
        });
        if (updateBaselineFileOpt) {
            const outPath = path.resolve(targetDir, updateBaselineFileOpt);
            const b = createBaseline(analysis.report);
            writeBaseline(outPath, b);
            if (json)
                console.log(JSON.stringify({ ok: true, baselineFile: outPath, count: b.entries.length }, null, 2));
            else
                console.log(`\n${c.g}✓ Wrote baseline (${b.entries.length} entries) to ${path.relative(process.cwd(), outPath) || outPath}${c.r}\n`);
            await shutdownZ3();
            process.exit(0);
        }
        if (sarifEnabled) {
            const sarifJson = `${formatSarifV09(analysis.report, { toolVersion: pkgVersion })}\n`;
            if (sarifFile) {
                fs.mkdirSync(path.dirname(sarifFile), { recursive: true });
                fs.writeFileSync(sarifFile, sarifJson, "utf8");
            }
            else if (!json) {
                console.log(sarifJson);
            }
        }
        if (baselineFileOpt) {
            const basePath = path.resolve(targetDir, baselineFileOpt);
            const baseline = readBaseline(basePath);
            if (!baseline) {
                console.error(`Baseline file not found: ${basePath}. Run "invar verify --update-baseline ${baselineFileOpt}" first.`);
                process.exit(1);
            }
            const diff = diffAgainstBaseline(analysis.report, baseline);
            if (json)
                console.log(JSON.stringify({ diff, report: analysis.report }, null, 2));
            else if (!sarifEnabled || sarifFile)
                console.log(`\n${formatBaselineDiff(diff, analysis.report, { color: useColor })}\n`);
            await shutdownZ3();
            process.exit(diffFails(diff, strictMode ? "warn" : "error") ? 1 : 0);
        }
        if (json)
            console.log(JSON.stringify(analysis.report, null, 2));
        else if (!sarifEnabled || sarifFile)
            console.log(`\n${formatVerify(analysis.report, undefined, { color: useColor })}\n`);
        const failedV09 = strictMode
            ? analysis.report.summary.errors > 0 || analysis.report.summary.warnings > 0 || analysis.report.summary.opaqueWrites > 0
            : analysis.report.summary.errors > 0;
        await shutdownZ3();
        process.exit(failedV09 ? 1 : 0);
    }
    const files = fileArgs.length ? fileArgs.map((p) => path.resolve(p)) : discoverFlowFiles(process.cwd());
    if (!files.length) {
        console.error("No *.flow.ts files found.");
        process.exit(1);
    }
    if (cmd === "watch") {
        await runWatch(files, { maxDepth, kInduction, checkReachability, replay, quiet, assume: assumeOpt, excludeTransitions: excludeOpt });
        return;
    }
    const reports = await verifyFlowFiles(files, { maxDepth, kInduction, checkReachability, replay, emitSmtDir, assume: assumeOpt, excludeTransitions: excludeOpt, spacer, spacerTimeoutMs });
    const targetCwd = anchorCwd ?? process.cwd();
    const anchorReport = checkAnchorsFlag ? checkSourceAnchors(files, { cwd: targetCwd }) : undefined;
    const bypassReport = checkBypassesFlag ? checkBypasses({ cwd: targetCwd, flowFiles: files, extraRules: protectRules }) : undefined;
    const emittedTests = emitTestsDir ? writeCounterexampleTests(reports, emitTestsDir, { runner: testRunner }) : [];
    if (sarifEnabled) {
        const sarifDoc = formatVerifySarif(reports, anchorReport, { cwd: targetCwd, version: pkgVersion }, bypassReport);
        const sarifJson = `${JSON.stringify(sarifDoc, null, 2)}\n`;
        if (sarifFile) {
            fs.mkdirSync(path.dirname(sarifFile), { recursive: true });
            fs.writeFileSync(sarifFile, sarifJson, "utf8");
        }
        else if (!json && !markdown) {
            console.log(sarifJson);
        }
    }
    if (json)
        console.log(JSON.stringify(emitTestsDir || anchorReport || bypassReport ? { reports, ...(emittedTests.length ? { emittedTests } : {}), ...(anchorReport ? { anchors: anchorReport } : {}), ...(bypassReport ? { bypasses: bypassReport } : {}) } : reports, null, 2));
    else if (markdown)
        console.log(formatVerifyMarkdown(reports, anchorReport, bypassReport));
    else if (!sarifEnabled || sarifFile) {
        reports.forEach((r) => printReport(r, quiet, maxDepth, kInduction));
        if (anchorReport) {
            console.log("");
            printAnchorReport(anchorReport);
        }
        if (bypassReport) {
            console.log("");
            printBypassReport(bypassReport);
        }
        if (sarifFile) {
            console.log(`  ${c.cy}⎙ SARIF${c.r}  Wrote SARIF 2.1.0 report to ${c.d}${path.relative(process.cwd(), sarifFile) || sarifFile}${c.r}`);
        }
        if (emittedTests.length > 0) {
            console.log(`\n  ${c.cy}⎙ TESTS${c.r}  Generated ${emittedTests.length} counterexample test file(s):`);
            emittedTests.forEach((f) => console.log(`    ${c.d}${path.relative(process.cwd(), f)}${c.r}`));
        }
        console.log("");
    }
    const anchorFailed = anchorReport ? !anchorReport.ok : false;
    const bypassFailed = bypassReport ? !bypassReport.ok : false;
    const failed = anchorFailed || bypassFailed || (expectViolated
        ? !reports.some((r) => r.results.some((x) => x.status === "violated")) ||
            reports.some((r) => r.results.some((x) => x.replay?.status === "mismatch"))
        : reports.some((r) => r.results.some((x) => x.status !== "proven") || r.reachability.some((x) => !x.reachable && !x.disabledByAssume && !x.disabledByExclude && !x.unreachableDueToExclude)));
    if (expectViolated && !json && !markdown) {
        const violatedCount = reports.reduce((acc, r) => acc + r.results.filter((x) => x.status === "violated").length, 0);
        if (!failed)
            console.log(`  ${c.g}✓ --expect-violated satisfied${c.r} ${c.d}(${violatedCount} violated invariant(s) reproduced)${c.r}\n`);
        else {
            const exclHint = excludeOpt && excludeOpt.length > 0 ? "; note: --exclude was active and may have masked the expected violation" : "";
            console.log(`  ${c.red}✗ --expect-violated failed${c.r} ${c.d}(expected at least one violated invariant with valid replay${exclHint})${c.r}\n`);
        }
    }
    await shutdownZ3();
    process.exit(failed ? 1 : 0);
}
main().catch((err) => {
    console.error(`${c.red}Error:${c.r} ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
//# sourceMappingURL=cli.js.map