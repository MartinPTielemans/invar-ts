import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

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

export const INVAR_MCP_CONFIG = {
  command: "npx",
  args: ["-y", "invar-ts", "mcp"],
} as const;

export const BUNDLED_SKILLS = ["invar-ts", "invar-audit"] as const;
export type BundledSkillName = (typeof BUNDLED_SKILLS)[number];

export function getBundledSkillDir(skillName: BundledSkillName = "invar-ts"): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "skills", skillName);
}

export function getBundledSkillPath(skillName: BundledSkillName = "invar-ts"): string {
  return path.join(getBundledSkillDir(skillName), "SKILL.md");
}

export function readBundledSkill(skillName: BundledSkillName = "invar-ts"): string {
  return fs.readFileSync(getBundledSkillPath(skillName), "utf8");
}

export function listBundledSkillFiles(skillName: BundledSkillName = "invar-ts"): string[] {
  const root = getBundledSkillDir(skillName);
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(path.relative(root, full));
    }
  };
  if (fs.existsSync(root)) walk(root);
  return out.sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a.localeCompare(b)));
}

function mergeMcpJson(filePath: string, write: boolean): SetupAction {
  let existing: Record<string, any> = {};
  const existed = fs.existsSync(filePath);
  if (existed) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object") existing = parsed;
    } catch {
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

function writeSkillBundle(destDir: string, write: boolean, skillName: BundledSkillName = "invar-ts"): SetupAction[] {
  const srcDir = getBundledSkillDir(skillName);
  const actions: SetupAction[] = [];
  for (const rel of listBundledSkillFiles(skillName)) {
    const srcPath = path.join(srcDir, rel);
    const dstPath = path.join(destDir, rel);
    const existed = fs.existsSync(dstPath);
    if (write) {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.writeFileSync(dstPath, fs.readFileSync(srcPath, "utf8"), "utf8");
    }
    actions.push({
      kind: "skill",
      path: dstPath,
      status: write ? (existed ? "updated" : "written") : "planned",
    });
  }
  return actions;
}

export function runSetup(options: SetupOptions): SetupResult {
  const { target, write, cwd } = options;
  const actions: SetupAction[] = [];
  const notes: string[] = [];

  const includeClaude = target === "claude" || target === "all";
  const includeCursor = target === "cursor" || target === "all";
  const includeCodex = target === "codex" || target === "all";
  const includeT3 = target === "t3" || target === "all";

  if (includeClaude) {
    actions.push(mergeMcpJson(path.join(cwd, ".mcp.json"), write));
    for (const s of BUNDLED_SKILLS) {
      actions.push(...writeSkillBundle(path.join(cwd, ".claude", "skills", s), write, s));
    }
  }
  if (includeCursor) {
    actions.push(mergeMcpJson(path.join(cwd, ".cursor", "mcp.json"), write));
    for (const s of BUNDLED_SKILLS) {
      actions.push(...writeSkillBundle(path.join(cwd, ".cursor", "skills", s), write, s));
    }
  }
  if (includeCodex || includeT3) {
    for (const s of BUNDLED_SKILLS) {
      actions.push(...writeSkillBundle(path.join(cwd, ".agents", "skills", s), write, s));
    }
  }
  if (includeCodex) {
    notes.push(`Codex CLI MCP registration: codex mcp add invar-ts -- npx -y invar-ts mcp`);
  }
  if (includeT3) {
    notes.push(
      `T3 Code MCP server: Settings -> Tools -> Add MCP Server -> stdio command "npx", args ["-y", "invar-ts", "mcp"] (or ask your T3 Code agent to run t3_mcp_server_update).`,
    );
  }

  return { target, actions, notes };
}

export function formatSetupSummary(result: SetupResult, cwd: string, write: boolean): string {
  const lines: string[] = [];
  lines.push(`invar-ts agent setup (${result.target}${write ? "" : " · dry-run; pass --write to apply"})`);
  lines.push("");
  for (const a of result.actions) {
    const rel = path.relative(cwd, a.path) || a.path;
    const tag = a.status === "planned" ? "would write" : a.status;
    lines.push(`  [${tag}] ${a.kind.padEnd(5)} ${rel}`);
  }
  if (result.notes.length > 0) {
    lines.push("");
    for (const n of result.notes) lines.push(`  • ${n}`);
  }
  if (!write) {
    lines.push("");
    lines.push("MCP server JSON snippet:");
    lines.push(JSON.stringify({ mcpServers: { "invar-ts": INVAR_MCP_CONFIG } }, null, 2));
  }
  return lines.join("\n");
}
