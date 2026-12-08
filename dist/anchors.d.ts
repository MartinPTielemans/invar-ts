import { type ParsedFlow } from "./parser.js";
export interface ParsedAnchorSpec {
    raw: string;
    filePath: string;
    startLine?: number;
    endLine?: number;
    symbol?: string;
    expectedSha256?: string;
}
export interface AnchorCheckItem {
    flowName: string;
    flowFile: string;
    owner: string;
    anchor: string;
    resolvedPath: string;
    status: "ok" | "missing_file" | "line_out_of_range" | "missing_symbol" | "hash_mismatch" | "invalid_anchor";
    actualSha256?: string;
    message?: string;
}
export interface AnchorCheckReport {
    ok: boolean;
    checked: number;
    failed: number;
    items: AnchorCheckItem[];
}
export declare function parseAnchorSpec(raw: string): ParsedAnchorSpec | null;
export declare function computeAnchorHash(filePath: string, startLine?: number, endLine?: number): string;
export declare function checkFlowSourceAnchors(flows: ParsedFlow[], options?: {
    cwd?: string;
}): AnchorCheckReport;
export declare function checkSourceAnchors(filePaths: string[], options?: {
    cwd?: string;
}): AnchorCheckReport;
//# sourceMappingURL=anchors.d.ts.map