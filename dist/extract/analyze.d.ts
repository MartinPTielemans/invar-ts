/**
 * Per-function analyzer: walks a handler body, builds the scope tree + basic-block CFG, asks
 * adapters to recognize store operations, and emits primitive facts with guards, ack usage,
 * conflict re-reads, waivers, invokes, externals, and HandleEscapes.
 */
import ts from "typescript";
import type { EntrypointFact, ExternalFact, FieldWrite, HandleEscapeFact, InvokeFact, ReadFact, ScopeFact, WriteFact } from "../ir/facts.js";
import type { InvarConfig } from "../ir/rules.js";
import { type DataAdapter, type DialectName, type EntrypointMatch, type SchemaRegistry } from "../adapters/types.js";
import { type WaiverIndex } from "./values.js";
import { type FunctionSummary } from "./summaries.js";
export declare const AUTH_NAME_RE: RegExp;
export interface GlobalState {
    readonly program: ts.Program;
    readonly checker: ts.TypeChecker;
    readonly rootDir: string;
    readonly dialect: DialectName;
    readonly config?: InvarConfig;
    readonly registry: SchemaRegistry;
    readonly adapters: readonly DataAdapter[];
    readonly analyzedFiles: ReadonlySet<ts.SourceFile>;
    readonly entrypoints: Map<ts.Node, EntrypointMatch & {
        recognizer: string;
    }>;
    /** Convex function id (`module:fn`) → handler function node. */
    readonly convexFunctions: Map<string, ts.Node>;
    readonly summaries: Map<ts.Node, FunctionSummary>;
    readonly inProgress: Set<ts.Node>;
    readonly waivers: Map<ts.SourceFile, WaiverIndex>;
    readonly handlerIds: Map<ts.Node, string>;
    readonly usedHandlerIds: Set<string>;
    readonly usedAdapters: Set<string>;
    readonly usedDefaults: Set<string>;
    readonly convexPresent: boolean;
    readonly scopes: ScopeFact[];
    readonly reads: ReadFact[];
    readonly writes: WriteFact[];
    readonly invokes: InvokeFact[];
    readonly externals: ExternalFact[];
    readonly entrypointFacts: EntrypointFact[];
    readonly handleEscapes: HandleEscapeFact[];
    readonly notes: Set<string>;
}
/** Human symbol for a handler function (`generate`, `Class.method`, `listStudioInvoices`). */
export declare function symbolOf(fn: ts.Node): string;
export declare function analyzeFunction(state: GlobalState, fn: ts.Node): FunctionSummary | undefined;
export declare function handlerIdOf(state: GlobalState, fn: ts.Node): string;
export type { FieldWrite };
//# sourceMappingURL=analyze.d.ts.map