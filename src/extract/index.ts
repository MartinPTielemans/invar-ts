/**
 * `src/extract/` public API: TypeScript program → primitive Facts IR (`irVersion: 1`).
 *
 * The ONLY layer (with `src/adapters/`) allowed to import `typescript`.
 */

import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import { IR_VERSION, type FactsIR, type HandleEscapeFact } from "../ir/facts.js";
import type { InvarConfig } from "../ir/rules.js";
import {
  DIALECT_DEFAULTS,
  freezeEntity,
  recognizeEntrypoint,
  schemaPredicate,
  selectAdapters,
  type DataAdapter,
  type DetectContext,
  type EntityBuilder,
  type EntrypointRecognizer,
  type SchemaContext,
  type SchemaRegistry,
} from "../adapters/index.js";
import { importSpecifiers, isFunctionLike, relFile, sortBy, toPosix } from "./ast.js";
import { analyzeFunction, type GlobalState } from "./analyze.js";
import { loadProgram, type LoadedProgram } from "./program.js";
import { loadInvarConfig } from "./rules-loader.js";
import { traceParamOrigins, type FunctionSummary } from "./summaries.js";

export { loadProgram, isAnalyzedFile, isTestLikeFile, type LoadProgramOptions, type LoadedProgram } from "./program.js";
export { CfgBuilder, computeDominators, dominates } from "./cfg.js";
export {
  ValueNormalizer,
  canonicalizeSources,
  negate,
  andAll,
  orAll,
  conjuncts,
  mapExpr,
  walkExpr,
  typeKeys,
  indexWaivers,
  waiversFor,
  ROW_EXISTS,
} from "./values.js";
export { resolveCallTarget, substituteParams, traceParamOrigins, type FunctionSummary, type ParamBinding } from "./summaries.js";
export {
  loadRulesSpec,
  rulesSpecFromSource,
  loadInvarConfig,
  configFromSource,
  detectConstantHydrates,
  constantHydratesInSource,
  staticJson,
  type ConstantHydrateWarning,
} from "./rules-loader.js";
export { flattenChain, isChainTop, type CallChain, type ChainLink } from "./ast.js";

export interface ExtractFactsOptions {
  /** Project root (tsconfig.json location). */
  readonly rootDir: string;
  /** In-memory files keyed by root-relative path (synthetic conformance corpus mode). */
  readonly files?: Readonly<Record<string, string>>;
  /** Analyze test/spec/seed files too (excluded by default). */
  readonly includeTests?: boolean;
  readonly exclude?: readonly string[];
  readonly tsconfigPath?: string;
  /** Explicit config (default: statically loaded `invar.config.ts`). */
  readonly config?: InvarConfig;
  /** Override the store adapter set (default: auto-detected built-ins). */
  readonly adapters?: readonly DataAdapter[];
  readonly entrypointRecognizers?: readonly EntrypointRecognizer[];
  /** Reuse an already-loaded program. */
  readonly program?: LoadedProgram;
}

export function createSchemaRegistry(): SchemaRegistry {
  const entities = new Map<string, EntityBuilder>();
  const byDeclaration = new Map<ts.Node, string>();
  return {
    entities,
    byDeclaration,
    ensure(name, adapter, sourceFile) {
      let e = entities.get(name);
      if (!e) {
        e = {
          name,
          identity: [],
          references: [],
          uniqueness: [],
          enumFields: {},
          nullableFields: [],
          ...(sourceFile ? { sourceFile } : {}),
          fields: [],
          objectFields: {},
          columnNames: {},
          adapter,
          relations: {},
        };
        entities.set(name, e);
      }
      return e;
    },
    lookup(name) {
      const exact = entities.get(name);
      if (exact) return exact;
      const lower = name.toLowerCase();
      for (const e of entities.values()) if (e.name.toLowerCase() === lower) return e;
      for (const e of entities.values()) if (e.tableName && e.tableName.toLowerCase() === lower) return e;
      return undefined;
    },
  };
}

