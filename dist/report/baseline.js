/**
 * Ratchet baseline (`invar verify --baseline`, `invar diff`) keyed by stable fingerprints.
 */
import fs from "node:fs";
import path from "node:path";
import { IR_VERSION } from "../ir/facts.js";
import { PROOF_TIER_RANK } from "../ir/derived.js";
const SEVERITY_RANK = { info: 0, warn: 1, error: 2 };
/** Waived diagnostics are excluded (the waiver itself is the ratchet). */
export function createBaseline(report, now = new Date()) {
    return {
        irVersion: IR_VERSION,
        createdAt: now.toISOString(),
        entries: report.diagnostics
            .filter((d) => !d.waived)
            .map((d) => ({ fingerprint: d.fingerprint, ruleId: d.ruleId, ...(d.tier ? { tier: d.tier } : {}), severity: d.severity }))
            .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint)),
    };
}
export function parseBaseline(text) {
    const raw = JSON.parse(text);
    if (raw.irVersion !== IR_VERSION)
        throw new Error(`Unsupported baseline irVersion ${String(raw.irVersion)} (expected ${IR_VERSION})`);
    if (!Array.isArray(raw.entries))
        throw new Error("Invalid baseline: missing entries[]");
    return { irVersion: IR_VERSION, createdAt: raw.createdAt ?? "", entries: raw.entries };
}
export function readBaseline(file) {
    if (!fs.existsSync(file))
        return undefined;
    return parseBaseline(fs.readFileSync(file, "utf8"));
}
export function writeBaseline(file, baseline) {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(baseline, null, 2)}\n`);
}
export function diffAgainstBaseline(report, baseline) {
    const prev = new Map(baseline.entries.map((e) => [e.fingerprint, e]));
    const current = new Set();
    const newViolations = [];
    const regressions = [];
    const unchanged = [];
    for (const d of report.diagnostics) {
        if (d.waived)
            continue;
        current.add(d.fingerprint);
        const p = prev.get(d.fingerprint);
        if (!p) {
            newViolations.push(d);
            continue;
        }
        const tierWorse = d.tier !== undefined && p.tier !== undefined && PROOF_TIER_RANK[d.tier] < PROOF_TIER_RANK[p.tier];
        const sevWorse = SEVERITY_RANK[d.severity] > SEVERITY_RANK[p.severity];
        if (tierWorse || sevWorse)
            regressions.push({ diagnostic: d, previous: p });
        else
            unchanged.push(d);
    }
    const resolved = baseline.entries.filter((e) => !current.has(e.fingerprint));
    return { newViolations, regressions, resolved, unchanged };
}
/** True when the diff should fail CI (`--baseline` ratchet). */
export function diffFails(diff, minSeverity = "warn") {
    const gate = SEVERITY_RANK[minSeverity];
    return diff.newViolations.some((d) => SEVERITY_RANK[d.severity] >= gate) || diff.regressions.length > 0;
}
//# sourceMappingURL=baseline.js.map