/**
 * Shared TypeScript AST utilities for `src/extract/` and `src/adapters/`.
 *
 * Pure syntax/TypeChecker helpers. Never executes application code.
 */
import ts from "typescript";
import type { SourceSpan } from "../ir/facts.js";
/** One link of a fluent call chain, e.g. `.where(p)` or a plain property access `.query`. */
export interface ChainLink {
    readonly name: string;
    /** Call arguments; `undefined` when the link is a plain property access (no call). */
    readonly args: readonly ts.Expression[] | undefined;
    readonly typeArgs?: readonly ts.TypeNode[];
    /** The node that ends at this link (call expression or property access). */
    readonly node: ts.Expression;
}
/**
 * A flattened fluent chain: `db.update(t).set(x).where(p)` →
 * `{ root: db, links: [update(t), set(x), where(p)] }`.
 *
 * When the root itself is called (`knex("t").where(...)`, `fetch(url)`), `rootCall` carries its args.
 */
export interface CallChain {
    readonly root: ts.Expression;
    readonly rootCall?: {
        readonly args: readonly ts.Expression[];
        readonly node: ts.CallExpression;
    };
    readonly links: readonly ChainLink[];
    /** Outermost node of the chain. */
    readonly top: ts.Expression;
}
export declare function unwrapExpr(node: ts.Expression): ts.Expression;
/** Unwraps `await`, parentheses, casts. */
export declare function unwrapAwait(node: ts.Expression): ts.Expression;
export declare function flattenChain(top: ts.Expression): CallChain;
/** True when `call` is the outermost call of a fluent chain (not followed by `.x(...)`). */
export declare function isChainTop(call: ts.CallExpression): boolean;
/** Name of a property/identifier/string-literal name node. */
export declare function nameText(name: ts.Node | undefined): string | undefined;
/** Dotted text of an entity-name-like expression (`a.b.c`), else undefined. */
export declare function dottedName(node: ts.Expression): string | undefined;
/** Final name of a callee (`a.b.c(...)` → `c`). */
export declare function calleeName(call: ts.CallExpression): string | undefined;
export declare function toPosix(p: string): string;
export declare function relFile(rootDir: string, fileName: string): string;
export declare function spanOf(node: ts.Node, rootDir: string): SourceSpan;
export declare function lineCol(node: ts.Node): {
    line: number;
    col: number;
};
export declare function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration & {
    body?: ts.ConciseBody;
};
export declare function isInlineFunction(node: ts.Node): node is ts.ArrowFunction | ts.FunctionExpression;
/** Literal value of a (possibly negated) literal expression. */
export declare function literalValue(node: ts.Expression): string | number | boolean | null | undefined | typeof NOT_LITERAL;
export declare const NOT_LITERAL: unique symbol;
/** Resolves an identifier to the symbol of its declaration, following import aliases. */
export declare function resolveSymbol(checker: ts.TypeChecker | undefined, node: ts.Node): ts.Symbol | undefined;
/** First value declaration of an expression's symbol. */
export declare function declarationOf(checker: ts.TypeChecker | undefined, node: ts.Node): ts.Declaration | undefined;
/**
 * Follows `const x = <init>` bindings (any depth up to `maxDepth`) and returns the final initializer.
 * Works without a checker for same-file identifiers by name lookup.
 */
export declare function resolveConstInitializer(checker: ts.TypeChecker | undefined, node: ts.Expression, maxDepth?: number): ts.Expression;
export declare function isConstDeclaration(decl: ts.VariableDeclaration): boolean;
/** Name-based lookup of a same-file declaration when no checker is available. */
export declare function findLocalDeclaration(id: ts.Identifier): ts.VariableDeclaration | undefined;
/** String constant value of an expression (literal, const binding, or enum member). */
export declare function constString(checker: ts.TypeChecker | undefined, node: ts.Expression | undefined): string | undefined;
/** String array from `["a", "b"]` (resolving const bindings). */
export declare function constStringArray(checker: ts.TypeChecker | undefined, node: ts.Expression | undefined): string[] | undefined;
/** Object-literal property lookup by name (after const resolution). */
export declare function objectProp(checker: ts.TypeChecker | undefined, obj: ts.Expression | undefined, name: string): ts.Expression | undefined;
export declare function objectLiteralOf(checker: ts.TypeChecker | undefined, node: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined;
/** Text of a node with whitespace collapsed (for labels/diagnostics). */
export declare function compactText(node: ts.Node, max?: number): string;
/** Type text of an expression (cached; shallow symbol extraction avoids stalling on huge generic graphs). */
export declare function typeText(checker: ts.TypeChecker | undefined, node: ts.Node): string;
/** Enclosing function-like node (or undefined at module level). */
export declare function enclosingFunction(node: ts.Node): (ts.FunctionLikeDeclaration & ts.Node) | undefined;
/** Module specifiers imported by a source file (static imports, re-exports, dynamic imports, requires). */
export declare function importSpecifiers(sf: ts.SourceFile): string[];
/** Names imported from modules matching `pred`, mapped local → imported name. */
export declare function importedNames(sf: ts.SourceFile, pred: (spec: string) => boolean): Map<string, string>;
/** Deterministic stable sort helper. */
export declare function sortBy<T>(items: readonly T[], key: (t: T) => string): T[];
/** `ts.SyntaxKind` → IR binary operator. */
export declare function binaryOpOf(kind: ts.SyntaxKind): "===" | "!==" | "<" | "<=" | ">" | ">=" | "&&" | "||" | "+" | "-" | "*" | "/" | "==" | "!=" | "??" | undefined;
//# sourceMappingURL=ast.d.ts.map