export type SetupTarget = "claude" | "cursor" | "codex" | "t3" | "all";
export interface SetupOptions {
    readonly target: SetupTarget;
    readonly write: boolean;
    readonly cwd: string;
}
export interface SetupAction {
    readonly kind: "mcp" | "skill";
    readonly path: string;
    readonly status: "written" | "updated" | "planned";
}
export interface SetupResult {
    readonly target: SetupTarget;
    readonly actions: readonly SetupAction[];
    readonly notes: readonly string[];
}
export declare const INVAR_MCP_CONFIG: {
    readonly command: "npx";
    readonly args: readonly ["-y", "invar-ts", "mcp"];
};
export declare function getBundledSkillPath(): string;
export declare function readBundledSkill(): string;
export declare function runSetup(options: SetupOptions): SetupResult;
export declare function formatSetupSummary(result: SetupResult, cwd: string, write: boolean): string;
//# sourceMappingURL=setup.d.ts.map