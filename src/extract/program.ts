/**
 * `ts.Program` + `ts.TypeChecker` loader for a project root (tsconfig-driven or file scan),
 * with an in-memory synthetic file mode for fast conformance-corpus tests.
 *
 * Never executes application code.
 */

import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import { toPosix } from "./ast.js";

export interface LoadProgramOptions {
  readonly rootDir: string;
  /** In-memory files keyed by root-relative path (no disk access for these). */
  readonly files?: Readonly<Record<string, string>>;
  /** Include test/spec/seed/fixture files (excluded by default). */
  readonly includeTests?: boolean;
  /** Extra exclude globs/substrings (from `invar.config.ts` `exclude`). */
  readonly exclude?: readonly string[];
  /** Explicit tsconfig path (default: `<rootDir>/tsconfig.json` when present). */
  readonly tsconfigPath?: string;
}

export interface LoadedProgram {
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly rootDir: string;
  /** Source files selected for analysis (project files only, filtered). */
  readonly sourceFiles: readonly ts.SourceFile[];
  /** True when loaded from an in-memory `files` map. */
  readonly virtual: boolean;
  /** Reads a root-relative file from the in-memory map or disk. */
  readFile(rel: string): string | undefined;
}

const DEFAULT_EXCLUDED_DIRS = new Set(["node_modules", "dist", "build", ".git", ".next", ".output", ".turbo", ".wrangler", "coverage", "_generated", ".vercel", ".svelte-kit"]);

const TEST_FILE_RE = /(^|\/)(__tests__|__mocks__|tests?|testing|e2e|fixtures?|seeds?|scripts|migrations?)(\/|$)|\.(test|spec|e2e|e2e-spec|integration-test|bench|stories)\.[cm]?[tj]sx?$|(^|\/)seed[^/]*\.[cm]?[tj]sx?$/i;
const SOURCE_EXT_RE = /\.(ts|tsx|mts|cts)$/;

export function isTestLikeFile(rel: string): boolean {
  return TEST_FILE_RE.test(rel);
}

function matchesExclude(rel: string, patterns: readonly string[]): boolean {
  for (const p of patterns) {
    if (!p) continue;
    if (p.includes("*")) {
      const re = new RegExp(
        "^" +
          p
            .split("**")
            .map((seg) => seg.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*"))
            .join(".*") +
          "$",
      );
      if (re.test(rel)) return true;
    } else if (rel === p || rel.startsWith(p.endsWith("/") ? p : `${p}/`) || rel.includes(`/${p}/`)) {
      return true;
    }
  }
  return false;
}

/** Whether a root-relative file is analyzed (not merely type-loaded). */
export function isAnalyzedFile(rel: string, options: Pick<LoadProgramOptions, "includeTests" | "exclude">): boolean {
  if (!SOURCE_EXT_RE.test(rel) || rel.endsWith(".d.ts")) return false;
  if (rel.startsWith("../")) return false;
  const parts = rel.split("/");
  if (parts.some((p) => DEFAULT_EXCLUDED_DIRS.has(p))) return false;
  if (!options.includeTests && isTestLikeFile(rel)) return false;
  if (options.exclude && matchesExclude(rel, options.exclude)) return false;
  return true;
}

function scanDir(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".") continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (DEFAULT_EXCLUDED_DIRS.has(e.name)) continue;
      scanDir(full, out);
    } else if (e.isFile() && SOURCE_EXT_RE.test(e.name) && !e.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
}

const BASE_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  strict: true,
  allowJs: false,
  skipLibCheck: true,
  noEmit: true,
  esModuleInterop: true,
  jsx: ts.JsxEmit.Preserve,
  resolveJsonModule: true,
  allowImportingTsExtensions: true,
};

