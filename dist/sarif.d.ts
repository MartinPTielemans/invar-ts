import type { AnchorCheckReport } from "./anchors.js";
import type { BypassCheckReport } from "./bypasses.js";
import type { FlowVerificationReport } from "./verifier.js";
export interface SarifOptions {
    readonly cwd?: string;
    readonly version?: string;
}
export declare function formatVerifySarif(reports: FlowVerificationReport[], anchorReport?: AnchorCheckReport, options?: SarifOptions, bypassReport?: BypassCheckReport): Record<string, unknown>;
//# sourceMappingURL=sarif.d.ts.map