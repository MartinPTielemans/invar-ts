/**
 * Entrypoint recognizers: TanStack Start (`createServerFn`), Next.js App Router route handlers +
 * Server Actions (`"use server"`), Hono/Express/Fastify routes, tRPC procedures, Convex functions,
 * and Cloudflare Workers module handlers.
 */

import ts from "typescript";
import type { EntrypointExposure } from "../ir/facts.js";
import { calleeName, dottedName, flattenChain, typeText, unwrapExpr } from "../extract/ast.js";
import type { ConvexCtxKind, EntrypointContext, EntrypointMatch, EntrypointRecognizer } from "./types.js";

const AUTH_RE = /auth|session|protected|admin|private|requireuser|clerk|kinde|signedin|loggedin/i;
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function paramNames(fn: ts.FunctionLikeDeclaration): string[] {
  const out: string[] = [];
  for (const p of fn.parameters) {
    if (ts.isIdentifier(p.name)) out.push(p.name.text);
    else if (ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements) {
        const key = el.propertyName ? el.propertyName.getText() : (el.name as ts.Identifier).text;
        out.push(key);
      }
    }
  }
  return out;
}

function exposureFromName(name: string, fallback: EntrypointExposure): EntrypointExposure {
  if (/webhook|callback\/stripe|stripe\/events/i.test(name)) return "webhook";
  if (/(^|[^a-z])cron|scheduled/i.test(name)) return "cron";
  return fallback;
}

function ownerVariableName(node: ts.Node): string | undefined {
  let cur: ts.Node | undefined = node.parent;
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name)) return cur.name.text;
    if (ts.isPropertyAssignment(cur) && !["handler", "resolve"].includes(cur.name.getText())) return cur.name.getText();
    if (ts.isExportAssignment(cur)) return "default";
    cur = cur.parent;
  }
  return undefined;
}

/** The call a function is passed to as an argument (directly or as `handler:` property). */
function enclosingCallArg(fn: ts.Node): { call: ts.CallExpression; viaProperty?: string } | undefined {
  const parent = fn.parent;
  if (parent && ts.isCallExpression(parent) && parent.arguments.includes(fn as ts.Expression)) return { call: parent };
  if (parent && ts.isPropertyAssignment(parent)) {
    const obj = parent.parent;
    const call = obj?.parent;
    if (obj && ts.isObjectLiteralExpression(obj) && call && ts.isCallExpression(call) && call.arguments.includes(obj)) {
      return { call, viaProperty: parent.name.getText() };
    }
  }
  if (parent && ts.isMethodDeclaration(fn) && ts.isObjectLiteralExpression(parent)) {
    const call = parent.parent;
    if (call && ts.isCallExpression(call)) return { call, viaProperty: fn.name.getText() };
  }
  return undefined;
}

function hasUseServer(body: ts.Node | undefined): boolean {
  if (!body || !ts.isBlock(body)) return false;
  const first = body.statements[0];
  return !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use server";
}

function fileHasUseServer(sf: ts.SourceFile): boolean {
  const first = sf.statements[0];
  return !!first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && first.expression.text === "use server";
}

function isExported(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node;
  while (cur && !ts.isSourceFile(cur)) {
    if (ts.isFunctionDeclaration(cur) || ts.isVariableStatement(cur)) {
      return !!(ts.getCombinedModifierFlags(cur as ts.Declaration) & ts.ModifierFlags.Export);
    }
    cur = cur.parent;
  }
  return false;
}

// ───────────────────────────── TanStack Start ─────────────────────────────

export const tanstackStartRecognizer: EntrypointRecognizer = {
  name: "tanstack-start",
  recognize(fn, ctx) {
    const site = enclosingCallArg(fn);
    if (!site || site.viaProperty) return undefined;
    if (calleeName(site.call) !== "handler") return undefined;
    const chain = flattenChain(site.call);
    const rootName = dottedName(chain.root) ?? "";
    if (rootName !== "createServerFn" && !/createServerFn/.test(chain.root.getText())) return undefined;
    const middleware = chain.links.filter((l) => l.name === "middleware").flatMap((l) => l.args ?? []);
    const mwNames = middleware.flatMap((m) => {
      const e = unwrapExpr(m);
      return ts.isArrayLiteralExpression(e) ? e.elements.map((x) => x.getText()) : [e.getText()];
    });
    const symbol = ownerVariableName(site.call) ?? "serverFn";
    return {
      framework: "tanstack-start",
      symbol,
      exposure: exposureFromName(symbol, "public"),
      clientParams: paramNames(fn).filter((p) => p === "data" || p === "input"),
      declaredAuth: mwNames.filter((n) => AUTH_RE.test(n)),
    };
  },
};