function listFilesFor(loaded: LoadedProgram, files: Readonly<Record<string, string>> | undefined): (relDir: string) => string[] {
  return (relDir) => {
    const prefix = toPosix(relDir).replace(/\/$/, "") + "/";
    if (files) return Object.keys(files).map(toPosix).filter((f) => f.startsWith(prefix)).sort();
    const out: string[] = [];
    const walk = (abs: string): void => {
      let list: fs.Dirent[];
      try {
        list = fs.readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of list) {
        const full = path.join(abs, d.name);
        if (d.isDirectory()) {
          if (d.name !== "node_modules" && !d.name.startsWith(".")) walk(full);
        } else out.push(toPosix(path.relative(loaded.rootDir, full)));
      }
    };
    walk(path.join(loaded.rootDir, relDir));
    return out.sort();
  };
}

/**
 * Top-level function-like nodes of a source file, plus deferred service/repo method definitions
 * nested inside factory bodies (e.g. Effect `Effect.fn("...")(fn)`, `SqlSchema.*({ execute: fn })`,
 * and `const method = (...) => ...` inside `Effect.gen(function* () { ... })` factories).
 */
function topLevelFunctions(sf: ts.SourceFile): ts.Node[] {
  const out: ts.Node[] = [];
  const seen = new Set<ts.Node>();
  const add = (n: ts.Node) => {
    if (!seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  const collectNestedServiceMethods = (body: ts.Node): void => {
    const scan = (n: ts.Node): void => {
      if (isFunctionLike(n) && (n as ts.FunctionLikeDeclaration).body) {
        const p = n.parent;
        // `const fn = (...) => ...` inside a service factory
        if (p && ts.isVariableDeclaration(p) && p.initializer === n) {
          add(n);
          return;
        }
        // `SqlSchema.void({ execute: (x) => sql\`...\` })` or returned service object `{ method: (...) => ... }`
        if (p && ts.isPropertyAssignment(p) && p.initializer === n) {
          const propName = p.name.getText();
          if (propName === "execute" || (p.parent && ts.isObjectLiteralExpression(p.parent) && p.parent.parent && ts.isReturnStatement(p.parent.parent))) {
            add(n);
            return;
          }
        }
        // `Effect.fn("name")(function* () { ... })` or `Effect.fnUntraced(function* () { ... })`
        if (p && ts.isCallExpression(p) && p.arguments.includes(n as ts.Expression)) {
          const ce = ts.isCallExpression(p.expression) ? p.expression.expression : p.expression;
          const nm = ce.getText();
          if (/(^|\.)(fn|fnUntraced|fnRegular)$/.test(nm)) {
            add(n);
            return;
          }
        }
        return;
      }
      ts.forEachChild(n, scan);
    };
    scan(body);
  };
  const visit = (n: ts.Node): void => {
    if (isFunctionLike(n) && (n as ts.FunctionLikeDeclaration).body) {
      add(n);
      collectNestedServiceMethods((n as ts.FunctionLikeDeclaration).body!);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Extracts the primitive Facts IR for a project. Never executes application code. */
export function extractFacts(options: ExtractFactsOptions): FactsIR {
  const rootDir = path.resolve(options.rootDir);
  const config = options.config ?? loadInvarConfig(rootDir, options.files);
  const loaded =
    options.program ??
    loadProgram({
      rootDir,
      files: options.files,
      includeTests: options.includeTests,
      exclude: [...(options.exclude ?? []), ...(config?.exclude ?? [])],
      tsconfigPath: options.tsconfigPath,
    });
  const { program, checker } = loaded;
  const analyzed = new Set(loaded.sourceFiles);

  const specs = new Set<string>();
  for (const sf of loaded.sourceFiles) for (const s of importSpecifiers(sf)) specs.add(s);
  const detectCtx: DetectContext = {
    ts,
    program,
    checker,
    rootDir,
    sourceFiles: loaded.sourceFiles,
    importSpecifiers: specs,
    readFile: loaded.readFile,
    listFiles: listFilesFor(loaded, options.files),
    ...(config ? { config } : {}),
  };
  const selection = selectAdapters(detectCtx, config, options.adapters);
  const registry = createSchemaRegistry();
  const schemaFiles = program
    .getSourceFiles()
    .filter((sf) => !sf.isDeclarationFile && !sf.fileName.includes("/node_modules/") && !relFile(rootDir, sf.fileName).startsWith("../"));
  const schemaCtx: SchemaContext = {
    ...detectCtx,
    sourceFiles: schemaFiles,
    registry,
    dialect: selection.dialect,
    rel: (f) => relFile(rootDir, f),
    schemaExpr: (node, entity) => schemaPredicate(node, entity, checker, registry),
  };
  for (const a of selection.adapters) {
    if (!a.collectSchema) continue;
    try {
      a.collectSchema(schemaCtx);
    } catch (err) {
      // Schema collection is best-effort per adapter.
      void err;
    }
  }

  const state: GlobalState = {
    program,
    checker,
    rootDir,
    dialect: selection.dialect,
    ...(config ? { config } : {}),
    registry,
    adapters: selection.adapters,
    analyzedFiles: analyzed,
    entrypoints: new Map(),
    convexFunctions: new Map(),
    summaries: new Map(),
    inProgress: new Set(),
    waivers: new Map(),
    handlerIds: new Map(),
    usedHandlerIds: new Set(),
    usedAdapters: new Set(),
    usedDefaults: new Set(),
    convexPresent: selection.detected.includes("convex"),
    scopes: [],
    reads: [],
    writes: [],
    invokes: [],
    externals: [],
    entrypointFacts: [],
    handleEscapes: [],
    notes: new Set(),
  };

  // 1. Entrypoint discovery (also builds the Convex function-id table for cross-scope provenance).
  const recognizers = options.entrypointRecognizers ?? selection.entrypointRecognizers;
  const perFile = new Map<ts.SourceFile, ts.Node[]>();
  for (const sf of loaded.sourceFiles) {
    const fns = topLevelFunctions(sf);
    perFile.set(sf, fns);
    const file = relFile(rootDir, sf.fileName);
    for (const fn of fns) {
      const m = recognizeEntrypoint(fn as ts.FunctionLikeDeclaration, { ts, checker, sourceFile: sf, file, rootDir }, recognizers);
      if (!m) continue;
      state.entrypoints.set(fn, m);
      if (m.convexId) state.convexFunctions.set(m.convexId, fn);
    }
  }

  // 2. Analyze every top-level function (helpers are summarized on demand, memoized).
  for (const sf of loaded.sourceFiles) for (const fn of perFile.get(sf) ?? []) analyzeFunction(state, fn);

  // 3. Provenance post-pass: helper ParamRefs traced to caller reads.
  const summariesByHandler = new Map<string, FunctionSummary>();
  for (const s of state.summaries.values()) summariesByHandler.set(s.handlerId, s);
  traceParamOrigins(state.writes as never, state.invokes, summariesByHandler);

  // 3b. Infer observed enum domains for untyped text status/state columns (e.g. Drizzle SQLite `text("status")`).
  const ENUM_TOKEN_RE = /^[a-z][a-z0-9_-]{0,31}$/i;
  const STATE_FIELD_RE = /(^|\.)(status|state|stage|phase)$|Status$|State$|Stage$/i;
  const observedLiterals = new Map<string, Set<string>>();
  const writtenFields = new Set<string>();
  const recordLit = (ent: string, fld: string, val: string) => {
    if (!ENUM_TOKEN_RE.test(val)) return;
    const key = `${ent}::${fld}`;
    let set = observedLiterals.get(key);
    if (!set) observedLiterals.set(key, (set = new Set()));
    set.add(val);
  };
  const collectExprLits = (expr: import("../ir/facts.js").Expr, fallbackEntity: string) => {
    if (expr.kind === "binary" && (expr.op === "===" || expr.op === "!==")) {
      if (expr.left.kind === "field" && expr.right.kind === "literal" && typeof expr.right.value === "string") {
        recordLit(expr.left.entity ?? fallbackEntity, expr.left.path, expr.right.value);
      } else if (expr.right.kind === "field" && expr.left.kind === "literal" && typeof expr.left.value === "string") {
        recordLit(expr.right.entity ?? fallbackEntity, expr.right.path, expr.left.value);
      }
    } else if (expr.kind === "in" && expr.target.kind === "field") {
      for (const v of expr.values) {
        if (typeof v === "string") recordLit(expr.target.entity ?? fallbackEntity, expr.target.path, v);
      }
    } else if (expr.kind === "binary") {
      collectExprLits(expr.left, fallbackEntity);
      collectExprLits(expr.right, fallbackEntity);
    } else if (expr.kind === "unary") {
      collectExprLits(expr.arg, fallbackEntity);
    }
  };
  for (const w of state.writes) {
    const fws = [...w.fields, ...(w.createFields ?? []), ...(w.onConflict?.updateFields ?? [])];
    for (const fw of fws) {
      if (fw.value.kind === "literal" && typeof fw.value.value === "string") {
        recordLit(w.entity, fw.path, fw.value.value);
        writtenFields.add(`${w.entity}::${fw.path}`);
      }
      if (fw.when) collectExprLits(fw.when, w.entity);
    }
    for (const g of w.guards) collectExprLits(g.predicate, w.entity);
    for (const g of w.onConflict?.updateGuards ?? []) collectExprLits(g.predicate, w.entity);
  }
  for (const r of state.reads) {
    for (const p of r.predicates) collectExprLits(p, r.entity);
  }
  for (const [key, vals] of observedLiterals) {
    if (vals.size < 2 || !writtenFields.has(key)) continue;
    const sep = key.indexOf("::");
    const ent = key.slice(0, sep);
    const fld = key.slice(sep + 2);
    if (!STATE_FIELD_RE.test(fld)) continue;
    const builder = registry.entities.get(ent);
    if (builder && !builder.enumFields[fld]) {
      builder.enumFields[fld] = [...vals].sort();
    }
  }

  // 4. Assumptions
  const usedAdapterNames = [...new Set([...selection.detected, ...[...state.usedAdapters].filter((a) => a !== "externals")])].sort();
  const entrypointFrameworks = [...new Set([...state.entrypoints.values()].map((m) => m.framework))].sort();
  const defaults = [...state.usedDefaults]
    .sort()
    .map((key) => {
      const d = (DIALECT_DEFAULTS as Record<string, { atomicity: string; isolation: string; writeConflict: string; span: string; note: string }>)[key];
      return d ? `${key}: atomicity=${d.atomicity} isolation=${d.isolation} writeConflict=${d.writeConflict} span=${d.span} — ${d.note}` : key;
    });
  const notes = new Set(state.notes);
  if (state.writes.length === 0) {
    notes.add(selection.detected.length === 0 ? "0 writes discovered (no store adapter matched)" : "0 writes discovered");
  }
  if (state.handleEscapes.length > 0) notes.add(`${state.handleEscapes.length} HandleEscape(s): store handles reach unanalyzed code; interference-freedom upgrades are disabled for affected entities.`);
  if (config?.dialect) notes.add(`Dialect overrides from invar.config.ts: ${JSON.stringify(config.dialect)}`);
  notes.add("Closed-world assumption: only writers discovered in the analyzed files are considered for interference-freedom.");

  const escapes = dedupeEscapes(state.handleEscapes);
  const entities: Record<string, ReturnType<typeof freezeEntity>> = {};
  for (const name of [...registry.entities.keys()].sort()) entities[name] = freezeEntity(registry.entities.get(name)!);

  return {
    irVersion: IR_VERSION,
    rootDir,
    filesScanned: loaded.sourceFiles.length,
    assumptions: {
      adapters: usedAdapterNames,
      entrypoints: entrypointFrameworks,
      dialect: selection.dialect,
      defaults,
      notes: [...notes].sort(),
    },
    entities,
    scopes: sortBy(state.scopes, (s) => s.id),
    reads: sortBy(state.reads, (r) => r.id),
    writes: sortBy(state.writes, (w) => w.id),
    invokes: sortBy(state.invokes, (i) => i.id),
    externals: sortBy(state.externals, (e) => e.id),
    entrypoints: sortBy(state.entrypointFacts, (e) => e.id),
    handleEscapes: escapes,
  };
}

function dedupeEscapes(list: readonly HandleEscapeFact[]): HandleEscapeFact[] {
  const seen = new Map<string, HandleEscapeFact>();
  for (const e of list) {
    const k = `${e.file}:${String(e.line).padStart(6, "0")}:${e.reason}`;
    if (!seen.has(k)) seen.set(k, e);
  }
  return [...seen.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
}
