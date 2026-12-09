/**
 * `ts.Program` + `ts.TypeChecker` loader for a project root (tsconfig-driven or file scan),
 * with an in-memory synthetic file mode for fast conformance-corpus tests.
 *
 * Never executes application code.
 */
import ts from "typescript";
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
export declare function isTestLikeFile(rel: string): boolean;
/** Whether a root-relative file is analyzed (not merely type-loaded). */
export declare function isAnalyzedFile(rel: string, options: Pick<LoadProgramOptions, "includeTests" | "exclude">): boolean;
export declare function loadProgram(options: LoadProgramOptions): LoadedProgram;
//# sourceMappingURL=program.d.ts.map