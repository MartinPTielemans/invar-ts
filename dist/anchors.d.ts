import { type ParsedFlow } from "./parser.js";
export interface ParsedAnchorSpec {
    raw: string;
    filePath: string;
    startLine?: number;
    endLine?: number;
    symbol?: string;
    expectedSha256?: string;
}
export interface ResolvedSymbolSpan {
    symbol: string;
    startLine: number;
    endLine: number;
    text: string;
    kind: "ast" | "regex";
}
export interface AnchorCheckItem {
    flowName: string;
    flowFile: string;
    owner: string;
    anchor: string;
    resolvedPath: string;
    status: "ok" | "missing_file" | "line_out_of_range" | "missing_symbol" | "hash_mismatch" | "invalid_anchor";
    actualSha256?: string;
    resolvedStartLine?: number;
    resolvedEndLine?: number;
    message?: string;
}
export interface AnchorCheckReport {
    ok: boolean;
    checked: number;
    failed: number;
    items: AnchorCheckItem[];
}
export interface AnchorStampChange {
    flowFile: string;
    line: number;
    previous: string;
    next: string;
    resolvedPath: string;
    status: "stamped" | "unchanged" | "error";
    message?: string;
}
export interface AnchorStampReport {
    ok: boolean;
    filesModified: number;
    stamped: number;
    unchanged: number;
    errors: number;
    changes: AnchorStampChange[];
}
export declare function parseAnchorSpec(raw: string): ParsedAnchorSpec | null;
/**
 * Resolve a symbol anchor (e.g. `cancelOrder`, `PaymentService.capture`, `checkoutHelpers.lock`)
 * to its exact AST declaration span in TypeScript/JavaScript files.
 * Only edits inside the resolved symbol alter its SHA-256 hash.
 */
export declare function resolveSymbolSpan(content: string, filePath: string, symbol: string): ResolvedSymbolSpan | null;
export declare function computeAnchorHash(filePath: string, startLineOrOpts?: number | {
    startLine?: number;
    endLine?: number;
    symbol?: string;
}, endLine?: number): string;
export declare function checkFlowSourceAnchors(flows: ParsedFlow[], options?: {
    cwd?: string;
}): AnchorCheckReport;
export declare function checkSourceAnchors(filePaths: string[], options?: {
    cwd?: string;
}): AnchorCheckReport;
/**
 * Compute and stamp `@sha256:<hex>` hashes onto `source: "..."` properties inside `defineFlow(...)`
 * files using AST rewriting (preserves quotes, comments, and formatting).
 */
export declare function stampSourceAnchors(filePaths: string[], options?: {
    cwd?: string;
    write?: boolean;
    hashLength?: number;
}): AnchorStampReport;
//# sourceMappingURL=anchors.d.ts.map