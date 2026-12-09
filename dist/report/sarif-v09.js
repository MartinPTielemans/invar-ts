/**
 * SARIF 2.1.0 output for a v0.9 `AnalysisReport`.
 */
const RULE_HELP = {
    "stale-guard-write": "Write depends on a stale (non-atomic, not interference-free) guard over a mutable field.",
    "writer-width": "State written from a wildcard/negated guard or a strictly wider from-set than sibling writers.",
    "unchecked-cas": "Conditional write may match zero rows while subsequent effects proceed.",
    "lost-update-counter": "Read-modify-write of a numeric field from a non-atomic read.",
    "duplicate-insert-race": "Check-then-insert without a covering unique constraint or atomic serializable check.",
    "split-commit": "Related writes commit separately across an interruptible boundary.",
    "retry-unsafe-effect": "External side effect is not protected against retries / transaction aborts.",
    "ownership-outlier": "Handler skips the ownership check its peers perform (advisory).",
    lifecycle: "Write violates or only sequentially satisfies a declared lifecycle.",
    row: "Write may break a declared row invariant.",
    frozen: "Write may change a frozen field.",
    unique: "Uniqueness is not enforced by schema or atomic checks.",
    scoped: "Write is not scoped to the owning tenant/user.",
    audit: "Runtime audit invariant is not wired.",
};
function level(d) {
    return d.severity === "error" ? "error" : d.severity === "warn" ? "warning" : "note";
}
function relUri(root, file) {
    const r = root.replace(/\/$/, "");
    return r && file.startsWith(`${r}/`) ? file.slice(r.length + 1) : file;
}
export function toSarifV09(report, opts = {}) {
    const includeWaived = opts.includeWaived !== false;
    const diags = report.diagnostics.filter((d) => includeWaived || !d.waived);
    const ruleIds = [...new Set(diags.map((d) => d.ruleId))].sort();
    const ruleIndex = new Map(ruleIds.map((id, i) => [id, i]));
    return {
        $schema: "https://json.schemastore.org/sarif-2.1.0.json",
        version: "2.1.0",
        runs: [
            {
                tool: {
                    driver: {
                        name: "invar-ts",
                        ...(opts.toolVersion ? { version: opts.toolVersion } : {}),
                        informationUri: opts.informationUri ?? "https://github.com/MartinPTielemans/invar-ts",
                        rules: ruleIds.map((id) => ({
                            id,
                            name: id,
                            shortDescription: { text: RULE_HELP[id] ?? id },
                            properties: { layer: diags.find((d) => d.ruleId === id)?.layer },
                        })),
                    },
                },
                originalUriBaseIds: { SRCROOT: { uri: `file://${report.rootDir.replace(/\/?$/, "/")}` } },
                invocations: [
                    {
                        executionSuccessful: true,
                        properties: { assumptions: report.assumptions, summary: report.summary },
                    },
                ],
                results: diags.map((d) => {
                    const msg = [d.message, d.counterexample ? `Counterexample: ${d.counterexample}` : "", d.suggestion ? `Fix: ${d.suggestion}` : ""].filter(Boolean).join("\n");
                    return {
                        ruleId: d.ruleId,
                        ruleIndex: ruleIndex.get(d.ruleId),
                        level: level(d),
                        message: { text: msg },
                        locations: [
                            {
                                physicalLocation: {
                                    artifactLocation: { uri: relUri(report.rootDir, d.span.file), uriBaseId: "SRCROOT" },
                                    region: {
                                        startLine: Math.max(1, d.span.line),
                                        startColumn: Math.max(1, d.span.col),
                                        ...(d.span.endLine ? { endLine: d.span.endLine } : {}),
                                        ...(d.span.endCol ? { endColumn: d.span.endCol } : {}),
                                    },
                                },
                                ...(d.handler ? { logicalLocations: [{ name: d.handler, kind: "function" }] } : {}),
                            },
                        ],
                        partialFingerprints: { invarFingerprint: d.fingerprint },
                        ...(d.waived
                            ? { suppressions: [{ kind: "inSource", justification: `${d.waived.rule}: ${d.waived.reason}` }] }
                            : {}),
                        properties: {
                            layer: d.layer,
                            ...(d.tier ? { tier: d.tier } : {}),
                            ...(d.proof ? { proof: d.proof } : {}),
                            ...(d.entity ? { entity: d.entity } : {}),
                            ...(d.field ? { field: d.field } : {}),
                        },
                    };
                }),
            },
        ],
    };
}
export function formatSarifV09(report, opts = {}) {
    return JSON.stringify(toSarifV09(report, opts), null, 2);
}
//# sourceMappingURL=sarif-v09.js.map