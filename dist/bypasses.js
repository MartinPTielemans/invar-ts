import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { parseFlowsFromFile, unwrap } from "./parser.js";
const SKIP_DIRS = new Set([
    "node_modules",
    ".git",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".wrangler",
    ".turbo",
    "coverage",
    "__tests__",
    ".claude",
    ".cursor",
    ".codex",
    ".agents",
]);
function walkTsFiles(dir, includeTests, out = []) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    }
    catch {
        return out;
    }
    for (const entry of entries) {
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name) || entry.name.startsWith("."))
                continue;
            walkTsFiles(path.join(dir, entry.name), includeTests, out);
        }
        else if (entry.isFile()) {
            const name = entry.name;
            if (!/\.(?:ts|tsx|mts)$/.test(name) || name.endsWith(".d.ts"))
                continue;
            if (name.endsWith(".flow.ts") || name.endsWith(".laws.ts"))
                continue;
            if (!includeTests && /\.(?:test|spec)\.(?:ts|tsx|mts)$/.test(name))
                continue;
            out.push(path.join(dir, name));
        }
    }
    return out;
}
export function discoverLawFiles(cwd) {
    const out = [];
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (entry.isDirectory()) {
                if (SKIP_DIRS.has(entry.name) || entry.name.startsWith("."))
                    continue;
                walk(path.join(dir, entry.name));
            }
            else if (entry.isFile() && (entry.name.endsWith(".laws.ts") || entry.name === "invar.laws.ts")) {
                out.push(path.join(dir, entry.name));
            }
        }
    };
    walk(cwd);
    return out.sort();
}
export function parseProtectionRulesFromLawFile(lawFilePath) {
    const source = fs.readFileSync(lawFilePath, "utf8");
    const sf = ts.createSourceFile(lawFilePath, source, ts.ScriptTarget.Latest, true);
    const rules = [];
    const getStr = (expr) => {
        const u = unwrap(expr);
        return ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u) ? u.text : undefined;
    };
    const getStrArr = (expr) => {
        const u = unwrap(expr);
        if (!ts.isArrayLiteralExpression(u))
            return undefined;
        const vals = [];
        for (const el of u.elements) {
            const s = getStr(el);
            if (s !== undefined)
                vals.push(s);
        }
        return vals;
    };
    const visit = (node) => {
        if (ts.isCallExpression(node)) {
            const callee = unwrap(node.expression);
            if (ts.isIdentifier(callee) && callee.text === "defineLaws" && node.arguments[0]) {
                const cfg = unwrap(node.arguments[0]);
                if (ts.isObjectLiteralExpression(cfg)) {
                    let lawBookName = path.basename(lawFilePath);
                    let tablesObj;
                    for (const p of cfg.properties) {
                        if (!ts.isPropertyAssignment(p))
                            continue;
                        const k = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
                        if (k === "name")
                            lawBookName = getStr(p.initializer) ?? lawBookName;
                        if (k === "tables") {
                            const u = unwrap(p.initializer);
                            if (ts.isObjectLiteralExpression(u))
                                tablesObj = u;
                        }
                    }
                    if (tablesObj) {
                        for (const tp of tablesObj.properties) {
                            if (!ts.isPropertyAssignment(tp))
                                continue;
                            const tableName = ts.isIdentifier(tp.name) || ts.isStringLiteral(tp.name) ? tp.name.text : undefined;
                            const spec = unwrap(tp.initializer);
                            if (!tableName || !ts.isObjectLiteralExpression(spec))
                                continue;
                            let columns;
                            let allowedFiles;
                            for (const sp of spec.properties) {
                                if (!ts.isPropertyAssignment(sp))
                                    continue;
                                const sk = ts.isIdentifier(sp.name) || ts.isStringLiteral(sp.name) ? sp.name.text : undefined;
                                if (sk === "columns")
                                    columns = getStrArr(sp.initializer);
                                if (sk === "allowedFiles")
                                    allowedFiles = getStrArr(sp.initializer);
                            }
                            rules.push({
                                owner: lawBookName,
                                table: tableName,
                                ...(columns ? { columns } : {}),
                                ...(allowedFiles ? { allowedFiles } : {}),
                            });
                        }
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return rules;
}
/** Parse CLI `--protect table[:col1,col2]` syntax into a ProtectionRule. */
export function parseProtectFlagSpec(raw) {
    const colon = raw.indexOf(":");
    if (colon === -1) {
        const table = raw.trim();
        if (!table)
            throw new Error(`Invalid --protect "${raw}". Expected <table> or <table>:<col1,col2>.`);
        return { owner: `cli:${table}`, table };
    }
    const table = raw.slice(0, colon).trim();
    const cols = raw
        .slice(colon + 1)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    if (!table || cols.length === 0) {
        throw new Error(`Invalid --protect "${raw}". Expected <table> or <table>:<col1,col2>.`);
    }
    return { owner: `cli:${table}`, table, columns: cols };
}
function extractTableIdentifier(expr) {
    const u = unwrap(expr);
    if (ts.isIdentifier(u))
        return u.text;
    if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u))
        return u.text;
    if (ts.isPropertyAccessExpression(u))
        return u.name.text;
    return undefined;
}
function findEnclosingFunctionName(node, sf) {
    let cur = node.parent;
    while (cur) {
        if (ts.isFunctionDeclaration(cur) && cur.name)
            return cur.name.text;
        if (ts.isMethodDeclaration(cur) && cur.name)
            return cur.name.getText(sf);
        if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && cur.parent) {
            if (ts.isVariableDeclaration(cur.parent) && ts.isIdentifier(cur.parent.name)) {
                return cur.parent.name.text;
            }
            if (ts.isPropertyAssignment(cur.parent)) {
                return cur.parent.name.getText(sf);
            }
        }
        cur = cur.parent;
    }
    return undefined;
}
function findEnclosingFunctionNode(node) {
    let cur = node.parent;
    while (cur) {
        if (ts.isFunctionDeclaration(cur) ||
            ts.isMethodDeclaration(cur) ||
            ts.isArrowFunction(cur) ||
            ts.isFunctionExpression(cur)) {
            return cur;
        }
        cur = cur.parent;
    }
    return node.getSourceFile();
}
function isInsideBindStoreSave(node) {
    let cur = node.parent;
    while (cur) {
        if (ts.isPropertyAssignment(cur)) {
            const k = ts.isIdentifier(cur.name) || ts.isStringLiteral(cur.name) ? cur.name.text : undefined;
            if (k === "save" && cur.parent && ts.isObjectLiteralExpression(cur.parent)) {
                const call = cur.parent.parent;
                if (call &&
                    ts.isCallExpression(call) &&
                    ts.isPropertyAccessExpression(call.expression) &&
                    call.expression.name.text === "bindStore") {
                    return true;
                }
            }
        }
        cur = cur.parent;
    }
    return false;
}
function hasInvarVerifiedComment(node, sf) {
    const fullText = sf.getFullText();
    const pos = node.getStart(sf);
    const lineStart = fullText.lastIndexOf("\n", pos - 1) + 1;
    const prevLineStart = lineStart > 0 ? fullText.lastIndexOf("\n", lineStart - 2) + 1 : 0;
    const lineEnd = fullText.indexOf("\n", pos);
    const windowText = fullText.slice(prevLineStart, lineEnd === -1 ? fullText.length : lineEnd);
    return /@invar-verified\b/.test(windowText);
}
/** Collect variable names holding verified flow step outputs (`tryStep` / `step` / `init` / `exec`) mapped to receiver name. */
function collectVerifiedStepVars(scope) {
    const vars = new Map();
    const visit = (n) => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
            let init = unwrap(n.initializer);
            if (ts.isAwaitExpression(init))
                init = unwrap(init.expression);
            if (ts.isCallExpression(init) && ts.isPropertyAccessExpression(init.expression)) {
                const method = init.expression.name.text;
                if (method === "tryStep" || method === "step" || method === "init" || method === "exec" || method === "execOrThrow") {
                    const recv = unwrap(init.expression.expression);
                    const flowName = ts.isIdentifier(recv)
                        ? recv.text
                        : ts.isPropertyAccessExpression(recv)
                            ? recv.name.text
                            : "";
                    vars.set(n.name.text, flowName);
                }
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(scope);
    return vars;
}
function stepMatchesRule(flowName, rule) {
    if (rule.flowExportName) {
        return flowName === rule.flowExportName;
    }
    if (!flowName)
        return true;
    const fLow = flowName.toLowerCase();
    const tLow = rule.table.toLowerCase().replace(/s$/, "");
    return fLow.includes(tLow);
}
function stmtAlwaysExits(stmt) {
    if (ts.isThrowStatement(stmt) || ts.isReturnStatement(stmt))
        return true;
    if (ts.isBlock(stmt))
        return stmt.statements.some((s) => ts.isThrowStatement(s) || ts.isReturnStatement(s));
    return false;
}
function isDominatedByEarlyStepGuard(node, matchingStepVars) {
    let cur = node;
    while (cur && cur.parent) {
        const parent = cur.parent;
        if (ts.isBlock(parent)) {
            const idx = parent.statements.indexOf(cur);
            if (idx > 0) {
                for (let i = 0; i < idx; i++) {
                    const prev = parent.statements[i];
                    if (ts.isIfStatement(prev) && stmtAlwaysExits(prev.thenStatement)) {
                        const cond = unwrap(prev.expression);
                        if (ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken) {
                            const inner = unwrap(cond.operand);
                            if (ts.isPropertyAccessExpression(inner) &&
                                inner.name.text === "ok" &&
                                ts.isIdentifier(unwrap(inner.expression)) &&
                                matchingStepVars.has(unwrap(inner.expression).text)) {
                                return true;
                            }
                        }
                    }
                }
            }
        }
        cur = parent;
    }
    return false;
}
function exprReferencesAnyVar(expr, varNames) {
    let found = false;
    const visit = (n) => {
        if (found)
            return;
        if (ts.isIdentifier(n) && varNames.has(n.text)) {
            found = true;
            return;
        }
        ts.forEachChild(n, visit);
    };
    visit(expr);
    return found;
}
function isGuardedByStepOkIf(node, stepVars) {
    let cur = node;
    while (cur && cur.parent) {
        const parent = cur.parent;
        if (ts.isIfStatement(parent) && parent.thenStatement === cur) {
            const cond = unwrap(parent.expression);
            if (ts.isPropertyAccessExpression(cond) &&
                cond.name.text === "ok" &&
                ts.isIdentifier(unwrap(cond.expression)) &&
                stepVars.has(unwrap(cond.expression).text)) {
                return true;
            }
        }
        cur = parent;
    }
    return false;
}
function detectMutationsInSourceFile(sf) {
    const mutations = [];
    const wiredCalls = [];
    const relPath = sf.fileName;
    const visit = (node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.text;
            const receiver = unwrap(node.expression.expression);
            // 1. Track wired flow transition calls: Flow.tryStep(inst, "action"), Flow.step(inst, "action"), store.exec(id, "action")
            if ((method === "tryStep" || method === "step" || method === "exec" || method === "execOrThrow") &&
                node.arguments.length >= 2) {
                const actionArg = unwrap(node.arguments[1]);
                if (ts.isStringLiteral(actionArg) || ts.isNoSubstitutionTemplateLiteral(actionArg)) {
                    const flowName = ts.isIdentifier(receiver)
                        ? receiver.text
                        : ts.isPropertyAccessExpression(receiver)
                            ? receiver.name.text
                            : receiver.getText(sf);
                    const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
                    wiredCalls.push({
                        flowName,
                        transition: actionArg.text,
                        filePath: sf.fileName,
                        relPath,
                        line: pos.line + 1,
                    });
                }
            }
            // 2. Drizzle / Kysely / Knex: .set({ ... }) chained on .update(table) / .updateTable("table")
            if (method === "set" && node.arguments[0] && ts.isCallExpression(receiver)) {
                if (ts.isPropertyAccessExpression(receiver.expression)) {
                    const rMethod = receiver.expression.name.text;
                    if ((rMethod === "update" || rMethod === "updateTable") && receiver.arguments[0]) {
                        const table = extractTableIdentifier(receiver.arguments[0]);
                        if (table) {
                            const payload = unwrap(node.arguments[0]);
                            mutations.push({
                                node,
                                table,
                                operation: "update",
                                payloadObj: ts.isObjectLiteralExpression(payload) ? payload : undefined,
                                payloadExpr: payload,
                            });
                        }
                    }
                }
            }
            // 3. Drizzle / Kysely: .values({ ... }) chained on .insert(table) / .insertInto("table")
            if (method === "values" && node.arguments[0] && ts.isCallExpression(receiver)) {
                if (ts.isPropertyAccessExpression(receiver.expression)) {
                    const rMethod = receiver.expression.name.text;
                    if ((rMethod === "insert" || rMethod === "insertInto") && receiver.arguments[0]) {
                        const table = extractTableIdentifier(receiver.arguments[0]);
                        if (table) {
                            const payload = unwrap(node.arguments[0]);
                            mutations.push({
                                node,
                                table,
                                operation: "insert",
                                payloadObj: ts.isObjectLiteralExpression(payload) ? payload : undefined,
                                payloadExpr: payload,
                            });
                        }
                    }
                }
            }
            // 4. Drizzle / Kysely delete: db.delete(table) / db.deleteFrom("table")
            if ((method === "delete" || method === "deleteFrom") && node.arguments[0]) {
                const table = extractTableIdentifier(node.arguments[0]);
                if (table) {
                    mutations.push({ node, table, operation: "delete" });
                }
            }
            // 5. Knex: db("table").update({ ... }) / db("table").insert({ ... }) / db("table").del()
            if ((method === "update" || method === "insert" || method === "del") && ts.isCallExpression(receiver) && receiver.arguments[0]) {
                const table = extractTableIdentifier(receiver.arguments[0]);
                if (table) {
                    const payload = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
                    mutations.push({
                        node,
                        table,
                        operation: method === "del" ? "delete" : method,
                        payloadObj: payload && ts.isObjectLiteralExpression(payload) ? payload : undefined,
                        payloadExpr: payload,
                    });
                }
            }
            // 6. Prisma-style: prisma.<table>.update({ data: { ... } }) / updateMany / upsert / create / delete / deleteMany
            if ((method === "update" ||
                method === "updateMany" ||
                method === "upsert" ||
                method === "create" ||
                method === "createMany" ||
                method === "delete" ||
                method === "deleteMany") &&
                ts.isPropertyAccessExpression(receiver)) {
                const table = receiver.name.text;
                const arg0 = node.arguments[0] ? unwrap(node.arguments[0]) : undefined;
                let payloadObj;
                if (arg0 && ts.isObjectLiteralExpression(arg0)) {
                    for (const p of arg0.properties) {
                        if (ts.isPropertyAssignment(p)) {
                            const pk = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : undefined;
                            if (pk === "data" || pk === "update" || pk === "create") {
                                const pv = unwrap(p.initializer);
                                if (ts.isObjectLiteralExpression(pv))
                                    payloadObj = pv;
                            }
                        }
                    }
                }
                mutations.push({
                    node,
                    table,
                    operation: method === "delete" || method === "deleteMany"
                        ? "delete"
                        : method === "create" || method === "createMany"
                            ? "insert"
                            : method === "upsert"
                                ? "upsert"
                                : "update",
                    payloadObj,
                    payloadExpr: arg0,
                });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return { mutations, wiredCalls };
}
function normalizePath(p) {
    return p.split(path.sep).join("/");
}
/**
 * Scan a TypeScript project for direct DB mutations to protected tables/columns that bypass
 * verified `invar-ts` transitions (`tryStep` / `step` / `bindStore`).
 */
export function checkBypasses(options = {}) {
    const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
    const rules = [];
    for (const flowFile of options.flowFiles ?? []) {
        try {
            for (const flow of parseFlowsFromFile(flowFile)) {
                for (const p of flow.protects ?? []) {
                    rules.push({
                        owner: flow.name,
                        flowExportName: flow.exportName,
                        table: p.table,
                        columns: p.columns,
                        allowedFiles: p.allowedFiles,
                    });
                }
            }
        }
        catch {
            // Flow parse errors are surfaced by verify
        }
    }
    const lawFiles = options.lawFiles ?? discoverLawFiles(cwd);
    for (const lf of lawFiles) {
        rules.push(...parseProtectionRulesFromLawFile(lf));
    }
    if (options.extraRules)
        rules.push(...options.extraRules);
    const rulesByTable = new Map();
    for (const r of rules) {
        const key = r.table.toLowerCase();
        const list = rulesByTable.get(key) ?? [];
        list.push(r);
        rulesByTable.set(key, list);
    }
    const tsFiles = walkTsFiles(cwd, Boolean(options.includeTests));
    const items = [];
    const allWiredCalls = [];
    for (const filePath of tsFiles) {
        let source;
        try {
            source = fs.readFileSync(filePath, "utf8");
        }
        catch {
            continue;
        }
        const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
        const relPath = normalizePath(path.relative(cwd, filePath));
        const { mutations, wiredCalls } = detectMutationsInSourceFile(sf);
        for (const wc of wiredCalls) {
            allWiredCalls.push({ ...wc, relPath });
        }
        if (rulesByTable.size === 0)
            continue;
        for (const m of mutations) {
            const matchingRules = rulesByTable.get(m.table.toLowerCase());
            if (!matchingRules?.length)
                continue;
            const propMap = new Map();
            let hasDynamicSpread = false;
            if (m.payloadObj) {
                for (const prop of m.payloadObj.properties) {
                    if (ts.isPropertyAssignment(prop)) {
                        const k = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : undefined;
                        if (k)
                            propMap.set(k, prop.initializer);
                    }
                    else if (ts.isShorthandPropertyAssignment(prop)) {
                        propMap.set(prop.name.text, prop.name);
                    }
                    else if (ts.isSpreadAssignment(prop)) {
                        hasDynamicSpread = true;
                    }
                }
            }
            const pos = sf.getLineAndCharacterOfPosition(m.node.getStart(sf));
            const enclosingFunction = findEnclosingFunctionName(m.node, sf);
            const enclosingScope = findEnclosingFunctionNode(m.node);
            const stepVars = collectVerifiedStepVars(enclosingScope);
            const snippet = m.node.getText(sf).replace(/\s+/g, " ").slice(0, 120);
            for (const rule of matchingRules) {
                const protectedCols = rule.columns && rule.columns.length > 0 ? new Set(rule.columns) : undefined;
                let touchedColumns;
                if (m.operation === "delete") {
                    touchedColumns = protectedCols ? Array.from(protectedCols) : ["*"];
                }
                else if (protectedCols) {
                    if (m.payloadObj && !hasDynamicSpread) {
                        touchedColumns = Array.from(propMap.keys()).filter((k) => protectedCols.has(k));
                        if (touchedColumns.length === 0)
                            continue; // Mutation does not touch any protected column
                    }
                    else {
                        touchedColumns = Array.from(protectedCols);
                    }
                }
                else {
                    touchedColumns = m.payloadObj ? Array.from(propMap.keys()) : ["*"];
                }
                // Determine if this write site is verified or a bypass
                const allowedMatch = rule.allowedFiles?.some((af) => {
                    const norm = normalizePath(af).replace(/^\.\//, "");
                    return relPath === norm || relPath.endsWith(`/${norm}`);
                });
                let status = "bypass";
                let reason = `Direct ${m.operation} to protected ${m.table} (${touchedColumns.join(", ")}) without a verified transition`;
                const matchingStepVars = new Set();
                for (const [vName, fName] of stepVars.entries()) {
                    if (stepMatchesRule(fName, rule))
                        matchingStepVars.add(vName);
                }
                if (allowedMatch) {
                    status = "verified";
                    reason = "allowed via allowedFiles";
                }
                else if (isInsideBindStoreSave(m.node)) {
                    status = "verified";
                    reason = "executed inside flow.bindStore().save";
                }
                else if (hasInvarVerifiedComment(m.node, sf)) {
                    status = "verified";
                    reason = "marked @invar-verified";
                }
                else if (matchingStepVars.size > 0) {
                    // Check whether every touched protected column explicitly reads from a verified step output,
                    // OR the write is guarded by `if (<stepVar>.ok)` or dominated by `if (!<stepVar>.ok) throw/return`.
                    const allColsFromStep = m.payloadObj &&
                        touchedColumns.length > 0 &&
                        touchedColumns.every((col) => {
                            const expr = propMap.get(col);
                            return expr ? exprReferencesAnyVar(expr, matchingStepVars) : false;
                        });
                    const payloadFromStep = !m.payloadObj && m.payloadExpr ? exprReferencesAnyVar(m.payloadExpr, matchingStepVars) : false;
                    if (allColsFromStep || payloadFromStep) {
                        status = "verified";
                        reason = `writes state derived from verified step (${Array.from(matchingStepVars).join(", ")})`;
                    }
                    else if (isGuardedByStepOkIf(m.node, matchingStepVars)) {
                        status = "verified";
                        reason = `guarded by verified step check (${Array.from(matchingStepVars).join(", ")}.ok)`;
                    }
                    else if (isDominatedByEarlyStepGuard(m.node, matchingStepVars)) {
                        status = "verified";
                        reason = `dominated by early step guard (!${Array.from(matchingStepVars).join("/")}.ok)`;
                    }
                }
                items.push({
                    filePath,
                    relPath,
                    line: pos.line + 1,
                    column: pos.character + 1,
                    ...(enclosingFunction ? { enclosingFunction } : {}),
                    owner: rule.owner,
                    table: m.table,
                    operation: m.operation,
                    touchedColumns,
                    status,
                    reason,
                    snippet,
                });
            }
        }
    }
    const bypasses = items.filter((i) => i.status === "bypass").length;
    const verifiedSites = items.length - bypasses;
    return {
        ok: bypasses === 0,
        cwd,
        scannedFiles: tsFiles.length,
        rulesChecked: rules.length,
        verifiedSites,
        bypasses,
        items,
        wiredCalls: allWiredCalls,
    };
}
//# sourceMappingURL=bypasses.js.map