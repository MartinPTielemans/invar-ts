import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
export const INVAR_MCP_CONFIG = {
    command: "npx",
    args: ["-y", "invar-ts", "mcp"],
};
export const BUNDLED_SKILLS = ["invar-ts", "invar-audit"];
export function getBundledSkillPath(skillName = "invar-ts") {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return path.resolve(here, "..", "skills", skillName, "SKILL.md");
}
export function readBundledSkill(skillName = "invar-ts") {
    return fs.readFileSync(getBundledSkillPath(skillName), "utf8");
}
function mergeMcpJson(filePath, write) {
    let existing = {};
    const existed = fs.existsSync(filePath);
    if (existed) {
        try {
            const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
            if (parsed && typeof parsed === "object")
                existing = parsed;
        }
        catch {
            throw new Error(`Cannot merge MCP config: ${filePath} is not valid JSON.`);
        }
    }
    const merged = {
        ...existing,
        mcpServers: {
            ...(existing.mcpServers && typeof existing.mcpServers === "object" ? existing.mcpServers : {}),
            "invar-ts": { ...INVAR_MCP_CONFIG },
        },
    };
    if (write) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
    }
    return {
        kind: "mcp",
        path: filePath,
        status: write ? (existed ? "updated" : "written") : "planned",
    };
}
function writeSkillFile(filePath, write, skillName = "invar-ts") {
    const existed = fs.existsSync(filePath);
    if (write) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, readBundledSkill(skillName), "utf8");
    }
    return {
        kind: "skill",
        path: filePath,
        status: write ? (existed ? "updated" : "written") : "planned",
    };
}
export function runSetup(options) {
    const { target, write, cwd } = options;
    const actions = [];
    const notes = [];
    const includeClaude = target === "claude" || target === "all";
    const includeCursor = target === "cursor" || target === "all";
    const includeCodex = target === "codex" || target === "all";
    const includeT3 = target === "t3" || target === "all";
    if (includeClaude) {
        actions.push(mergeMcpJson(path.join(cwd, ".mcp.json"), write));
        for (const s of BUNDLED_SKILLS) {
            actions.push(writeSkillFile(path.join(cwd, ".claude", "skills", s, "SKILL.md"), write, s));
        }
    }
    if (includeCursor) {
        actions.push(mergeMcpJson(path.join(cwd, ".cursor", "mcp.json"), write));
        for (const s of BUNDLED_SKILLS) {
            actions.push(writeSkillFile(path.join(cwd, ".cursor", "skills", s, "SKILL.md"), write, s));
        }
    }
    if (includeCodex || includeT3) {
        for (const s of BUNDLED_SKILLS) {
            actions.push(writeSkillFile(path.join(cwd, ".agents", "skills", s, "SKILL.md"), write, s));
        }
    }
    if (includeCodex) {
        notes.push(`Codex CLI MCP registration: codex mcp add invar-ts -- npx -y invar-ts mcp`);
    }
    if (includeT3) {
        notes.push(`T3 Code MCP server: Settings -> Tools -> Add MCP Server -> stdio command "npx", args ["-y", "invar-ts", "mcp"] (or ask your T3 Code agent to run t3_mcp_server_update).`);
    }
    return { target, actions, notes };
}
export function formatSetupSummary(result, cwd, write) {
    const lines = [];
    lines.push(`invar-ts agent setup (${result.target}${write ? "" : " · dry-run; pass --write to apply"})`);
    lines.push("");
    for (const a of result.actions) {
        const rel = path.relative(cwd, a.path) || a.path;
        const tag = a.status === "planned" ? "would write" : a.status;
        lines.push(`  [${tag}] ${a.kind.padEnd(5)} ${rel}`);
    }
    if (result.notes.length > 0) {
        lines.push("");
        for (const n of result.notes)
            lines.push(`  • ${n}`);
    }
    if (!write) {
        lines.push("");
        lines.push("MCP server JSON snippet:");
        lines.push(JSON.stringify({ mcpServers: { "invar-ts": INVAR_MCP_CONFIG } }, null, 2));
    }
    return lines.join("\n");
}
//# sourceMappingURL=setup.js.map