// ───────────────────────────── Next.js ─────────────────────────────

export const nextjsRecognizer: EntrypointRecognizer = {
  name: "nextjs",
  recognize(fn, ctx) {
    const file = ctx.file;
    const isRoute = /(^|\/)app\/(.*\/)?route\.(t|j)sx?$/.test(file);
    const isPagesApi = /(^|\/)pages\/api\//.test(file);
    let name: string | undefined;
    if (ts.isFunctionDeclaration(fn) && fn.name) name = fn.name.text;
    else if (fn.parent && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) name = fn.parent.name.text;
    if (isRoute && name && HTTP_METHODS.has(name) && isExported(fn)) {
      return { framework: "nextjs-route", symbol: `${name} /${file.replace(/(^|.*\/)app\//, "").replace(/\/?route\.\w+$/, "")}`, exposure: exposureFromName(file, "public"), clientParams: paramNames(fn) };
    }
    if (isPagesApi && fn.parent && (ts.isExportAssignment(fn.parent) || (ts.isFunctionDeclaration(fn) && !!(ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Default)))) {
      return { framework: "nextjs-pages-api", symbol: `API /${file.replace(/(^|.*\/)pages\//, "").replace(/\.\w+$/, "")}`, exposure: exposureFromName(file, "public"), clientParams: paramNames(fn) };
    }
    const fileLevel = fileHasUseServer(ctx.sourceFile) && isExported(fn) && !!(fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) || (fn.parent && ts.isVariableDeclaration(fn.parent)));
    if (fileLevel || hasUseServer(fn.body)) {
      const symbol = name ?? ownerVariableName(fn) ?? "serverAction";
      return { framework: "nextjs-server-action", symbol, exposure: "public", clientParams: paramNames(fn) };
    }
    return undefined;
  },
};

// ───────────────────────────── Hono / Express / Fastify ─────────────────────────────

const ROUTE_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "on", "options", "head", "route"]);

