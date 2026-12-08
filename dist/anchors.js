import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import ts from "typescript";
import { parseFlowsFromFile } from "./parser.js";
export function parseAnchorSpec(raw) {
    const trimmed = raw.trim();
    if (!trimmed)
        return null;
    let main = trimmed;
    let expectedSha256;
    const atIdx = main.lastIndexOf("@sha256:");
    if (atIdx > 0) {
        expectedSha256 = main.slice(atIdx + "@sha256:".length).trim().toLowerCase();
        if (!/^[0-9a-f]{6,64}$/.test(expectedSha256))
            return null;
        main = main.slice(0, atIdx);
    }
    const hashIdx = main.indexOf("#");
    if (hashIdx >= 0) {
        const filePath = main.slice(0, hashIdx);
        const frag = main.slice(hashIdx + 1);
        if (!filePath || !frag)
            return null;
        const lineRange = frag.match(/^L(\d+)(?:-L?(\d+))?$/);
        if (lineRange) {
            const startLine = Number(lineRange[1]);
            const endLine = lineRange[2] ? Number(lineRange[2]) : startLine;
            if (startLine < 1 || endLine < startLine)
                return null;
            return { raw: trimmed, filePath, startLine, endLine, expectedSha256 };
        }
        return { raw: trimmed, filePath, symbol: frag, expectedSha256 };
    }
    const colonRange = main.match(/^(.+):(\d+)(?:-(\d+))?$/);
    if (colonRange) {
        const filePath = colonRange[1];
        const startLine = Number(colonRange[2]);
        const endLine = colonRange[3] ? Number(colonRange[3]) : startLine;
        if (startLine < 1 || endLine < startLine)
            return null;
        return { raw: trimmed, filePath, startLine, endLine, expectedSha256 };
    }
    return { raw: trimmed, filePath: main, expectedSha256 };
}
const TS_JS_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);
function getPropertyNameText(name) {
    if (!name)
        return null;
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) || ts.isPrivateIdentifier(name)) {
        return name.text;
    }
    return null;
}
function getScriptKind(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".tsx")
        return ts.ScriptKind.TSX;
    if (ext === ".jsx")
        return ts.ScriptKind.JSX;
    if (ext === ".js" || ext === ".mjs" || ext === ".cjs")
        return ts.ScriptKind.JS;
    return ts.ScriptKind.TS;
}
function spanFromNode(sf, node, symbol) {
    const start = node.getStart(sf, false);
    const end = node.getEnd();
    const startLine = sf.getLineAndCharacterOfPosition(start).line + 1;
    const endLine = sf.getLineAndCharacterOfPosition(end).line + 1;
    return {
        symbol,
        startLine,
        endLine,
        text: node.getText(sf),
        kind: "ast",
    };
}
function findMemberInObject(obj, memberName) {
    for (const prop of obj.properties) {
        if ((ts.isPropertyAssignment(prop) ||
            ts.isMethodDeclaration(prop) ||
            ts.isGetAccessorDeclaration(prop) ||
            ts.isSetAccessorDeclaration(prop) ||
            ts.isShorthandPropertyAssignment(prop)) &&
            getPropertyNameText(prop.name) === memberName) {
            return prop;
        }
    }
    return undefined;
}
function unwrapObjectLiteral(expr) {
    let cur = expr;
    while (cur) {
        if (ts.isObjectLiteralExpression(cur))
            return cur;
        if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
            cur = cur.expression;
            continue;
        }
        if (ts.isCallExpression(cur) && cur.arguments.length > 0 && ts.isObjectLiteralExpression(cur.arguments[0])) {
            return cur.arguments[0];
        }
        break;
    }
    return undefined;
}
/**
 * Resolve a symbol anchor (e.g. `cancelOrder`, `PaymentService.capture`, `checkoutHelpers.lock`)
 * to its exact AST declaration span in TypeScript/JavaScript files.
 * Only edits inside the resolved symbol alter its SHA-256 hash.
 */
