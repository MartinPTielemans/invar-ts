import { type FlowProtectionSpec } from "./parser.js";
export interface ProtectionRule {
    readonly owner: string;
    readonly flowExportName?: string;
    readonly table: string;
    readonly columns?: readonly string[];
    readonly allowedFiles?: readonly string[];
}
export interface BypassCheckSite {
    readonly filePath: string;
    readonly relPath: string;
    readonly line: number;
    readonly column: number;
    readonly enclosingFunction?: string;
    readonly owner: string;
    readonly table: string;
    readonly operation: "update" | "insert" | "delete" | "upsert";
    readonly touchedColumns: readonly string[];
    readonly status: "verified" | "bypass";
    readonly reason: string;
    readonly snippet: string;
}
export interface WiredTransitionCall {
    readonly flowName: string;
    readonly transition: string;
    readonly filePath: string;
    readonly relPath: string;
    readonly line: number;
}
export interface BypassCheckReport {
    readonly ok: boolean;
    readonly cwd: string;
    readonly scannedFiles: number;
    readonly rulesChecked: number;
    readonly verifiedSites: number;
    readonly bypasses: number;
    readonly items: readonly BypassCheckSite[];
    readonly wiredCalls: readonly WiredTransitionCall[];
}
export interface CheckBypassesOptions {
    readonly cwd?: string;
    readonly flowFiles?: readonly string[];
    readonly lawFiles?: readonly string[];
    readonly extraRules?: readonly ProtectionRule[];
    readonly includeTests?: boolean;
}
export declare function discoverLawFiles(cwd: string): string[];
export declare function parseProtectionRulesFromLawFile(lawFilePath: string): ProtectionRule[];
/** Parse CLI `--protect table[:col1,col2]` syntax into a ProtectionRule. */
export declare function parseProtectFlagSpec(raw: string): ProtectionRule;
/**
 * Scan a TypeScript project for direct DB mutations to protected tables/columns that bypass
 * verified `invar-ts` transitions (`tryStep` / `step` / `bindStore`).
 */
export declare function checkBypasses(options?: CheckBypassesOptions): BypassCheckReport;
export type { FlowProtectionSpec };
//# sourceMappingURL=bypasses.d.ts.map