/**
 * Shared TypeScript AST utilities for `src/extract/` and `src/adapters/`.
 *
 * Pure syntax/TypeChecker helpers. Never executes application code.
 */
import ts from "typescript";
import path from "node:path";
export function unwrapExpr(node) {
    let cur = node;
    for (;;) {
        if (ts.isParenthesizedExpression(cur) ||
            ts.isAsExpression(cur) ||
            ts.isNonNullExpression(cur) ||
            ts.isTypeAssertionExpression(cur) ||
            ts.isSatisfiesExpression(cur)) {
            cur = cur.expression;
            continue;
        }
        return cur;
    }
}
/** Unwraps `await`, parentheses, casts. */
export function unwrapAwait(node) {
    let cur = unwrapExpr(node);
    while (ts.isAwaitExpression(cur))
        cur = unwrapExpr(cur.expression);
    return cur;
}
export function flattenChain(top) {
    const links = [];
    let cur = unwrapExpr(top);
    let rootCall;
    for (;;) {
        if (ts.isCallExpression(cur)) {
            const callee = unwrapExpr(cur.expression);
            if (ts.isPropertyAccessExpression(callee)) {
                links.unshift({ name: callee.name.text, args: cur.arguments, typeArgs: cur.typeArguments, node: cur });
                cur = unwrapExpr(callee.expression);
                continue;
            }
            if (ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression)) {
                links.unshift({ name: callee.argumentExpression.text, args: cur.arguments, typeArgs: cur.typeArguments, node: cur });
                cur = unwrapExpr(callee.expression);
                continue;
            }
            // Root is called directly: `knex("t")`, `fetch(...)`, `createServerFn(...)`.
            rootCall = { args: cur.arguments, node: cur };
            cur = callee;
            break;
        }
        if (ts.isPropertyAccessExpression(cur)) {
            links.unshift({ name: cur.name.text, args: undefined, node: cur });
            cur = unwrapExpr(cur.expression);
            continue;
        }
        if (ts.isElementAccessExpression(cur) && ts.isStringLiteralLike(cur.argumentExpression)) {
            links.unshift({ name: cur.argumentExpression.text, args: undefined, node: cur });
            cur = unwrapExpr(cur.expression);
            continue;
        }
        break;
    }
    return { root: cur, rootCall, links, top };
}
/** True when `call` is the outermost call of a fluent chain (not followed by `.x(...)`). */
export function isChainTop(call) {
    let node = call;
    let parent = node.parent;
    while (parent && (ts.isParenthesizedExpression(parent) || ts.isNonNullExpression(parent) || ts.isAsExpression(parent))) {
        node = parent;
        parent = parent.parent;
    }
    if (!parent)
        return true;
    if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        // `x.foo().bar` — continues if `.bar` is itself called or accessed further.
        return false;
    }
    if (ts.isElementAccessExpression(parent) && parent.expression === node)
        return false;
    if (ts.isCallExpression(parent) && parent.expression === node)
        return false;
    return true;
}
/** Name of a property/identifier/string-literal name node. */
export function nameText(name) {
    if (!name)
        return undefined;
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name))
        return name.text;
    if (ts.isStringLiteralLike(name) || ts.isNumericLiteral(name))
        return name.text;
    if (ts.isComputedPropertyName(name)) {
        const e = unwrapExpr(name.expression);
        if (ts.isStringLiteralLike(e) || ts.isNumericLiteral(e))
            return e.text;
    }
    return undefined;
}
/** Dotted text of an entity-name-like expression (`a.b.c`), else undefined. */
export function dottedName(node) {
    const e = unwrapExpr(node);
    if (ts.isIdentifier(e))
        return e.text;
    if (e.kind === ts.SyntaxKind.ThisKeyword)
        return "this";
    if (ts.isPropertyAccessExpression(e)) {
        const base = dottedName(e.expression);
        return base === undefined ? undefined : `${base}.${e.name.text}`;
    }
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
        const base = dottedName(e.expression);
        return base === undefined ? undefined : `${base}.${e.argumentExpression.text}`;
    }
    return undefined;
}
/** Final name of a callee (`a.b.c(...)` → `c`). */
export function calleeName(call) {
    const e = unwrapExpr(call.expression);
    if (ts.isIdentifier(e))
        return e.text;
    if (ts.isPropertyAccessExpression(e))
        return e.name.text;
    if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression))
        return e.argumentExpression.text;
    return undefined;
}
export function toPosix(p) {
    return p.split(path.sep).join("/");
}
export function relFile(rootDir, fileName) {
    const rel = path.isAbsolute(fileName) ? path.relative(rootDir, fileName) : fileName;
    return toPosix(rel);
}
export function spanOf(node, rootDir) {
    const sf = node.getSourceFile();
    const start = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const end = sf.getLineAndCharacterOfPosition(node.getEnd());
    return {
        file: relFile(rootDir, sf.fileName),
        line: start.line + 1,
        col: start.character + 1,
        endLine: end.line + 1,
        endCol: end.character + 1,
    };
}
export function lineCol(node) {
    const sf = node.getSourceFile();
    const p = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return { line: p.line + 1, col: p.character + 1 };
}
export function isFunctionLike(node) {
    return (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isGetAccessorDeclaration(node) ||
        ts.isSetAccessorDeclaration(node) ||
        ts.isConstructorDeclaration(node));
}
export function isInlineFunction(node) {
    return ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}
