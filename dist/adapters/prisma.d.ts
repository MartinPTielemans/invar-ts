/**
 * Prisma adapter: `prisma/schema.prisma` reader + Prisma Client call recognition.
 *
 * ZERO runtime dependency on `@prisma/client` — the schema is parsed as text and client calls are
 * recognized syntactically (`prisma.<model>.<method>(...)`, `$transaction`, `$queryRaw`).
 */
import ts from "typescript";
import type { Expr } from "../ir/facts.js";
import { type DataAdapter, type DetectContext, type OpContext } from "./types.js";
export interface PrismaField {
    readonly name: string;
    readonly type: string;
    readonly optional: boolean;
    readonly list: boolean;
    readonly attributes: string;
}
export interface PrismaModel {
    readonly name: string;
    readonly fields: PrismaField[];
    readonly blockAttributes: string[];
}
export interface PrismaSchema {
    readonly provider?: string;
    readonly relationMode?: string;
    readonly models: PrismaModel[];
    readonly enums: Record<string, string[]>;
}
export declare function parsePrismaSchema(text: string): PrismaSchema;
export declare function loadPrismaSchema(ctx: DetectContext): PrismaSchema | undefined;
/** Prisma `where` object → conjuncts over `entity` fields. */
export declare function prismaWhere(node: ts.Expression | undefined, entity: string, ctx: OpContext, depth?: number): Expr[];
export declare const prismaAdapter: DataAdapter;
//# sourceMappingURL=prisma.d.ts.map