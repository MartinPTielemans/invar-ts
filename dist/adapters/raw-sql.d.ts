/**
 * Raw SQL template subset adapter:
 * `UPDATE t SET ... WHERE ...`, `INSERT INTO t ... [ON CONFLICT ...]`, `DELETE FROM t WHERE ...`,
 * `SELECT ... FROM t ... FOR UPDATE | FOR NO KEY UPDATE | FOR SHARE`.
 *
 * Recognizes `db.execute(sql\`...\`)`, `db.run/all/get(sql\`...\`)`, `pool.query("...", [..])`,
 * D1 `env.DB.prepare("...").bind(..).run()`, Prisma `$queryRaw\`...\`` / `$executeRaw\`...\``,
 * and awaited postgres.js-style `sql\`...\`` statements.
 */
import ts from "typescript";
import type { Expr, LockMode } from "../ir/facts.js";
import { type DataAdapter, type OpContext, type RecognizedOp, type SchemaRegistry } from "./types.js";
export interface ParsedSql {
    readonly kind: "update" | "insert" | "delete" | "select";
    readonly table: string;
    readonly set?: Array<{
        column: string;
        value: Expr;
        atomic: boolean;
    }>;
    readonly where: Expr[];
    readonly insertColumns?: string[];
    readonly insertValues?: Expr[];
    readonly onConflict?: {
        target: string[];
        mode: "nothing" | "update";
        set?: Array<{
            column: string;
            value: Expr;
            atomic: boolean;
        }>;
    };
    readonly lockMode?: LockMode;
    readonly returning: boolean;
    readonly columns?: string[];
}
/** SQL text with `${expr}` placeholders encoded as `\u0001<n>\u0001`, plus the placeholder exprs. */
export interface SqlText {
    readonly text: string;
    readonly params: readonly Expr[];
}
/** Parses the supported SQL subset. `entityOf` maps a physical table name to an entity name. */
export declare function parseSql(sqlText: SqlText, entityOf: (table: string) => string): ParsedSql | undefined;
/** Converts a parsed statement to recognized ops. */
export declare function sqlToOps(parsed: ParsedSql, opts: {
    yieldsAck: boolean;
}): RecognizedOp[];
/** SQL text + placeholder exprs from a template literal (`${x}` → placeholder). */
export declare function sqlFromTemplate(tpl: ts.TemplateLiteral, ctx: Pick<OpContext, "toExpr" | "resolveColumn" | "resolveEntity" | "registry">): SqlText;
/** Maps physical column names (`studio_id`) to entity field names (`studioId`). */
export declare function remapColumns(parsed: ParsedSql, registry: SchemaRegistry): ParsedSql;
export declare function recognizeSqlArg(arg: ts.Expression | undefined, extraParams: readonly ts.Expression[], ctx: OpContext, yieldsAck: boolean): RecognizedOp[] | undefined;
export declare const rawSqlAdapter: DataAdapter;
//# sourceMappingURL=raw-sql.d.ts.map