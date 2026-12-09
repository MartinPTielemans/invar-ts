/**
 * Static loaders for `invar.rules.ts` (→ pure `RulesSpec`) and `invar.config.ts` (→ `InvarConfig`),
 * plus the legacy `defineFlow` constant-`hydrate()` lint.
 *
 * Uses `ts.createSourceFile` / the TypeChecker only — application code is NEVER executed.
 */
import ts from "typescript";
import type { InvarConfig, RulesSpec } from "../ir/rules.js";
type Json = string | number | boolean | null | Json[] | {
    [k: string]: Json;
};
interface StaticEnv {
    readonly sf: ts.SourceFile;
    readonly checker?: ts.TypeChecker;
}
/** Statically evaluates a JSON-like expression (literals, arrays, objects, const refs, `as const`). */
export declare function staticJson(node: ts.Expression | undefined, env: StaticEnv, depth?: number): Json | undefined;
/**
 * Statically extracts an `invar.rules.ts` file into a pure `RulesSpec`.
 * Supports `entity(schema.t)`, `entity("t")`, and `entity<Doc<"t">>("t")` bindings with rules
 * chained (`.lifecycle(...)`), passed as arguments (`entity(t, [lifecycle(...)])`), or as an
 * object keyed by rule kind (`entity(t, { lifecycle: {...}, row: {...} })`), plus top-level rule
 * calls whose first argument is the entity (`lifecycle(schema.t, {...})`).
 */
export declare function loadRulesSpec(filePath: string, program?: ts.Program, knownEntities?: readonly string[]): RulesSpec;
export declare function rulesSpecFromSource(sf: ts.SourceFile, checker?: ts.TypeChecker, knownEntities?: readonly string[]): RulesSpec;
/** Statically loads `invar.config.ts` from `rootDir` (or an in-memory `files` map). */
export declare function loadInvarConfig(rootDir: string, files?: Readonly<Record<string, string>>): InvarConfig | undefined;
export declare function configFromSource(sf: ts.SourceFile): InvarConfig | undefined;
export interface ConstantHydrateWarning {
    readonly file: string;
    readonly line: number;
    readonly col: number;
    /** Flow expression the hydrate is called on (e.g. `MilestoneLifecycle`). */
    readonly flow: string;
    /** Dotted state paths hydrated from constant literals. */
    readonly constantFields: readonly string[];
    /** True when every hydrated leaf is a constant (the hydrate proves nothing about real data). */
    readonly allConstant: boolean;
    readonly message: string;
}
/** Scans a source file for legacy `<Flow>.hydrate({...})` calls fed constant literals. */
export declare function constantHydratesInSource(sf: ts.SourceFile, rootDir: string): ConstantHydrateWarning[];
/** Lint: legacy `defineFlow` `hydrate()` calls with constant literals across a project. */
export declare function detectConstantHydrates(rootDir: string, options?: {
    files?: Readonly<Record<string, string>>;
    includeTests?: boolean;
}): ConstantHydrateWarning[];
export {};
//# sourceMappingURL=rules-loader.d.ts.map