export function loadProgram(options: LoadProgramOptions): LoadedProgram {
  const rootDir = path.resolve(options.rootDir);
  if (options.files) return loadVirtualProgram(rootDir, options);

  const readFile = (rel: string): string | undefined => {
    try {
      return fs.readFileSync(path.join(rootDir, rel), "utf8");
    } catch {
      return undefined;
    }
  };

  let compilerOptions: ts.CompilerOptions = { ...BASE_OPTIONS };
  let rootNames: string[] = [];
  const tsconfigPath = options.tsconfigPath ?? path.join(rootDir, "tsconfig.json");
  if (fs.existsSync(tsconfigPath)) {
    const cfg = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (!cfg.error) {
      const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, path.dirname(tsconfigPath));
      compilerOptions = { ...parsed.options, noEmit: true, skipLibCheck: true };
      rootNames = parsed.fileNames.filter((f) => SOURCE_EXT_RE.test(f));
      // Solution-style tsconfig (`files: []` + references): fall back to scanning.
      if (rootNames.length === 0 && parsed.projectReferences?.length) rootNames = [];
    }
  }
  if (rootNames.length === 0) {
    const scanned: string[] = [];
    scanDir(rootDir, scanned);
    rootNames = scanned;
  }
  // Always include analyzable files under rootDir even if the tsconfig `include` misses them (e.g. `convex/`).
  const scanned: string[] = [];
  scanDir(rootDir, scanned);
  const rootSet = new Set(rootNames.map((f) => path.resolve(f)));
  for (const f of scanned) if (!rootSet.has(path.resolve(f))) rootNames.push(f);

  const filtered = rootNames.filter((f) => isAnalyzedFile(toPosix(path.relative(rootDir, f)), options));
  const program = ts.createProgram({ rootNames: filtered, options: compilerOptions });
  const checker = program.getTypeChecker();
  const sourceFiles = program
    .getSourceFiles()
    .filter((sf) => !sf.isDeclarationFile && isAnalyzedFile(toPosix(path.relative(rootDir, sf.fileName)), options))
    .sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
  return { program, checker, rootDir, sourceFiles, virtual: false, readFile };
}

function loadVirtualProgram(rootDir: string, options: LoadProgramOptions): LoadedProgram {
  const files = new Map<string, string>();
  for (const [rel, text] of Object.entries(options.files ?? {})) {
    files.set(path.resolve(rootDir, rel), text);
  }
  const readFile = (rel: string): string | undefined => files.get(path.resolve(rootDir, rel));
  const compilerOptions: ts.CompilerOptions = { ...BASE_OPTIONS, lib: ["lib.es2022.d.ts", "lib.dom.d.ts"], types: [] };
  const host = ts.createCompilerHost(compilerOptions, true);
  const origGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    const abs = path.resolve(fileName);
    const text = files.get(abs);
    if (text !== undefined) return ts.createSourceFile(fileName, text, languageVersion, true);
    return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  const origFileExists = host.fileExists.bind(host);
  host.fileExists = (fileName) => files.has(path.resolve(fileName)) || (!path.resolve(fileName).startsWith(rootDir + path.sep) && origFileExists(fileName));
  const origReadFile = host.readFile.bind(host);
  host.readFile = (fileName) => files.get(path.resolve(fileName)) ?? origReadFile(fileName);
  host.directoryExists = (dir) => {
    const abs = path.resolve(dir);
    if (abs === rootDir) return true;
    for (const f of files.keys()) if (f.startsWith(abs + path.sep)) return true;
    return !abs.startsWith(rootDir + path.sep) && ts.sys.directoryExists(dir);
  };
  host.getCurrentDirectory = () => rootDir;

  const rootNames = [...files.keys()].filter((f) => SOURCE_EXT_RE.test(f) && !f.endsWith(".d.ts"));
  const dts = [...files.keys()].filter((f) => f.endsWith(".d.ts"));
  const program = ts.createProgram({ rootNames: [...rootNames, ...dts], options: compilerOptions, host });
  const checker = program.getTypeChecker();
  const sourceFiles = program
    .getSourceFiles()
    .filter((sf) => files.has(path.resolve(sf.fileName)) && !sf.isDeclarationFile && isAnalyzedFile(toPosix(path.relative(rootDir, sf.fileName)), options))
    .sort((a, b) => (a.fileName < b.fileName ? -1 : a.fileName > b.fileName ? 1 : 0));
  return { program, checker, rootDir, sourceFiles, virtual: true, readFile };
}