function isRouterReceiver(recv: ts.Expression, ctx: EntrypointContext): boolean {
  const t = typeText(ctx.checker, recv);
  if (/\b(Hono|Express|Router|Application|FastifyInstance|Elysia|OpenAPIHono)\b/.test(t)) return true;
  const name = dottedName(recv) ?? "";
  if (!/^(app|router|api|routes|server|hono|r)$/i.test(name.split(".").pop() ?? "")) return false;
  // Initializer check: `new Hono()`, `express()`, `Router()`, `fastify()`
  try {
    const sym = ctx.checker.getSymbolAtLocation(unwrapExpr(recv));
    const decl = sym?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
      const init = decl.initializer.getText();
      return /new\s+(Hono|OpenAPIHono|Elysia)\b|express\(\)|Router\(\)|fastify\(|express\.Router\(/.test(init);
    }
  } catch {
    /* ignore */
  }
  return true;
}

export const httpRouterRecognizer: EntrypointRecognizer = {
  name: "http-router",
  recognize(fn, ctx) {
    const site = enclosingCallArg(fn);
    if (!site || site.viaProperty) return undefined;
    const callee = unwrapExpr(site.call.expression);
    if (!ts.isPropertyAccessExpression(callee) || !ROUTE_METHODS.has(callee.name.text)) return undefined;
    const pathArg = site.call.arguments[0];
    const path = pathArg && ts.isStringLiteralLike(unwrapExpr(pathArg)) ? (unwrapExpr(pathArg) as ts.StringLiteral).text : undefined;
    if (path === undefined) return undefined;
    // Must be the final handler (or any handler after the path).
    if (site.call.arguments.indexOf(fn as ts.Expression) < 1) return undefined;
    if (!isRouterReceiver(callee.expression, ctx)) return undefined;
    const method = callee.name.text.toUpperCase();
    const middleware = site.call.arguments.slice(1).filter((a) => a !== fn).map((a) => a.getText());
    return {
      framework: "http-router",
      symbol: `${method} ${path}`,
      exposure: exposureFromName(path, "public"),
      clientParams: paramNames(fn),
      declaredAuth: middleware.filter((m) => AUTH_RE.test(m)),
    };
  },
};

// ───────────────────────────── tRPC ─────────────────────────────

export const trpcRecognizer: EntrypointRecognizer = {
  name: "trpc",
  recognize(fn) {
    const site = enclosingCallArg(fn);
    if (!site || site.viaProperty) return undefined;
    const name = calleeName(site.call);
    if (name !== "mutation" && name !== "query" && name !== "subscription") return undefined;
    const chain = flattenChain(site.call);
    const callee = unwrapExpr(site.call.expression);
    if (!ts.isPropertyAccessExpression(callee)) return undefined;
    const rootText = dottedName(chain.root) ?? chain.root.getText();
    if (!/procedure/i.test(rootText) && !chain.links.some((l) => l.name === "procedure")) return undefined;
    const uses = chain.links.filter((l) => l.name === "use").flatMap((l) => (l.args ?? []).map((a) => a.getText()));
    const declaredAuth = [rootText, ...uses].filter((t) => AUTH_RE.test(t) && !/^public/i.test(t));
    const symbol = ownerVariableName(site.call) ?? name;
    return { framework: "trpc", symbol, exposure: exposureFromName(symbol, "public"), clientParams: ["input"], declaredAuth };
  },
};

// ───────────────────────────── Convex ─────────────────────────────

const CONVEX_WRAPPERS: Record<string, { ctx: ConvexCtxKind; exposure: EntrypointExposure }> = {
  mutation: { ctx: "mutation", exposure: "public" },
  query: { ctx: "query", exposure: "public" },
  action: { ctx: "action", exposure: "public" },
  httpAction: { ctx: "action", exposure: "public" },
  internalMutation: { ctx: "mutation", exposure: "internal" },
  internalQuery: { ctx: "query", exposure: "internal" },
  internalAction: { ctx: "action", exposure: "internal" },
};

function convexWrapper(name: string): { ctx: ConvexCtxKind; exposure: EntrypointExposure } | undefined {
  if (CONVEX_WRAPPERS[name]) return CONVEX_WRAPPERS[name];
  // Custom wrappers (convex-helpers `customMutation`): `authedMutation`, `internalAdminQuery`, ...
  const m = /^(internal)?\w*?(Mutation|Query|Action)$/.exec(name);
  if (!m) return undefined;
  const ctx: ConvexCtxKind = m[2] === "Mutation" ? "mutation" : m[2] === "Query" ? "query" : "action";
  return { ctx, exposure: m[1] || /^internal/i.test(name) ? "internal" : "public" };
}

function fileImportsConvex(sf: ts.SourceFile): boolean {
  return sf.statements.some(
    (st) =>
      ts.isImportDeclaration(st) &&
      ts.isStringLiteral(st.moduleSpecifier) &&
      /(^convex\/|_generated\/server$|^convex-helpers\/|\/functions$|\/customFunctions$)/.test(st.moduleSpecifier.text),
  );
}

/** Convex module path for a file: `convex/foo/bar.ts` → `foo/bar`. */
export function convexModuleOf(file: string): string | undefined {
  const idx = file.lastIndexOf("convex/");
  if (idx < 0) return undefined;
  return file.slice(idx + "convex/".length).replace(/\.(ts|tsx|js|mjs|cts|mts)$/, "");
}

export const convexRecognizer: EntrypointRecognizer = {
  name: "convex",
  recognize(fn, ctx) {
    const site = enclosingCallArg(fn);
    if (!site) return undefined;
    const callee = unwrapExpr(site.call.expression);
    if (!ts.isIdentifier(callee)) return undefined;
    const w = convexWrapper(callee.text);
    if (!w) return undefined;
    if (site.viaProperty && site.viaProperty !== "handler") return undefined;
    if (!site.viaProperty && site.call.arguments[0] !== fn) return undefined;
    if (!fileImportsConvex(ctx.sourceFile)) return undefined;
    const symbol = ownerVariableName(site.call) ?? "default";
    const mod = convexModuleOf(ctx.file);
    const argsObj = site.call.arguments[0] && ts.isObjectLiteralExpression(unwrapExpr(site.call.arguments[0])) ? (unwrapExpr(site.call.arguments[0]) as ts.ObjectLiteralExpression) : undefined;
    const argsProp = argsObj?.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === "args") as ts.PropertyAssignment | undefined;
    const argKeys = argsProp && ts.isObjectLiteralExpression(unwrapExpr(argsProp.initializer)) ? (unwrapExpr(argsProp.initializer) as ts.ObjectLiteralExpression).properties.map((p) => p.name?.getText() ?? "").filter(Boolean) : [];
    const second = fn.parameters[1];
    const destructured = second && ts.isObjectBindingPattern(second.name) ? second.name.elements.map((e) => (e.propertyName ?? e.name).getText()) : second && ts.isIdentifier(second.name) ? [second.name.text] : [];
    const exposure = callee.text === "httpAction" ? exposureFromName(symbol, "public") : w.exposure;
    return {
      framework: "convex",
      symbol,
      exposure,
      clientParams: exposure === "internal" ? [] : [...new Set([...argKeys, ...destructured])],
      convexCtx: w.ctx,
      ...(mod ? { convexId: `${mod}:${symbol}` } : {}),
    };
  },
};

