/**
 * Standalone SMT-LIB2 encoder over the pure Facts IR (decoupled from `ParsedFlow`).
 *
 * - Per-entity row namespaces: `e_<entity>_old_<field>`, `e_<entity>_new_<field>`, `e_<entity>_<side>_present`.
 * - Ints, bools, finite enums (interned to ints with domain constraints), `null` / `absent` flags.
 * - `TypeBoundedOpaque` payloads are havoc over `possibleKeys` (only those keys may change).
 * - Every havoc introduced for an opaque expression is recorded in `opaqueVars`, and every defined
 *   variable records its syntactic dependencies so callers can compute the dependency cone of a
 *   violated postcondition (the `opaqueVars` soundness contract).
 */
import type { EntitySchemaFact, Expr, FieldPath, GuardFact, WriteFact } from "../ir/facts.js";
export type Side = "old" | "new";
export type Sort = "Int" | "Bool";
export interface EncodeEnv {
    /** Entity whose row is being modeled. Field refs resolving to this entity map to row variables. */
    readonly entity: string;
    readonly side: Side;
}
export interface Encoded {
    readonly smt: string;
    readonly sort: Sort;
    readonly vars: ReadonlySet<string>;
}
export interface EncoderOptions {
    readonly entities: Readonly<Record<string, EntitySchemaFact>>;
    /** Resolves `readId` → entity name for field refs without an explicit `entity`. */
    readonly readEntity?: (readId: string) => string | undefined;
}
export declare const smtInt: (n: number) => string;
export declare const smtAnd: (parts: readonly string[]) => string;
export declare const smtOr: (parts: readonly string[]) => string;
export declare const smtNot: (p: string) => string;
export declare class SmtEncoder {
    private readonly entities;
    private readonly readEntity;
    private readonly declared;
    private readonly symbols;
    private readonly boolHints;
    private readonly flagHints;
    private readonly deps;
    private readonly enumDomains;
    /** Row field paths referenced per entity (so writes can frame every tracked field). */
    private readonly tracked;
    private opaqueCounter;
    /** Havoc variable → the opaque expression text it stands for. */
    readonly opaqueVars: Map<string, string>;
    constructor(opts: EncoderOptions);
    sym(s: string): number;
    /** Reverse lookup for counterexample rendering. */
    unsym(n: number): string | undefined;
    private declare;
    sortOf(name: string): Sort | undefined;
    private fieldKey;
    private fieldSort;
    rowVar(entity: string, path: FieldPath, side: Side): string;
    rowFlag(entity: string, path: FieldPath, side: Side, flag: "null" | "absent"): string;
    presentVar(entity: string, side: Side): string;
    private track;
    trackedFields(entity: string): FieldPath[];
    private externalVar;
    private flagsTracked;
    havoc(sort: Sort, text: string): string;
    private resolveEntity;
    /** Pre-pass: infer boolean-typed fields/params and fields compared to `null`/`absent`. */
    prepare(exprs: readonly (Expr | undefined)[], entity: string, writes?: readonly WriteFact[]): void;
    private coerce;
    encodeBool(e: Expr, env: EncodeEnv): Encoded;
    private literal;
    private nullCheck;
    encode(e: Expr, env: EncodeEnv, want?: Sort): Encoded;
    private encodeBinary;
    private define;
    /** Transitive syntactic dependency cone of the given variables. */
    cone(vars: Iterable<string>): Set<string>;
    /** Opaque vars in the cone of `vars`, with their expression text. */
    opaqueInCone(vars: Iterable<string>): {
        name: string;
        text: string;
    }[];
    encodeGuards(guards: readonly GuardFact[], entity: string): Encoded;
    private valueEnc;
    /**
     * Encodes the transition of `w` on the row of `entity` (normally `w.entity`) as assertions defining
     * every tracked `new` variable from `old` variables. Must be called after posts/guards were encoded.
     */
    encodeWrite(w: WriteFact, extraPaths?: readonly FieldPath[]): {
        assertions: string[];
        written: Set<FieldPath>;
    };
    declarations(): string[];
    /** Enum domain constraints for every declared enum-backed variable. */
    domainAssertions(): string[];
    declaredNames(): string[];
    /** Renders a raw SMT model value, mapping interned symbols back to strings. */
    renderValue(raw: string): string;
}
//# sourceMappingURL=encode.d.ts.map