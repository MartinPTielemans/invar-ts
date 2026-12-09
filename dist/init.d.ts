import { type SetupResult, type SetupTarget } from "./setup.js";
export interface FlowStarterTemplate {
    readonly id: string;
    readonly fileName: string;
    readonly title: string;
    readonly summary: string;
    readonly source: string;
}
export declare const STARTER_TEMPLATES: readonly FlowStarterTemplate[];
export declare const GITHUB_WORKFLOW_TEMPLATE = "name: Formal Invariants\non:\n  pull_request:\n  push:\n    branches: [main]\n\npermissions:\n  contents: read\n  pull-requests: write\n\njobs:\n  invar:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 24\n      - uses: MartinPTielemans/invar-ts@v0.8.0\n        with:\n          check-anchors: \"true\"\n          check-bypasses: \"true\"\n";
export interface InitOptions {
    readonly cwd: string;
    readonly template?: string;
    readonly dir?: string;
    readonly ci?: boolean;
    readonly agent?: SetupTarget;
    readonly force?: boolean;
}
export interface InitFileAction {
    readonly kind: "flow" | "ci";
    readonly path: string;
    readonly status: "written" | "overwritten" | "skipped";
}
export interface InitResult {
    readonly template: string;
    readonly files: readonly InitFileAction[];
    readonly setup?: SetupResult;
}
export declare function getStarterTemplate(id: string): FlowStarterTemplate | undefined;
export declare function runInit(options: InitOptions): InitResult;
//# sourceMappingURL=init.d.ts.map