// ───────────────────────────── Cloudflare Workers ─────────────────────────────

export const workersRecognizer: EntrypointRecognizer = {
  name: "cloudflare-workers",
  recognize(fn) {
    // export default { fetch(req, env) {}, scheduled() {}, queue() {} }
    const parent = fn.parent;
    let key: string | undefined;
    let obj: ts.Node | undefined;
    if (ts.isMethodDeclaration(fn) && parent && ts.isObjectLiteralExpression(parent)) {
      key = fn.name.getText();
      obj = parent;
    } else if (parent && ts.isPropertyAssignment(parent) && parent.parent && ts.isObjectLiteralExpression(parent.parent)) {
      key = parent.name.getText();
      obj = parent.parent;
    }
    if (!key || !obj) return undefined;
    let cur: ts.Node | undefined = obj.parent;
    while (cur && (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isParenthesizedExpression(cur))) cur = cur.parent;
    if (!cur || !ts.isExportAssignment(cur)) return undefined;
    if (key === "fetch") return { framework: "cloudflare-workers", symbol: "default.fetch", exposure: "public", clientParams: paramNames(fn).slice(0, 1) };
    if (key === "scheduled") return { framework: "cloudflare-workers", symbol: "default.scheduled", exposure: "cron", clientParams: [] };
    if (key === "queue") return { framework: "cloudflare-workers", symbol: "default.queue", exposure: "internal", clientParams: [] };
    if (key === "email") return { framework: "cloudflare-workers", symbol: "default.email", exposure: "webhook", clientParams: paramNames(fn).slice(0, 1) };
    return undefined;
  },
};

export const DEFAULT_ENTRYPOINT_RECOGNIZERS: readonly EntrypointRecognizer[] = [
  convexRecognizer,
  tanstackStartRecognizer,
  nextjsRecognizer,
  trpcRecognizer,
  httpRouterRecognizer,
  workersRecognizer,
];

/** First matching recognizer for a function. */
export function recognizeEntrypoint(
  fn: ts.FunctionLikeDeclaration,
  ctx: EntrypointContext,
  recognizers: readonly EntrypointRecognizer[] = DEFAULT_ENTRYPOINT_RECOGNIZERS,
): (EntrypointMatch & { recognizer: string }) | undefined {
  for (const r of recognizers) {
    let m: EntrypointMatch | undefined;
    try {
      m = r.recognize(fn, ctx);
    } catch {
      m = undefined;
    }
    if (m) return { ...m, recognizer: r.name };
  }
  return undefined;
}