export function resolveSymbolSpan(content, filePath, symbol) {
    const ext = path.extname(filePath).toLowerCase();
    if (!TS_JS_EXTS.has(ext)) {
        const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const symRe = new RegExp(`(^|[^A-Za-z0-9_$])${escaped}($|[^A-Za-z0-9_$])`, "m");
        const m = symRe.exec(content);
        if (!m)
            return null;
        const line = content.slice(0, m.index).split(/\r?\n/).length;
        return { symbol, startLine: line, endLine: line, text: content, kind: "regex" };
    }
    const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, getScriptKind(filePath));
    const dotIdx = symbol.indexOf(".");
    const containerName = dotIdx > 0 ? symbol.slice(0, dotIdx) : undefined;
    const memberName = dotIdx > 0 ? symbol.slice(dotIdx + 1) : symbol;
    let matched;
    const findInClass = (cls, target) => {
        for (const member of cls.members) {
            if ((ts.isMethodDeclaration(member) ||
                ts.isPropertyDeclaration(member) ||
                ts.isGetAccessorDeclaration(member) ||
                ts.isSetAccessorDeclaration(member)) &&
                getPropertyNameText(member.name) === target) {
                return member;
            }
        }
        return undefined;
    };
    const visitTopLevelOrNested = (node) => {
        if (matched)
            return;
        if (containerName) {
            if (ts.isClassDeclaration(node) && node.name?.text === containerName) {
                const member = findInClass(node, memberName);
                if (member) {
                    matched = member;
                    return;
                }
            }
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === containerName) {
                if (node.initializer && ts.isClassExpression(node.initializer)) {
                    const member = findInClass(node.initializer, memberName);
                    if (member) {
                        matched = member;
                        return;
                    }
                }
                const obj = unwrapObjectLiteral(node.initializer);
                if (obj) {
                    const prop = findMemberInObject(obj, memberName);
                    if (prop) {
                        matched = prop;
                        return;
                    }
                }
            }
        }
        else {
            if (ts.isFunctionDeclaration(node) && node.name?.text === memberName) {
                matched = node;
                return;
            }
            if (ts.isClassDeclaration(node) && node.name?.text === memberName) {
                matched = node;
                return;
            }
            if (ts.isInterfaceDeclaration(node) && node.name.text === memberName) {
                matched = node;
                return;
            }
            if (ts.isTypeAliasDeclaration(node) && node.name.text === memberName) {
                matched = node;
                return;
            }
            if (ts.isEnumDeclaration(node) && node.name.text === memberName) {
                matched = node;
                return;
            }
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === memberName) {
                matched = node;
                return;
            }
            if ((ts.isMethodDeclaration(node) ||
                ts.isPropertyDeclaration(node) ||
                ts.isGetAccessorDeclaration(node) ||
                ts.isSetAccessorDeclaration(node)) &&
                getPropertyNameText(node.name) === memberName) {
                matched = node;
                return;
            }
            if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
                getPropertyNameText(node.name) === memberName) {
                // Keep searching declarations first; only use object properties as fallback below.
            }
        }
        ts.forEachChild(node, visitTopLevelOrNested);
    };
    visitTopLevelOrNested(sf);
    // Fallback for unqualified object-property methods/handlers (e.g. `{ startProcessing: ... }`)
    if (!matched && !containerName) {
        const visitFallback = (node) => {
            if (matched)
                return;
            if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) &&
                getPropertyNameText(node.name) === memberName) {
                matched = node;
                return;
            }
            ts.forEachChild(node, visitFallback);
        };
        visitFallback(sf);
    }
    return matched ? spanFromNode(sf, matched, symbol) : null;
}
export function computeAnchorHash(filePath, startLineOrOpts, endLine) {
    const text = fs.readFileSync(filePath, "utf8");
    if (typeof startLineOrOpts === "object" && startLineOrOpts !== null) {
        if (startLineOrOpts.symbol !== undefined) {
            const span = resolveSymbolSpan(text, filePath, startLineOrOpts.symbol);
            if (!span) {
                throw new Error(`Symbol "${startLineOrOpts.symbol}" not found in ${filePath}.`);
            }
            return crypto.createHash("sha256").update(span.text, "utf8").digest("hex");
        }
        const sLine = startLineOrOpts.startLine;
        const eLine = startLineOrOpts.endLine ?? sLine;
        const slice = sLine !== undefined
            ? text
                .split(/\r?\n/)
                .slice(sLine - 1, eLine)
                .join("\n")
            : text;
        return crypto.createHash("sha256").update(slice, "utf8").digest("hex");
    }
    const slice = startLineOrOpts !== undefined
        ? text
            .split(/\r?\n/)
            .slice(startLineOrOpts - 1, endLine ?? startLineOrOpts)
            .join("\n")
        : text;
    return crypto.createHash("sha256").update(slice, "utf8").digest("hex");
}
function resolveAnchorTarget(parsed, flowFile, baseDir) {
    const candidateA = path.resolve(baseDir, parsed.filePath);
    const candidateB = path.resolve(path.dirname(flowFile), parsed.filePath);
    const resolvedPath = fs.existsSync(candidateA) ? candidateA : candidateB;
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
        return {
            ok: false,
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
                ok: false,
                resolvedPath,
                status: "line_out_of_range",
                message: `Anchor lines L${parsed.startLine}-L${end} exceed file length (${lines.length} lines) in ${parsed.filePath}.`,
            };
        }
        const slice = lines.slice(parsed.startLine - 1, end).join("\n");
        const actualSha256 = crypto.createHash("sha256").update(slice, "utf8").digest("hex");
        return { ok: true, resolvedPath, actualSha256, startLine: parsed.startLine, endLine: end };
    }
    if (parsed.symbol !== undefined) {
        const span = resolveSymbolSpan(content, resolvedPath, parsed.symbol);
        if (!span) {
            return {
                ok: false,
                resolvedPath,
                status: "missing_symbol",
                message: `Anchored symbol "${parsed.symbol}" no longer found in ${parsed.filePath}.`,
            };
        }
        const actualSha256 = crypto.createHash("sha256").update(span.text, "utf8").digest("hex");
        return { ok: true, resolvedPath, actualSha256, startLine: span.startLine, endLine: span.endLine };
    }
    const actualSha256 = crypto.createHash("sha256").update(content, "utf8").digest("hex");
    return { ok: true, resolvedPath, actualSha256, startLine: 1, endLine: lines.length };
}
function checkSingleAnchor(flow, owner, rawAnchor, baseDir) {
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
    const resolved = resolveAnchorTarget(parsed, flow.filePath, baseDir);
    if (!resolved.ok) {
        return {
            flowName: flow.name,
            flowFile: flow.filePath,
            owner,
            anchor: rawAnchor,
            resolvedPath: resolved.resolvedPath,
            status: resolved.status,
            message: resolved.message,
        };
    }
    if (parsed.expectedSha256 && !resolved.actualSha256.startsWith(parsed.expectedSha256)) {
        const loc = parsed.symbol
            ? `#${parsed.symbol}`
            : parsed.startLine
                ? `#L${parsed.startLine}-L${parsed.endLine}`
                : "";
        return {
            flowName: flow.name,
            flowFile: flow.filePath,
            owner,
            anchor: rawAnchor,
            resolvedPath: resolved.resolvedPath,
            status: "hash_mismatch",
            actualSha256: resolved.actualSha256,
            resolvedStartLine: resolved.startLine,
            resolvedEndLine: resolved.endLine,
            message: `Source drift detected at ${parsed.filePath}${loc}: expected sha256:${parsed.expectedSha256}, actual sha256:${resolved.actualSha256.slice(0, parsed.expectedSha256.length)}.`,
        };
    }
    return {
        flowName: flow.name,
        flowFile: flow.filePath,
        owner,
        anchor: rawAnchor,
        resolvedPath: resolved.resolvedPath,
        status: "ok",
        actualSha256: resolved.actualSha256,
        resolvedStartLine: resolved.startLine,
        resolvedEndLine: resolved.endLine,
    };
}
export function checkFlowSourceAnchors(flows, options) {
    const baseDir = options?.cwd ? path.resolve(options.cwd) : process.cwd();
    const items = [];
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
export function checkSourceAnchors(filePaths, options) {
    const flows = filePaths.flatMap((fp) => parseFlowsFromFile(fp));
    return checkFlowSourceAnchors(flows, options);
}
/**
 * Compute and stamp `@sha256:<hex>` hashes onto `source: "..."` properties inside `defineFlow(...)`
 * files using AST rewriting (preserves quotes, comments, and formatting).
 */
export function stampSourceAnchors(filePaths, options) {
    const baseDir = options?.cwd ? path.resolve(options.cwd) : process.cwd();
    const write = options?.write ?? true;
    const defaultHashLength = Math.max(6, Math.min(64, options?.hashLength ?? 12));
    const changes = [];
    let filesModified = 0;
    for (const flowFile of filePaths) {
        const absFlowFile = path.resolve(flowFile);
        const content = fs.readFileSync(absFlowFile, "utf8");
        const sf = ts.createSourceFile(absFlowFile, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const edits = [];
        const collectSourceLiterals = (node, insideDefineFlow) => {
            const isDefineFlow = ts.isCallExpression(node) &&
                ts.isIdentifier(node.expression) &&
                node.expression.text === "defineFlow";
            const inFlow = insideDefineFlow || isDefineFlow;
            if (inFlow &&
                ts.isPropertyAssignment(node) &&
                getPropertyNameText(node.name) === "source" &&
                (ts.isStringLiteral(node.initializer) || ts.isNoSubstitutionTemplateLiteral(node.initializer))) {
                const lit = node.initializer;
                const raw = lit.text;
                const line = sf.getLineAndCharacterOfPosition(lit.getStart(sf)).line + 1;
                const parsed = parseAnchorSpec(raw);
                if (!parsed) {
                    changes.push({
                        flowFile: absFlowFile,
                        line,
                        previous: raw,
                        next: raw,
                        resolvedPath: "",
                        status: "error",
                        message: `Malformed source anchor "${raw}".`,
                    });
                    return;
                }
                const resolved = resolveAnchorTarget(parsed, absFlowFile, baseDir);
                if (!resolved.ok) {
                    changes.push({
                        flowFile: absFlowFile,
                        line,
                        previous: raw,
                        next: raw,
                        resolvedPath: resolved.resolvedPath,
                        status: "error",
                        message: resolved.message,
                    });
                    return;
                }
                const hashLen = parsed.expectedSha256 ? parsed.expectedSha256.length : defaultHashLength;
                const baseAnchor = raw.includes("@sha256:") ? raw.slice(0, raw.lastIndexOf("@sha256:")) : raw;
                const nextAnchor = `${baseAnchor}@sha256:${resolved.actualSha256.slice(0, hashLen)}`;
                if (nextAnchor === raw) {
                    changes.push({
                        flowFile: absFlowFile,
                        line,
                        previous: raw,
                        next: nextAnchor,
                        resolvedPath: resolved.resolvedPath,
                        status: "unchanged",
                    });
                }
                else {
                    const litText = lit.getText(sf);
                    const quote = litText[0] ?? '"';
                    edits.push({
                        start: lit.getStart(sf),
                        end: lit.getEnd(),
                        replacement: `${quote}${nextAnchor}${quote}`,
                    });
                    changes.push({
                        flowFile: absFlowFile,
                        line,
                        previous: raw,
                        next: nextAnchor,
                        resolvedPath: resolved.resolvedPath,
                        status: "stamped",
                    });
                }
                return;
            }
            ts.forEachChild(node, (child) => collectSourceLiterals(child, inFlow));
        };
        collectSourceLiterals(sf, false);
        if (edits.length > 0) {
            edits.sort((a, b) => b.start - a.start);
            let updated = content;
            for (const e of edits) {
                updated = updated.slice(0, e.start) + e.replacement + updated.slice(e.end);
            }
            if (write) {
                fs.writeFileSync(absFlowFile, updated, "utf8");
            }
            filesModified++;
        }
    }
    const stamped = changes.filter((c) => c.status === "stamped").length;
    const unchanged = changes.filter((c) => c.status === "unchanged").length;
    const errors = changes.filter((c) => c.status === "error").length;
    return { ok: errors === 0, filesModified, stamped, unchanged, errors, changes };
}
//# sourceMappingURL=anchors.js.map