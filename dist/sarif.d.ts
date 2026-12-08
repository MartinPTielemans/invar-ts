import type { AnchorCheckReport } from "./anchors.js";
import type { FlowVerificationReport } from "./verifier.js";
export interface SarifOptions {
    readonly cwd?: string;
    readonly version?: string;
}
export declare function formatVerifySarif(reports: FlowVerificationReport[], anchorReport?: AnchorCheckReport, options?: SarifOptions): Record<string, unknown>;
//# sourceMappingURL=sarif.d.ts.map