import type { FlowVerificationReport } from "./verifier.js";
export type TestRunner = "vitest" | "node";
export interface GenerateTestOptions {
    readonly runner?: TestRunner;
    readonly flowImportPath?: string;
    readonly testDir?: string;
}
export interface GeneratedTestFile {
    readonly fileName: string;
    readonly flowName: string;
    readonly invariants: readonly string[];
    readonly content: string;
}
export declare function generateCounterexampleTest(report: FlowVerificationReport, options?: GenerateTestOptions): GeneratedTestFile | null;
export declare function writeCounterexampleTests(reports: readonly FlowVerificationReport[], outDir: string, options?: {
    readonly runner?: TestRunner;
}): string[];
//# sourceMappingURL=codegen.d.ts.map