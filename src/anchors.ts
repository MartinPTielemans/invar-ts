import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseFlowsFromFile, type ParsedFlow } from "./parser.js";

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

export function parseAnchorSpec(raw: string): ParsedAnchorSpec | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let main = trimmed;
  let expectedSha256: string | undefined;
  const atIdx = main.lastIndexOf("@sha256:");
  if (atIdx > 0) {
    expectedSha256 = main.slice(atIdx + "@sha256:".length).trim().toLowerCase();
    if (!/^[0-9a-f]{6,64}$/.test(expectedSha256)) return null;
    main = main.slice(0, atIdx);
  }
  const hashIdx = main.indexOf("#");
  if (hashIdx >= 0) {
    const filePath = main.slice(0, hashIdx);
    const frag = main.slice(hashIdx + 1);
    if (!filePath || !frag) return null;
    const lineRange = frag.match(/^L(\d+)(?:-L?(\d+))?$/);
    if (lineRange) {
      const startLine = Number(lineRange[1]);
      const endLine = lineRange[2] ? Number(lineRange[2]) : startLine;
      if (startLine < 1 || endLine < startLine) return null;
      return { raw: trimmed, filePath, startLine, endLine, expectedSha256 };
    }
    return { raw: trimmed, filePath, symbol: frag, expectedSha256 };
  }
  const colonRange = main.match(/^(.+):(\d+)(?:-(\d+))?$/);
  if (colonRange) {
    const filePath = colonRange[1];
    const startLine = Number(colonRange[2]);
    const endLine = colonRange[3] ? Number(colonRange[3]) : startLine;
    if (startLine < 1 || endLine < startLine) return null;
    return { raw: trimmed, filePath, startLine, endLine, expectedSha256 };
  }
  return { raw: trimmed, filePath: main, expectedSha256 };
}

export function computeAnchorHash(filePath: string, startLine?: number, endLine?: number): string {
  const text = fs.readFileSync(filePath, "utf8");
  const slice =
    startLine !== undefined
      ? text
          .split(/\r?\n/)
          .slice(startLine - 1, endLine ?? startLine)
          .join("\n")
      : text;
  return crypto.createHash("sha256").update(slice, "utf8").digest("hex");
}

function checkSingleAnchor(
  flow: ParsedFlow,
  owner: string,
  rawAnchor: string,
  baseDir: string,
): AnchorCheckItem {
  const parsed = parseAnchorSpec(rawAnchor);
  if (!parsed) {
    return {
      flowName: flow.name,
      flowFile: flow.filePath,
      owner,
      anchor: rawAnchor,
      resolvedPath: "",
      status: "invalid_anchor",
      message: `Malformed source anchor "${rawAnchor}". Expected "path/file.ts#L10-L25", "path/file.ts#symbol", or optional "@sha256:<hex>".`,
    };
  }
  const candidateA = path.resolve(baseDir, parsed.filePath);
  const candidateB = path.resolve(path.dirname(flow.filePath), parsed.filePath);
  const resolvedPath = fs.existsSync(candidateA) ? candidateA : candidateB;
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    return {
      flowName: flow.name,
      flowFile: flow.filePath,
      owner,
      anchor: rawAnchor,
      resolvedPath: candidateA,
      status: "missing_file",
      message: `Anchored file not found: "${parsed.filePath}" (checked ${candidateA} and ${candidateB}).`,
    };
  }
  const content = fs.readFileSync(resolvedPath, "utf8");
  const lines = content.split(/\r?\n/);
  if (parsed.startLine !== undefined) {
    const end = parsed.endLine ?? parsed.startLine;
    if (parsed.startLine > lines.length || end > lines.length) {
      return {
        flowName: flow.name,
        flowFile: flow.filePath,
        owner,
        anchor: rawAnchor,
        resolvedPath,
        status: "line_out_of_range",
        message: `Anchor lines L${parsed.startLine}-L${end} exceed file length (${lines.length} lines) in ${parsed.filePath}.`,
      };
    }
  }
  if (parsed.symbol !== undefined) {
    const escaped = parsed.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const symRe = new RegExp(`(^|[^A-Za-z0-9_$])${escaped}($|[^A-Za-z0-9_$])`);
    if (!symRe.test(content)) {
      return {
        flowName: flow.name,
        flowFile: flow.filePath,
        owner,
        anchor: rawAnchor,
        resolvedPath,
        status: "missing_symbol",
        message: `Anchored symbol "${parsed.symbol}" no longer found in ${parsed.filePath}.`,
      };
    }
  }
  const slice =
    parsed.startLine !== undefined
      ? lines.slice(parsed.startLine - 1, parsed.endLine ?? parsed.startLine).join("\n")
      : content;
  const actualSha256 = crypto.createHash("sha256").update(slice, "utf8").digest("hex");
  if (parsed.expectedSha256 && !actualSha256.startsWith(parsed.expectedSha256)) {
    return {
      flowName: flow.name,
      flowFile: flow.filePath,
      owner,
      anchor: rawAnchor,
      resolvedPath,
      status: "hash_mismatch",
      actualSha256,
      message: `Source drift detected at ${parsed.filePath}${parsed.startLine ? `#L${parsed.startLine}-L${parsed.endLine}` : ""}: expected sha256:${parsed.expectedSha256}, actual sha256:${actualSha256.slice(0, parsed.expectedSha256.length)}.`,
    };
  }
  return {
    flowName: flow.name,
    flowFile: flow.filePath,
    owner,
    anchor: rawAnchor,
    resolvedPath,
    status: "ok",
    actualSha256,
  };
}

export function checkFlowSourceAnchors(
  flows: ParsedFlow[],
  options?: { cwd?: string },
): AnchorCheckReport {
  const baseDir = options?.cwd ? path.resolve(options.cwd) : process.cwd();
  const items: AnchorCheckItem[] = [];
  for (const flow of flows) {
    if (flow.sourceAnchor) {
      items.push(checkSingleAnchor(flow, "flow", flow.sourceAnchor, baseDir));
    }
    for (const t of flow.transitions) {
      if (t.sourceAnchor) {
        items.push(checkSingleAnchor(flow, `transition:${t.name}`, t.sourceAnchor, baseDir));
      }
    }
  }
  const failed = items.filter((i) => i.status !== "ok").length;
  return { ok: failed === 0, checked: items.length, failed, items };
}

export function checkSourceAnchors(
  filePaths: string[],
  options?: { cwd?: string },
): AnchorCheckReport {
  const flows = filePaths.flatMap((fp) => parseFlowsFromFile(fp));
  return checkFlowSourceAnchors(flows, options);
}