/** Literal value of a (possibly negated) literal expression. */
export function literalValue(node) {
    const e = unwrapExpr(node);
    if (ts.isStringLiteralLike(e))
        return e.text;
    if (ts.isNumericLiteral(e))
        return Number(e.text);
    if (e.kind === ts.SyntaxKind.TrueKeyword)
        return true;
    if (e.kind === ts.SyntaxKind.FalseKeyword)
        return false;
    if (e.kind === ts.SyntaxKind.NullKeyword)
        return null;
    if (ts.isIdentifier(e) && e.text === "undefined")
        return undefined;
    if (ts.isVoidExpression(e))
        return undefined;
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(unwrapExpr(e.operand))) {
        return -Number(unwrapExpr(e.operand).text);
    }
    return NOT_LITERAL;
}
export const NOT_LITERAL = Symbol("not-literal");
/** Resolves an identifier to the symbol of its declaration, following import aliases. */
export function resolveSymbol(checker, node) {
    if (!checker)
        return undefined;
    let sym;
    try {
        sym = checker.getSymbolAtLocation(node);
        if (!sym && ts.isPropertyAccessExpression(node))
            sym = checker.getSymbolAtLocation(node.name);
        if (sym && sym.flags & ts.SymbolFlags.Alias)
            sym = checker.getAliasedSymbol(sym);
    }
    catch {
        return undefined;
    }
    return sym;
}
/** First value declaration of an expression's symbol. */
export function declarationOf(checker, node) {
    const sym = resolveSymbol(checker, node);
    if (!sym)
        return undefined;
    return sym.valueDeclaration ?? sym.declarations?.[0];
}
/**
 * Follows `const x = <init>` bindings (any depth up to `maxDepth`) and returns the final initializer.
 * Works without a checker for same-file identifiers by name lookup.
 */
