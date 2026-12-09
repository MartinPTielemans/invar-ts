import * as path from "node:path";
const SARIF_RULES = [
    {
        id: "invar/invariant-violated",
        name: "InvariantViolated",
        shortDescription: { text: "Z3 found a concrete counterexample violating a flow invariant." },
        defaultConfiguration: { level: "error" },
    },
    {
        id: "invar/invariant-unknown",
        name: "InvariantUnknown",
        shortDescription: { text: "Z3 could not prove or refute the invariant within configured bounds." },
        defaultConfiguration: { level: "warning" },
    },
    {
        id: "invar/unreachable-transition",
        name: "UnreachableTransition",
        shortDescription: { text: "Transition is unreachable from initial state (anti-vacuity check)." },
        defaultConfiguration: { level: "warning" },
    },
    {
        id: "invar/source-anchor-drift",
        name: "SourceAnchorDrift",
        shortDescription: { text: "Anchored source code drifted, symbol is missing, or line range is invalid." },
        defaultConfiguration: { level: "error" },
    },
    {
        id: "invar/unguarded-write-bypass",
        name: "UnguardedWriteBypass",
        shortDescription: { text: "Direct database mutation to a protected table/column bypassed verified flow transitions." },
        defaultConfiguration: { level: "error" },
    },
];
function toSarifUri(filePath, cwd) {
    const rel = path.relative(cwd, filePath);
    const normalized = (rel && !rel.startsWith("..") ? rel : filePath).split(path.sep).join("/");
    return normalized.replace(/^\.\//, "");
}
function formatTraceSummary(trace) {
    return trace.steps
        .map((st, idx) => {
        const actor = st.actorLabel ? `[${st.actorLabel}] ` : "";
        const args = st.args
            ? Object.entries(st.args)
                .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                .join(", ")
            : "";
        return `${idx + 1}. ${actor}${st.action}(${args})`;
    })
        .join(" -> ");
}
export function formatVerifySarif(reports, anchorReport, options, bypassReport) {
    const cwd = options?.cwd ? path.resolve(options.cwd) : process.cwd();
    const version = options?.version ?? "0.8.0";
    const results = [];
    for (const r of reports) {
        const uri = toSarifUri(r.filePath, cwd);
        for (const inv of r.results) {
            if (inv.status === "violated") {
                const traceText = inv.trace?.steps.length ? ` Trace: ${formatTraceSummary(inv.trace)}.` : "";
                const hintText = inv.repairHint ? ` Hint: ${inv.repairHint}` : "";
                results.push({
                    ruleId: "invar/invariant-violated",
                    level: "error",
                    message: {
                        text: `[${r.flowName}] Invariant "${inv.name}" violated (${inv.source}).${traceText}${hintText}`,
                    },
                    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
                });
            }
            else if (inv.status === "not_inductive") {
                results.push({
                    ruleId: "invar/invariant-unknown",
                    level: "warning",
                    message: {
                        text: `[${r.flowName}] Invariant "${inv.name}" not inductive within bounds (${inv.repairHint ?? "strengthen invariant or increase --k-induction"}).`,
                    },
                    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
                });
            }
        }
        for (const reach of r.reachability) {
            if (!reach.reachable && !reach.disabledByAssume && !reach.disabledByExclude && !reach.unreachableDueToExclude) {
                results.push({
                    ruleId: "invar/unreachable-transition",
                    level: "warning",
                    message: {
                        text: `[${r.flowName}] Transition "${reach.transition}" is unreachable from initial state (dead guard or state).`,
                    },
                    locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine: 1 } } }],
                });
            }
        }
    }
    if (anchorReport) {
        for (const item of anchorReport.items) {
            if (item.status === "ok")
                continue;
            const targetUri = item.resolvedPath ? toSarifUri(item.resolvedPath, cwd) : toSarifUri(item.flowFile, cwd);
            const region = item.resolvedStartLine !== undefined
                ? { startLine: item.resolvedStartLine, ...(item.resolvedEndLine ? { endLine: item.resolvedEndLine } : {}) }
                : { startLine: 1 };
            results.push({
                ruleId: "invar/source-anchor-drift",
                level: "error",
                message: {
                    text: `[${item.flowName} · ${item.owner}] ${item.message ?? item.status}`,
                },
                locations: [{ physicalLocation: { artifactLocation: { uri: targetUri }, region } }],
            });
        }
    }
    if (bypassReport) {
        for (const site of bypassReport.items) {
            if (site.status !== "bypass")
                continue;
            const fnLabel = site.enclosingFunction ? ` in ${site.enclosingFunction}()` : "";
            results.push({
                ruleId: "invar/unguarded-write-bypass",
                level: "error",
                message: {
                    text: `[${site.owner}] ${site.reason}${fnLabel}`,
                },
                locations: [
                    {
                        physicalLocation: {
                            artifactLocation: { uri: toSarifUri(site.filePath, cwd) },
                            region: { startLine: site.line },
                        },
                    },
                ],
            });
        }
    }
    return {
        $schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: [
            {
                tool: {
                    driver: {
                        name: "invar-ts",
                        version,
                        informationUri: "https://github.com/MartinPTielemans/invar-ts",
                        rules: SARIF_RULES,
                    },
                },
                results,
            },
        ],
    };
}
//# sourceMappingURL=sarif.js.map