export function resolveConstInitializer(checker, node, maxDepth = 6) {
    let cur = unwrapExpr(node);
    for (let i = 0; i < maxDepth; i++) {
        if (!ts.isIdentifier(cur))
            return cur;
        const decl = declarationOf(checker, cur) ?? findLocalDeclaration(cur);
        if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer || !ts.isIdentifier(decl.name))
            return cur;
        if (!isConstDeclaration(decl))
            return cur;
        cur = unwrapExpr(decl.initializer);
    }
    return cur;
}
export function isConstDeclaration(decl) {
    const list = decl.parent;
    return ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Const) !== 0;
}
/** Name-based lookup of a same-file declaration when no checker is available. */
export function findLocalDeclaration(id) {
    const sf = id.getSourceFile();
    let found;
    const visit = (n) => {
        if (found)
            return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === id.text && n.getStart() < id.getStart()) {
            found = n;
            return;
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return found;
}
/** String constant value of an expression (literal, const binding, or enum member). */
export function constString(checker, node) {
    if (!node)
        return undefined;
    const e = resolveConstInitializer(checker, node);
    if (ts.isStringLiteralLike(e))
        return e.text;
    if (checker && (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e))) {
        try {
            const v = checker.getConstantValue(e);
            if (typeof v === "string")
                return v;
        }
        catch {
            /* ignore */
        }
    }
    if (checker) {
        try {
            const t = checker.getTypeAtLocation(e);
            if (t.isStringLiteral())
                return t.value;
        }
        catch {
            /* ignore */
        }
    }
    return undefined;
}
/** String array from `["a", "b"]` (resolving const bindings). */
export function constStringArray(checker, node) {
    if (!node)
        return undefined;
    const e = resolveConstInitializer(checker, node);
    if (!ts.isArrayLiteralExpression(e)) {
        const s = constString(checker, e);
        return s === undefined ? undefined : [s];
    }
    const out = [];
    for (const el of e.elements) {
        if (ts.isSpreadElement(el)) {
            const inner = constStringArray(checker, el.expression);
            if (!inner)
                return undefined;
            out.push(...inner);
            continue;
        }
        const s = constString(checker, el);
        if (s === undefined)
            return undefined;
        out.push(s);
    }
    return out;
}
/** Object-literal property lookup by name (after const resolution). */
export function objectProp(checker, obj, name) {
    if (!obj)
        return undefined;
    const e = resolveConstInitializer(checker, obj);
    if (!ts.isObjectLiteralExpression(e))
        return undefined;
    for (const p of e.properties) {
        if (ts.isPropertyAssignment(p) && nameText(p.name) === name)
            return p.initializer;
        if (ts.isShorthandPropertyAssignment(p) && p.name.text === name)
            return p.name;
        if (ts.isMethodDeclaration(p) && nameText(p.name) === name)
            return p;
    }
    return undefined;
}
export function objectLiteralOf(checker, node) {
    if (!node)
        return undefined;
    const e = resolveConstInitializer(checker, node);
    return ts.isObjectLiteralExpression(e) ? e : undefined;
}
/** Text of a node with whitespace collapsed (for labels/diagnostics). */
export function compactText(node, max = 160) {
    let text;
    try {
        text = node.getText();
    }
    catch {
        return "<synthetic>";
    }
    const t = text.replace(/\s+/g, " ").trim();
    return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
const typeTextCache = new WeakMap();
/** Lightweight shallow type summary without triggering `checker.typeToString` expansion on massive generic graphs (Effect, React, Router). */
function shallowTypeText(checker, t, depth = 0) {
    if (depth > 2)
        return "";
    if (t.isUnion()) {
        const parts = t.types.slice(0, 6).map((m) => shallowTypeText(checker, m, depth + 1)).filter(Boolean);
        return parts.join(" | ");
    }
    if (t.isIntersection()) {
        const parts = t.types.slice(0, 6).map((m) => shallowTypeText(checker, m, depth + 1)).filter(Boolean);
        return parts.join(" & ");
    }
    if (t.isStringLiteral())
        return JSON.stringify(t.value);
    const sym = t.aliasSymbol?.name ?? t.symbol?.name;
    const args = t.aliasTypeArguments ?? (t.typeArguments);
    if (sym && sym !== "__type" && sym !== "__object") {
        // Preserve 1-level string literal / named type args (e.g. `Id<"applications">`, `Kysely<DB>`).
        if (args && args.length > 0 && args.length <= 3 && depth === 0) {
            const argStrs = args.map((a) => (a.isStringLiteral() ? JSON.stringify(a.value) : (a.aliasSymbol?.name ?? a.symbol?.name ?? ""))).filter(Boolean);
            if (argStrs.length > 0)
                return `${sym}<${argStrs.join(", ")}>`;
        }
        return sym;
    }
    return "";
}
/** Type text of an expression (cached; shallow symbol extraction avoids stalling on huge generic graphs). */
export function typeText(checker, node) {
    if (!checker)
        return "";
    let byNode = typeTextCache.get(checker);
    if (!byNode) {
        byNode = new WeakMap();
        typeTextCache.set(checker, byNode);
    }
    const hit = byNode.get(node);
    if (hit !== undefined)
        return hit;
    let result = "";
    try {
        const t = checker.getTypeAtLocation(node);
        const fast = shallowTypeText(checker, t);
        if (fast) {
            result = fast;
        }
        else if (t.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.Void | ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike)) {
            result = "";
        }
        else {
            result = checker.typeToString(t, undefined, ts.TypeFormatFlags.None);
        }
    }
    catch {
        result = "";
    }
    byNode.set(node, result);
    return result;
}
/** Enclosing function-like node (or undefined at module level). */
export function enclosingFunction(node) {
    let cur = node.parent;
    while (cur) {
        if (isFunctionLike(cur))
            return cur;
        cur = cur.parent;
    }
    return undefined;
}
/** Module specifiers imported by a source file (static imports, re-exports, dynamic imports, requires). */
export function importSpecifiers(sf) {
    const out = [];
    for (const st of sf.statements) {
        if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
            out.push(st.moduleSpecifier.text);
        }
    }
    const visit = (n) => {
        if (ts.isCallExpression(n)) {
            const callee = n.expression;
            if ((callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) &&
                n.arguments[0] &&
                ts.isStringLiteralLike(n.arguments[0])) {
                out.push(n.arguments[0].text);
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
}
/** Names imported from modules matching `pred`, mapped local → imported name. */
export function importedNames(sf, pred) {
    const out = new Map();
    for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !pred(st.moduleSpecifier.text))
            continue;
        const clause = st.importClause;
        if (!clause)
            continue;
        if (clause.name)
            out.set(clause.name.text, "default");
        const nb = clause.namedBindings;
        if (nb && ts.isNamedImports(nb)) {
            for (const el of nb.elements)
                out.set(el.name.text, (el.propertyName ?? el.name).text);
        }
        else if (nb && ts.isNamespaceImport(nb)) {
            out.set(nb.name.text, "*");
        }
    }
    return out;
}
/** Deterministic stable sort helper. */
export function sortBy(items, key) {
    return [...items].sort((a, b) => {
        const ka = key(a);
        const kb = key(b);
        return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
}
/** `ts.SyntaxKind` → IR binary operator. */
export function binaryOpOf(kind) {
    switch (kind) {
        case ts.SyntaxKind.EqualsEqualsEqualsToken:
            return "===";
        case ts.SyntaxKind.ExclamationEqualsEqualsToken:
            return "!==";
        case ts.SyntaxKind.EqualsEqualsToken:
            return "==";
        case ts.SyntaxKind.ExclamationEqualsToken:
            return "!=";
        case ts.SyntaxKind.LessThanToken:
            return "<";
        case ts.SyntaxKind.LessThanEqualsToken:
            return "<=";
        case ts.SyntaxKind.GreaterThanToken:
            return ">";
        case ts.SyntaxKind.GreaterThanEqualsToken:
            return ">=";
        case ts.SyntaxKind.AmpersandAmpersandToken:
            return "&&";
        case ts.SyntaxKind.BarBarToken:
            return "||";
        case ts.SyntaxKind.PlusToken:
            return "+";
        case ts.SyntaxKind.MinusToken:
            return "-";
        case ts.SyntaxKind.AsteriskToken:
            return "*";
        case ts.SyntaxKind.SlashToken:
            return "/";
        case ts.SyntaxKind.QuestionQuestionToken:
            return "??";
        default:
            return undefined;
    }
}
//# sourceMappingURL=ast.js.map