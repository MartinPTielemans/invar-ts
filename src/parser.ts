import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";

export type FieldKind = "state" | "enum" | "int" | "bool";
export interface ParamDef {
  name: string;
  kind: "int" | "bool" | "enum";
  min?: number;
  max?: number;
  enumValues?: string[];
}
export interface FieldSpec {
  name: string;
  kind: FieldKind;
  enumValues?: string[];
  initialExpr?: ts.Expression;
  initialLiteral?: string | number | boolean;
}
export interface ActorGroupSpec {
  name: string;
  count: number;
  indexParamName?: string;
  initialParamName?: string;
  initialLocals: LocalBinding[];
  fields: FieldSpec[];
}
export interface RecordGroupSpec {
  name: string;
  count: number;
  indexParamName?: string;
  initialParamName?: string;
  initialLocals: LocalBinding[];
  fields: FieldSpec[];
}
export interface CtxBindings {
  s?: string;
  args?: string;
  p?: string;
  d?: string;
  actor?: string;
  actorIndex?: string;
  others?: string;
  actors?: string;
  records?: string;
  record?: string;
  index?: string;
}
export interface ParsedHelper {
  name: string;
  params: string[];
  fnBody: ParsedFnBody;
}
export interface LocalBinding {
  name: string;
  init: ts.Expression;
}
export interface ParsedFnBody {
  locals: LocalBinding[];
  returnExpr: ts.Expression;
}
export interface ParsedDerived {
  name: string;
  bindings: CtxBindings;
  fnBody: ParsedFnBody;
  source: string;
}
export interface ParsedInvariant {
  name: string;
  bindings: CtxBindings;
  fnBody: ParsedFnBody;
  source: string;
}
export interface ArgFieldSpec {
  name: string;
  kind: "int" | "bool" | "enum" | "index";
  enumValues?: string[];
  record?: string;
  min?: number;
  max?: number;
}
export interface ParsedRecordUpdate {
  mode: "at" | "where" | "all";
  at?: { bindings: CtxBindings; fnBody: ParsedFnBody };
  where?: { bindings: CtxBindings; fnBody: ParsedFnBody };
  update: { bindings: CtxBindings; locals: LocalBinding[]; updates: Record<string, ts.Expression> };
}
export interface ParsedTransition {
  name: string;
  sourceAnchor?: string;
  from: string[];
  to?: string;
  actorGroup?: string;
  args: ArgFieldSpec[];
  guard?: { bindings: CtxBindings; fnBody: ParsedFnBody };
  apply: { bindings: CtxBindings; locals: LocalBinding[]; updates: Record<string, ts.Expression> };
  applyActor?: { bindings: CtxBindings; locals: LocalBinding[]; updates: Record<string, ts.Expression> };
  applyRecords?: Record<string, ParsedRecordUpdate>;
}
export interface ActionInstance {
  t: ParsedTransition;
  actorIndex?: number;
  label: string;
}
export interface FlowProtectionSpec {
  table: string;
  columns?: string[];
  allowedFiles?: string[];
}
export interface ParsedFlow {
  name: string;
  sourceAnchor?: string;
  protects?: FlowProtectionSpec[];
  exportName?: string;
  filePath: string;
  sourceFile?: ts.SourceFile;
  states: string[];
  enums: Record<string, string[]>;
  consts: Record<string, string | number | boolean>;
  helpers: Record<string, ParsedHelper>;
  params: ParamDef[];
  paramConstraint?: { paramName: string; fnBody: ParsedFnBody; source: string };
  actors: ActorGroupSpec[];
  records: RecordGroupSpec[];
  derived: ParsedDerived[];
  initialParamName?: string;
  fields: FieldSpec[];
  invariants: ParsedInvariant[];
  transitions: ParsedTransition[];
}

const CTX_KEYS = new Set(["s", "args", "p", "d", "actor", "actorIndex", "others", "actors", "records", "record", "index"]);

export function unwrap(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) cur = cur.expression;
  return cur;
}

function propName(n: ts.PropertyName): string {
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) return n.text;
  throw new Error(`Unsupported property name: ${n.getText()}`);
}

function asObj(expr: ts.Expression | undefined, label: string): ts.ObjectLiteralExpression {
  if (!expr) throw new Error(`Missing ${label}`);
  const e = unwrap(expr);
  if (!ts.isObjectLiteralExpression(e)) throw new Error(`${label} must be an object literal`);
  return e;
}

function asArr(expr: ts.Expression | undefined, label: string): ts.ArrayLiteralExpression {
  if (!expr) throw new Error(`Missing ${label}`);
  const e = unwrap(expr);
  if (!ts.isArrayLiteralExpression(e)) throw new Error(`${label} must be an array literal`);
  return e;
}

interface ResolvedFnRef {
  fn: ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression;
  sf: ts.SourceFile;
}

function asFn(
  expr: ts.Expression | undefined,
  label: string,
  sf: ts.SourceFile,
  fnRefs?: Map<string, ResolvedFnRef>,
): ResolvedFnRef {
  if (!expr) throw new Error(`Missing ${label}`);
  const e = unwrap(expr);
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { fn: e, sf };
  if (ts.isIdentifier(e) && fnRefs?.has(e.text)) return fnRefs.get(e.text)!;
  throw new Error(`${formatNodeLoc(e, sf, sf.fileName)}${label} must be an arrow function or reference a pure function`);
}

function objProps(obj: ts.ObjectLiteralExpression, label = "object"): Map<string, ts.Expression> {
  const m = new Map<string, ts.Expression>();
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p)) m.set(propName(p.name), p.initializer);
    else if (ts.isShorthandPropertyAssignment(p)) m.set(p.name.text, p.name);
    else if (ts.isSpreadAssignment(p)) {
      throw new Error(`Unsupported spread in ${label}: ${p.getText()}. Write properties explicitly so invar-ts cannot silently drop rules or fields.`);
    } else {
      throw new Error(`Unsupported property in ${label}: ${p.getText()}`);
    }
  }
  return m;
}

function objUpdates(
  obj: ts.ObjectLiteralExpression,
  selfBinding: string | undefined,
  label: string,
): Record<string, ts.Expression> {
  const out: Record<string, ts.Expression> = {};
  for (const p of obj.properties) {
    if (ts.isSpreadAssignment(p)) {
      const target = unwrap(p.expression);
      if (!ts.isIdentifier(target) || !selfBinding || target.text !== selfBinding) {
        throw new Error(
          `Unsupported spread "...${p.expression.getText()}" in ${label}. Only "...${selfBinding ?? "s"}" is supported.`,
        );
      }
      continue;
    }
    if (ts.isPropertyAssignment(p)) out[propName(p.name)] = unwrap(p.initializer);
    else if (ts.isShorthandPropertyAssignment(p)) out[p.name.text] = p.name;
    else throw new Error(`Unsupported property in ${label}: ${p.getText()}`);
  }
  return out;
}

function parseUpdateBody(
  expr: ts.Expression,
  selfBinding: string | undefined,
  expectedKey: string,
  label: string,
): Record<string, ts.Expression> {
  const e = unwrap(expr);
  if (ts.isIdentifier(e)) {
    if (selfBinding && e.text === selfBinding) return {};
    throw new Error(
      `Unsupported return identifier "${e.text}" in ${label}. Return an object literal, "${selfBinding ?? expectedKey}", or a conditional ternary.`,
    );
  }
  if (ts.isObjectLiteralExpression(e)) {
    return objUpdates(e, selfBinding, label);
  }
  if (ts.isConditionalExpression(e)) {
    const tUpdates = parseUpdateBody(e.whenTrue, selfBinding, expectedKey, `${label} (then)`);
    const fUpdates = parseUpdateBody(e.whenFalse, selfBinding, expectedKey, `${label} (else)`);
    const allFields = new Set([...Object.keys(tUpdates), ...Object.keys(fUpdates)]);
    const out: Record<string, ts.Expression> = {};
    for (const field of allFields) {
      const fallback = () => {
        if (!selfBinding) {
          throw new Error(
            `Partial conditional update for "${field}" in ${label} requires destructuring "${expectedKey}" in the callback parameters.`,
          );
        }
        return ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier(selfBinding), field);
      };
      const tVal = tUpdates[field] ?? fallback();
      const fVal = fUpdates[field] ?? fallback();
      out[field] = ts.factory.createConditionalExpression(
        unwrap(e.condition),
        ts.factory.createToken(ts.SyntaxKind.QuestionToken),
        tVal,
        ts.factory.createToken(ts.SyntaxKind.ColonToken),
        fVal,
      );
    }
    return out;
  }
  throw new Error(
    `Unsupported return expression in ${label}: ${e.getText()}. Return an object literal, "${selfBinding ?? expectedKey}", or a conditional ternary.`,
  );
}

function paramBindsName(param: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(param)) return param.text === name;
  if (ts.isObjectBindingPattern(param) || ts.isArrayBindingPattern(param)) {
    return param.elements.some((el) => !ts.isOmittedExpression(el) && paramBindsName(el.name, name));
  }
  return false;
}

function renameFreeIdentifier<T extends ts.Node>(node: T, oldName: string, newName: string): T {
  const transformer: ts.TransformerFactory<ts.Node> = (context) => {
    const visitBlockStmts = (stmts: readonly ts.Statement[]): ts.Statement[] => {
      const out: ts.Statement[] = [];
      let shadowed = false;
      for (const s of stmts) {
        if (shadowed) {
          out.push(s);
          continue;
        }
        if (ts.isVariableStatement(s)) {
          const decls: ts.VariableDeclaration[] = [];
          for (const d of s.declarationList.declarations) {
            const nextInit = d.initializer && !shadowed
              ? (ts.visitNode(d.initializer, visit) as ts.Expression)
              : d.initializer;
            decls.push(
              nextInit === d.initializer
                ? d
                : ts.factory.updateVariableDeclaration(d, d.name, d.exclamationToken, d.type, nextInit),
            );
            if (paramBindsName(d.name, oldName)) shadowed = true;
          }
          out.push(
            ts.factory.updateVariableStatement(
              s,
              s.modifiers,
              ts.factory.updateVariableDeclarationList(s.declarationList, decls),
            ),
          );
        } else {
          out.push(ts.visitNode(s, visit) as ts.Statement);
        }
      }
      return out;
    };
    const visit: ts.Visitor = (n): ts.Node => {
      if (ts.isIdentifier(n)) {
        return n.text === oldName ? ts.factory.createIdentifier(newName) : n;
      }
      if (ts.isPropertyAccessExpression(n)) {
        const nextExpr = ts.visitNode(n.expression, visit) as ts.Expression;
        return nextExpr === n.expression ? n : ts.factory.updatePropertyAccessExpression(n, nextExpr, n.name);
      }
      if (ts.isShorthandPropertyAssignment(n)) {
        if (n.name.text === oldName) {
          return ts.factory.createPropertyAssignment(n.name, ts.factory.createIdentifier(newName));
        }
        return n;
      }
      if (ts.isPropertyAssignment(n)) {
        const nextName = ts.isComputedPropertyName(n.name)
          ? (ts.visitNode(n.name, visit) as ts.PropertyName)
          : n.name;
        const nextInit = ts.visitNode(n.initializer, visit) as ts.Expression;
        return nextName === n.name && nextInit === n.initializer
          ? n
          : ts.factory.updatePropertyAssignment(n, nextName, nextInit);
      }
      if (ts.isArrowFunction(n)) {
        if (n.parameters.some((p) => paramBindsName(p.name, oldName))) return n;
        const nextBody = ts.visitNode(n.body, visit) as ts.ConciseBody;
        return nextBody === n.body
          ? n
          : ts.factory.updateArrowFunction(n, n.modifiers, n.typeParameters, n.parameters, n.type, n.equalsGreaterThanToken, nextBody);
      }
      if (ts.isBlock(n)) {
        const nextStmts = visitBlockStmts(n.statements);
        return ts.factory.updateBlock(n, nextStmts);
      }
      return ts.visitEachChild(n, visit, context);
    };
    return (root) => ts.visitNode(root, visit)!;
  };
  return ts.transform(node, [transformer]).transformed[0] as T;
}

const SYNTHETIC_SF = ts.createSourceFile("synthetic.ts", "", ts.ScriptTarget.Latest);
const SYNTHETIC_PRINTER = ts.createPrinter();

export function nodeText(n: ts.Node, sf?: ts.SourceFile): string {
  if (n.pos >= 0 && n.end >= 0) return sf ? n.getText(sf) : n.getText();
  if (ts.isIdentifier(n)) return n.text;
  return SYNTHETIC_PRINTER.printNode(ts.EmitHint.Unspecified, n, sf ?? SYNTHETIC_SF);
}

function stmtHasReturn(stmt: ts.Statement): boolean {
  if (ts.isReturnStatement(stmt)) return true;
  if (ts.isBlock(stmt)) return stmt.statements.some(stmtHasReturn);
  if (ts.isIfStatement(stmt)) {
    return stmtHasReturn(stmt.thenStatement) || (stmt.elseStatement ? stmtHasReturn(stmt.elseStatement) : false);
  }
  return false;
}

function applySsaExpr(expr: ts.Expression, ssa: Map<string, string>): ts.Expression {
  let out = expr;
  for (const [orig, cur] of ssa.entries()) {
    if (orig !== cur) out = renameFreeIdentifier(out, orig, cur);
  }
  return out;
}

function parseSimpleAssign(stmt: ts.Statement): { name: string; rhs: ts.Expression; op: ts.SyntaxKind } | null {
  if (!ts.isExpressionStatement(stmt)) return null;
  const e = unwrap(stmt.expression);
  if (!ts.isBinaryExpression(e)) return null;
  const op = e.operatorToken.kind;
  if (
    op !== ts.SyntaxKind.EqualsToken &&
    op !== ts.SyntaxKind.PlusEqualsToken &&
    op !== ts.SyntaxKind.MinusEqualsToken
  ) {
    return null;
  }
  const lhs = unwrap(e.left);
  if (!ts.isIdentifier(lhs)) return null;
  return { name: lhs.text, rhs: unwrap(e.right), op };
}

function runAssignOnlyBranch(
  branch: ts.Statement,
  ssa: Map<string, string>,
  locals: LocalBinding[],
  sf: ts.SourceFile | undefined,
  label: string,
): Map<string, string> {
  const txt = (n: ts.Node) => nodeText(n, sf);
  const stmts = ts.isBlock(branch) ? branch.statements : [branch];
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i];
    const assign = parseSimpleAssign(stmt);
    if (assign && ssa.has(assign.name)) {
      const rhsExpr =
        assign.op === ts.SyntaxKind.EqualsToken
          ? applySsaExpr(assign.rhs, ssa)
          : ts.factory.createBinaryExpression(
              ts.factory.createIdentifier(ssa.get(assign.name)!),
              assign.op === ts.SyntaxKind.PlusEqualsToken ? ts.SyntaxKind.PlusToken : ts.SyntaxKind.MinusToken,
              applySsaExpr(assign.rhs, ssa),
            );
      const fresh = `__ssa${locals.length}_${assign.name}`;
      locals.push({ name: fresh, init: rhsExpr });
      ssa.set(assign.name, fresh);
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) throw new Error(`Unsupported local: ${txt(d)}`);
        const dName = d.name.text;
        const fresh = `__b${locals.length}_${dName}`;
        locals.push({ name: fresh, init: applySsaExpr(unwrap(d.initializer), ssa) });
        ssa.set(dName, fresh);
      }
      continue;
    }
    if (ts.isIfStatement(stmt) && !stmtHasReturn(stmt)) {
      const condExpr = applySsaExpr(unwrap(stmt.expression), ssa);
      const baseKeys = Array.from(ssa.keys());
      const thenSsa = runAssignOnlyBranch(stmt.thenStatement, new Map(ssa), locals, sf, label);
      const elseSsa = stmt.elseStatement
        ? runAssignOnlyBranch(stmt.elseStatement, new Map(ssa), locals, sf, label)
        : new Map(ssa);
      for (const k of baseKeys) {
        const tv = thenSsa.get(k)!;
        const ev = elseSsa.get(k)!;
        if (tv !== ev) {
          const merged = `__ssa${locals.length}_${k}`;
          locals.push({
            name: merged,
            init: ts.factory.createConditionalExpression(
              condExpr,
              ts.factory.createToken(ts.SyntaxKind.QuestionToken),
              ts.factory.createIdentifier(tv),
              ts.factory.createToken(ts.SyntaxKind.ColonToken),
              ts.factory.createIdentifier(ev),
            ),
          });
          ssa.set(k, merged);
        }
      }
      continue;
    }
    throw new Error(
      `Unsupported statement in proof block: ${txt(stmt)} (assign only declared let bindings inside non-returning if/else blocks, or use const + ternary / early-return if).`,
    );
  }
  return ssa;
}

function parseStatementsToExpr(
  stmts: readonly ts.Statement[],
  startIdx: number,
  locals: LocalBinding[],
  allowLocals: boolean,
  sf: ts.SourceFile | undefined,
  label: string,
  continuation?: () => ts.Expression,
  ssa: Map<string, string> = new Map(),
): ts.Expression {
  const txt = (n: ts.Node) => nodeText(n, sf);
  const parseBranch = (branch: ts.Statement, branchSsa: Map<string, string>, cont?: () => ts.Expression): ts.Expression => {
    if (ts.isBlock(branch)) {
      return parseStatementsToExpr(branch.statements, 0, locals, false, sf, label, cont, branchSsa);
    }
    if (ts.isReturnStatement(branch) && branch.expression) {
      return applySsaExpr(unwrap(branch.expression), branchSsa);
    }
    if (ts.isIfStatement(branch)) {
      return parseStatementsToExpr([branch], 0, locals, false, sf, label, cont, branchSsa);
    }
    throw new Error(`Unsupported statement in proof block: ${txt(branch)}`);
  };

  for (let i = startIdx; i < stmts.length; i++) {
    const stmt = stmts[i];
    const assign = parseSimpleAssign(stmt);
    if (assign && ssa.has(assign.name)) {
      const rhsExpr =
        assign.op === ts.SyntaxKind.EqualsToken
          ? applySsaExpr(assign.rhs, ssa)
          : ts.factory.createBinaryExpression(
              ts.factory.createIdentifier(ssa.get(assign.name)!),
              assign.op === ts.SyntaxKind.PlusEqualsToken ? ts.SyntaxKind.PlusToken : ts.SyntaxKind.MinusToken,
              applySsaExpr(assign.rhs, ssa),
            );
      const fresh = `__ssa${locals.length}_${assign.name}`;
      locals.push({ name: fresh, init: rhsExpr });
      ssa.set(assign.name, fresh);
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      const isLet = (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0;
      if (isLet) {
        for (const d of stmt.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer) throw new Error(`Unsupported local: ${txt(d)}`);
          const dName = d.name.text;
          const fresh = `__ssa${locals.length}_${dName}`;
          locals.push({ name: fresh, init: applySsaExpr(unwrap(d.initializer), ssa) });
          ssa.set(dName, fresh);
        }
        continue;
      }
      if (!allowLocals) {
        // Branch-scoped const: alpha-rename to a fresh top-level local and substitute inside the rest of this branch.
        let rest: readonly ts.Statement[] = stmts.slice(i + 1);
        const decls = [...stmt.declarationList.declarations];
        for (let di = 0; di < decls.length; di++) {
          const d = decls[di];
          if (!ts.isIdentifier(d.name) || !d.initializer) throw new Error(`Unsupported local: ${txt(d)}`);
          const dName = d.name.text;
          const fresh = `__b${locals.length}_${dName}`;
          const initExpr = applySsaExpr(unwrap(d.initializer), ssa);
          locals.push({ name: fresh, init: initExpr });
          // Rename remaining declarations' initializers in this same VariableStatement
          for (let dj = di + 1; dj < decls.length; dj++) {
            const nextD = decls[dj];
            if (nextD.initializer) {
              decls[dj] = ts.factory.updateVariableDeclaration(
                nextD,
                nextD.name,
                nextD.exclamationToken,
                nextD.type,
                renameFreeIdentifier(nextD.initializer, dName, fresh),
              );
            }
          }
          // Rename in remaining statements of this branch (stops automatically on inner shadowing)
          const blockWrapped = ts.factory.createBlock(rest);
          rest = renameFreeIdentifier(blockWrapped, dName, fresh).statements;
        }
        return parseStatementsToExpr(rest, 0, locals, false, sf, label, continuation, ssa);
      }
      for (const d of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) throw new Error(`Unsupported local: ${txt(d)}`);
        const dName = d.name.text;
        if (locals.some((l) => l.name === dName)) {
          throw new Error(`Duplicate local binding "${dName}" in proof block: ${label}`);
        }
        locals.push({ name: dName, init: applySsaExpr(unwrap(d.initializer), ssa) });
      }
    } else if (ts.isReturnStatement(stmt) && stmt.expression) {
      return applySsaExpr(unwrap(stmt.expression), ssa);
    } else if (ts.isIfStatement(stmt)) {
      if (!stmtHasReturn(stmt) && ssa.size > 0) {
        const condExpr = applySsaExpr(unwrap(stmt.expression), ssa);
        const baseKeys = Array.from(ssa.keys());
        const thenSsa = runAssignOnlyBranch(stmt.thenStatement, new Map(ssa), locals, sf, label);
        const elseSsa = stmt.elseStatement
          ? runAssignOnlyBranch(stmt.elseStatement, new Map(ssa), locals, sf, label)
          : new Map(ssa);
        for (const k of baseKeys) {
          const tv = thenSsa.get(k)!;
          const ev = elseSsa.get(k)!;
          if (tv !== ev) {
            const merged = `__ssa${locals.length}_${k}`;
            locals.push({
              name: merged,
              init: ts.factory.createConditionalExpression(
                condExpr,
                ts.factory.createToken(ts.SyntaxKind.QuestionToken),
                ts.factory.createIdentifier(tv),
                ts.factory.createToken(ts.SyntaxKind.ColonToken),
                ts.factory.createIdentifier(ev),
              ),
            });
            ssa.set(k, merged);
          }
        }
        continue;
      }
      const restExpr =
        i + 1 < stmts.length
          ? parseStatementsToExpr(stmts, i + 1, locals, allowLocals, sf, label, continuation, new Map(ssa))
          : undefined;
      const restCont = (): ts.Expression => {
        if (restExpr) return restExpr;
        if (continuation) return continuation();
        throw new Error(`Missing return in proof block: ${label}`);
      };
      const condExpr = applySsaExpr(unwrap(stmt.expression), ssa);
      const thenExpr = parseBranch(stmt.thenStatement, new Map(ssa), restCont);
      const elseExpr = stmt.elseStatement
        ? parseBranch(stmt.elseStatement, new Map(ssa), restCont)
        : restCont();
      return ts.factory.createConditionalExpression(
        condExpr,
        ts.factory.createToken(ts.SyntaxKind.QuestionToken),
        thenExpr,
        ts.factory.createToken(ts.SyntaxKind.ColonToken),
        elseExpr,
      );
    } else {
      throw new Error(
        `Unsupported statement in proof block: ${txt(stmt)} (use const + ternary, early-return if, or simple let assignments inside if/else).`,
      );
    }
  }
  if (continuation) return continuation();
  throw new Error(`Missing return in proof block: ${label}`);
}

export function parseFnBlockBody(body: ts.ConciseBody, sf: ts.SourceFile | undefined, label: string): ParsedFnBody {
  if (!ts.isBlock(body)) return { locals: [], returnExpr: unwrap(body) };
  const locals: LocalBinding[] = [];
  const returnExpr = parseStatementsToExpr(body.statements, 0, locals, true, sf, label);
  return { locals, returnExpr };
}

function parseFnBody(fn: ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression, sf: ts.SourceFile): ParsedFnBody {
  if (!fn.body) throw new Error(`Missing function body: ${fn.getText(sf)}`);
  return parseFnBlockBody(fn.body, sf, fn.getText(sf));
}

export function formatNodeLoc(node: ts.Node | undefined, sf?: ts.SourceFile, filePath?: string): string {
  if (!filePath && !sf) return "";
  const fp = filePath ?? sf?.fileName ?? "";
  if (node && sf && node.pos >= 0 && node.end >= 0) {
    try {
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      return `${fp}:${pos.line + 1}:${pos.character + 1}: `;
    } catch {
      // Synthetic node without valid span in sf
    }
  }
  return fp ? `${fp}: ` : "";
}

function parseLit(
  expr: ts.Expression,
  consts?: Record<string, string | number | boolean>,
  sf?: ts.SourceFile,
  filePath?: string,
): string | number | boolean {
  const e = unwrap(expr);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isIdentifier(e) && consts && e.text in consts) return consts[e.text];
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) {
    const op = unwrap(e.operand);
    if (ts.isNumericLiteral(op)) return -Number(op.text);
    if (ts.isIdentifier(op) && consts && typeof consts[op.text] === "number") return -(consts[op.text] as number);
  }
  if (e.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (e.kind === ts.SyntaxKind.FalseKeyword) return false;
  throw new Error(`${formatNodeLoc(e, sf, filePath)}Expected literal (or top-level const), got: ${nodeText(e, sf)}`);
}

function tryLit(expr: ts.Expression, consts?: Record<string, string | number | boolean>): string | number | boolean | undefined {
  try { return parseLit(expr, consts); } catch { return undefined; }
}

function parseBindings(fn: ts.ArrowFunction | ts.FunctionDeclaration | ts.FunctionExpression, sf: ts.SourceFile): CtxBindings {
  const b: CtxBindings = {};
  const first = fn.parameters[0];
  if (!first) return b;
  if (!ts.isObjectBindingPattern(first.name)) {
    b.s = first.name.getText(sf);
    return b;
  }
  for (const el of first.name.elements) {
    const key = el.propertyName ? el.propertyName.getText(sf) : el.name.getText(sf);
    if (CTX_KEYS.has(key)) (b as Record<string, string>)[key] = el.name.getText(sf);
  }
  return b;
}

function extractEnumFromTypeNode(typeNode: ts.TypeNode, namedEnums: Record<string, string[]>): string[] | undefined {
  if (ts.isParenthesizedTypeNode(typeNode)) return extractEnumFromTypeNode(typeNode.type, namedEnums);
  if (ts.isUnionTypeNode(typeNode)) {
    const vals: string[] = [];
    for (const branch of typeNode.types) {
      if (ts.isLiteralTypeNode(branch) && ts.isStringLiteral(branch.literal)) {
        vals.push(branch.literal.text);
      } else {
        return undefined;
      }
    }
    return vals.length > 0 ? Array.from(new Set(vals)) : undefined;
  }
  if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
    return [typeNode.literal.text];
  }
  if (ts.isTypeReferenceNode(typeNode) && ts.isIdentifier(typeNode.typeName)) {
    const found = namedEnums[typeNode.typeName.text];
    if (found) return [...found];
  }
  return undefined;
}

function extractExplicitEnumType(expr: ts.Expression, namedEnums: Record<string, string[]>): string[] | undefined {
  let cur: ts.Expression = expr;
  while (
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isParenthesizedExpression(cur) ||
    ts.isTypeAssertionExpression(cur)
  ) {
    if (ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
      const found = extractEnumFromTypeNode(cur.type, namedEnums);
      if (found) return found;
    }
    cur = cur.expression;
  }
  return undefined;
}

function collectStringLiterals(node: ts.Node, out = new Set<string>()): Set<string> {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) out.add(node.text);
  ts.forEachChild(node, (child) => {
    collectStringLiterals(child, out);
  });
  return out;
}

interface InferKindCtx {
  paramName?: string;
  params?: ParamDef[];
  locals?: LocalBinding[];
  consts?: Record<string, string | number | boolean>;
}

function inferExprKind(
  expr: ts.Expression,
  namedEnums: Record<string, string[]>,
  isStatus = false,
  ctx?: InferKindCtx,
): { kind: FieldKind; enumValues?: string[] } {
  if (isStatus) return { kind: "state" };
  const explicitEnum = extractExplicitEnumType(expr, namedEnums);
  if (explicitEnum) return { kind: "enum", enumValues: explicitEnum };

  const lit = tryLit(expr);
  if (typeof lit === "boolean") return { kind: "bool" };
  if (typeof lit === "number") return { kind: "int" };
  if (typeof lit === "string") return { kind: "enum", enumValues: [lit] };

  const u = unwrap(expr);
  if (ts.isIdentifier(u) && ctx) {
    const locIdx = ctx.locals ? ctx.locals.findIndex((l) => l.name === u.text) : -1;
    if (locIdx >= 0) {
      return inferExprKind(ctx.locals![locIdx].init, namedEnums, false, { ...ctx, locals: ctx.locals!.slice(0, locIdx) });
    }
    if (ctx.consts && u.text in ctx.consts) {
      const cv = ctx.consts[u.text];
      if (typeof cv === "boolean") return { kind: "bool" };
      if (typeof cv === "string") return { kind: "enum", enumValues: [cv] };
      return { kind: "int" };
    }
  }
  if (
    ts.isPropertyAccessExpression(u) &&
    ctx?.paramName &&
    ctx.params &&
    ts.isIdentifier(unwrap(u.expression)) &&
    (unwrap(u.expression) as ts.Identifier).text === ctx.paramName
  ) {
    const pDef = ctx.params.find((p) => p.name === u.name.text);
    if (pDef?.kind === "enum") return { kind: "enum", enumValues: pDef.enumValues };
    if (pDef?.kind === "bool") return { kind: "bool" };
    if (pDef?.kind === "int") return { kind: "int" };
  }
  if (ts.isConditionalExpression(u)) {
    const tKind = inferExprKind(u.whenTrue, namedEnums, false, ctx);
    const fKind = inferExprKind(u.whenFalse, namedEnums, false, ctx);
    if (tKind.kind === "enum" || fKind.kind === "enum") {
      return {
        kind: "enum",
        enumValues: Array.from(new Set([...(tKind.enumValues ?? []), ...(fKind.enumValues ?? [])])),
      };
    }
    if (tKind.kind === "bool" || fKind.kind === "bool") return { kind: "bool" };
    return { kind: "int" };
  }
  if (ts.isBinaryExpression(u)) {
    const op = u.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken ||
      op === ts.SyntaxKind.LessThanToken ||
      op === ts.SyntaxKind.LessThanEqualsToken ||
      op === ts.SyntaxKind.GreaterThanToken ||
      op === ts.SyntaxKind.GreaterThanEqualsToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken ||
      op === ts.SyntaxKind.BarBarToken
    ) {
      return { kind: "bool" };
    }
  }
  if (ts.isPrefixUnaryExpression(u) && u.operator === ts.SyntaxKind.ExclamationToken) return { kind: "bool" };
  if (ts.isAsExpression(expr) && expr.type.getText() === "boolean") return { kind: "bool" };
  return { kind: "int" };
}

function parseStringEnumList(
  arr: ts.ArrayLiteralExpression,
  label: string,
  consts?: Record<string, string | number | boolean>,
  sf?: ts.SourceFile,
  filePath?: string,
): string[] {
  const vals: string[] = [];
  for (const el of arr.elements) {
    const lit = parseLit(el, consts, sf, filePath);
    if (typeof lit !== "string") {
      throw new Error(
        `${formatNodeLoc(el, sf, filePath)}Enum values in ${label} must be string literals, got ${typeof lit} (${JSON.stringify(lit)}). For integer values, use { type: "int", min, max } (or string labels).`,
      );
    }
    vals.push(lit);
  }
  const uniq = Array.from(new Set(vals));
  if (uniq.length === 0) throw new Error(`${formatNodeLoc(arr, sf, filePath)}Enum ${label} must have at least one value`);
  return uniq;
}

function parseArgSpec(
  aName: string,
  expr: ts.Expression,
  consts?: Record<string, string | number | boolean>,
  sf?: ts.SourceFile,
  filePath?: string,
): ArgFieldSpec {
  const u = unwrap(expr);
  if (ts.isArrayLiteralExpression(u)) {
    const vals = parseStringEnumList(u, `args.${aName}`, consts, sf, filePath);
    return { name: aName, kind: "enum", enumValues: vals };
  }
  if (ts.isObjectLiteralExpression(u)) {
    const sp = objProps(u, `args.${aName}`);
    const kind = sp.has("type") ? String(parseLit(sp.get("type")!, consts, sf, filePath)) : sp.has("enum") ? "enum" : "int";
    if (kind === "bool") return { name: aName, kind: "bool" };
    if (kind === "enum") {
      const vals = parseStringEnumList(asArr(sp.get("enum"), `args.${aName}.enum`), `args.${aName}.enum`, consts, sf, filePath);
      return { name: aName, kind: "enum", enumValues: vals };
    }
    if (kind === "index") {
      const record = String(parseLit(sp.get("record")!, consts, sf, filePath));
      return { name: aName, kind: "index", record };
    }
    if (kind === "int") {
      return {
        name: aName,
        kind: "int",
        min: sp.has("min") ? Number(parseLit(sp.get("min")!, consts, sf, filePath)) : undefined,
        max: sp.has("max") ? Number(parseLit(sp.get("max")!, consts, sf, filePath)) : undefined,
      };
    }
    throw new Error(`${formatNodeLoc(u, sf, filePath)}Unsupported arg spec type "${kind}" for "${aName}"`);
  }
  const kind = String(parseLit(u, consts, sf, filePath));
  if (kind !== "int" && kind !== "bool") throw new Error(`${formatNodeLoc(u, sf, filePath)}Unsupported arg type "${kind}" for "${aName}"`);
  return { name: aName, kind };
}

function unwrapTransitionObj(expr: ts.Expression): ts.ObjectLiteralExpression {
  const e = unwrap(expr);
  if (ts.isObjectLiteralExpression(e)) return e;
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "on" && e.arguments[0]) {
    return asObj(e.arguments[0], "t.on(...)");
  }
  throw new Error(
    `Transition must be an object literal or t.on({ from: [...], actor?: "<group>", ... }): ${expr.getText()}`,
  );
}

/** Collect any string literals / enum values from args, params, locals, or other fields flowing into an enum field. */
interface EnumSourceLookup {
  stateFields: Map<string, FieldSpec>;
  actorFields: Map<string, Map<string, FieldSpec>>;
  recordFields: Map<string, Map<string, FieldSpec>>;
  params: ParamDef[];
  consts: Record<string, string | number | boolean>;
}

function collectFlowingEnumValues(
  node: ts.Node,
  bindings: CtxBindings,
  args: ArgFieldSpec[],
  locals: LocalBinding[],
  actorGroup: string | undefined,
  currentRecordName: string | undefined,
  lookup: EnumSourceLookup,
  out: Set<string>,
) {
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      out.add(n.text);
      return;
    }
    if (ts.isIdentifier(n)) {
      if (n.text in lookup.consts && typeof lookup.consts[n.text] === "string") {
        out.add(lookup.consts[n.text] as string);
      }
      const loc = locals.find((l) => l.name === n.text);
      if (loc) visit(loc.init);
      return;
    }
    if (ts.isPropertyAccessExpression(n)) {
      const prop = n.name.text;
      const base = unwrap(n.expression);
      // Dynamic/constant element access: records.<table>[...].<prop> or actors.<group>[...].<prop>
      if (ts.isElementAccessExpression(base)) {
        const coll = unwrap(base.expression);
        if (ts.isPropertyAccessExpression(coll) && ts.isIdentifier(unwrap(coll.expression))) {
          const root = (unwrap(coll.expression) as ts.Identifier).text;
          const tbl = coll.name.text;
          if (root === bindings.records) {
            lookup.recordFields.get(tbl)?.get(prop)?.enumValues?.forEach((v) => out.add(v));
          } else if (root === bindings.actors) {
            lookup.actorFields.get(tbl)?.get(prop)?.enumValues?.forEach((v) => out.add(v));
          }
        }
        return;
      }
      if (ts.isIdentifier(base)) {
        const bName = base.text;
        if (bName === bindings.args) {
          args.find((a) => a.name === prop)?.enumValues?.forEach((v) => out.add(v));
        } else if (bName === bindings.p) {
          lookup.params.find((p) => p.name === prop)?.enumValues?.forEach((v) => out.add(v));
        } else if (bName === bindings.s) {
          lookup.stateFields.get(prop)?.enumValues?.forEach((v) => out.add(v));
        } else if (bName === bindings.actor && actorGroup) {
          lookup.actorFields.get(actorGroup)?.get(prop)?.enumValues?.forEach((v) => out.add(v));
        } else if (bName === bindings.record && currentRecordName) {
          lookup.recordFields.get(currentRecordName)?.get(prop)?.enumValues?.forEach((v) => out.add(v));
        }
        return;
      }
    }
    ts.forEachChild(n, (child) => {
      visit(child);
    });
  };
  visit(node);
}

function finalizeEnumFieldValues(
  field: FieldSpec,
  explicitValues: string[] | undefined,
  assignedExprs: Array<{
    expr: ts.Expression;
    bindings: CtxBindings;
    args: ArgFieldSpec[];
    locals: LocalBinding[];
    actorGroup?: string;
    currentRecordName?: string;
  }>,
  namedEnums: Record<string, string[]>,
  lookup: EnumSourceLookup,
): boolean {
  if (field.kind !== "enum") return false;
  const prevSize = field.enumValues?.length ?? 0;
  if (explicitValues && explicitValues.length > 0) {
    field.enumValues = Array.from(new Set(explicitValues));
    return field.enumValues.length !== prevSize;
  }

  const observed = new Set<string>(field.enumValues ?? []);
  if (typeof field.initialLiteral === "string") observed.add(field.initialLiteral);
  if (field.initialExpr) {
    for (const s of collectStringLiterals(field.initialExpr)) observed.add(s);
  }
  for (const item of assignedExprs) {
    collectFlowingEnumValues(item.expr, item.bindings, item.args, item.locals, item.actorGroup, item.currentRecordName, lookup, observed);
  }

  const matchingNamed = Object.values(namedEnums).filter((vals) =>
    Array.from(observed).every((v) => vals.includes(v)),
  );
  if (matchingNamed.length === 1) {
    field.enumValues = [...matchingNamed[0]];
    return field.enumValues.length !== prevSize;
  }
  field.enumValues = Array.from(observed);
  return field.enumValues.length !== prevSize;
}

function resolveRelativeModuleFile(fromFilePath: string, specifier: string): string | null {
  if (!specifier.startsWith(".") || !fromFilePath || fromFilePath.startsWith("<")) return null;
  const baseDir = path.dirname(fromFilePath);
  const stripped = specifier.replace(/\.(?:m?js|cjs)$/, "");
  const candidates = [
    path.resolve(baseDir, specifier),
    path.resolve(baseDir, `${stripped}.ts`),
    path.resolve(baseDir, `${stripped}.tsx`),
    path.resolve(baseDir, `${stripped}.mts`),
    path.resolve(baseDir, stripped, "index.ts"),
    path.resolve(baseDir, stripped, "index.tsx"),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
    } catch {
      // Browser shims / unreadable path: skip cleanly
    }
  }
  return null;
}

function collectModuleDecls(
  sf: ts.SourceFile,
  consts: Record<string, string | number | boolean>,
  helpers: Record<string, ParsedHelper>,
  typeAliases: Record<string, string[]>,
  fnRefs: Map<string, ResolvedFnRef>,
  onlyExported = false,
): void {
  const isExported = (stmt: ts.Statement): boolean => {
    if (!onlyExported) return true;
    const mods = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  };
  for (const stmt of sf.statements) {
    if (!isExported(stmt)) continue;
    if (ts.isTypeAliasDeclaration(stmt)) {
      const vals = extractEnumFromTypeNode(stmt.type, typeAliases);
      if (vals && vals.length > 0) typeAliases[stmt.name.text] = vals;
    } else if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const lit = tryLit(decl.initializer, consts);
          if (lit !== undefined) {
            consts[decl.name.text] = lit;
          } else {
            const init = unwrap(decl.initializer);
            if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
              fnRefs.set(decl.name.text, { fn: init, sf });
              if (init.parameters.every((p) => ts.isIdentifier(p.name))) {
                try {
                  helpers[decl.name.text] = {
                    name: decl.name.text,
                    params: init.parameters.map((p) => (p.name as ts.Identifier).text),
                    fnBody: parseFnBody(init, sf),
                  };
                } catch {
                  // Non-pure helper arrow function (still usable via fnRefs if it takes ctx destructuring)
                }
              }
            }
          }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      fnRefs.set(stmt.name.text, { fn: stmt, sf });
      if (stmt.parameters.every((p) => ts.isIdentifier(p.name))) {
        try {
          helpers[stmt.name.text] = {
            name: stmt.name.text,
            params: stmt.parameters.map((p) => (p.name as ts.Identifier).text),
            fnBody: parseFnBlockBody(stmt.body, sf, stmt.name.text),
          };
        } catch {
          // Non-pure function declaration
        }
      }
    }
  }
}

function collectRelativeImports(
  sf: ts.SourceFile,
  filePath: string,
  consts: Record<string, string | number | boolean>,
  helpers: Record<string, ParsedHelper>,
  typeAliases: Record<string, string[]>,
  fnRefs: Map<string, ResolvedFnRef>,
  visited = new Set<string>(),
  depth = 0,
): void {
  if (depth > 2) return;
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    const resolved = resolveRelativeModuleFile(filePath, spec);
    if (!resolved || visited.has(resolved)) continue;
    visited.add(resolved);
    let modSource: string;
    try {
      modSource = fs.readFileSync(resolved, "utf8");
    } catch {
      continue;
    }
    const modSf = ts.createSourceFile(resolved, modSource, ts.ScriptTarget.Latest, true);
    const modConsts: Record<string, string | number | boolean> = {};
    const modHelpers: Record<string, ParsedHelper> = {};
    const modTypes: Record<string, string[]> = {};
    const modFns = new Map<string, ResolvedFnRef>();
    collectRelativeImports(modSf, resolved, modConsts, modHelpers, modTypes, modFns, visited, depth + 1);
    collectModuleDecls(modSf, modConsts, modHelpers, modTypes, modFns, true);

    const named = stmt.importClause?.namedBindings;
    if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        const exportedName = (el.propertyName ?? el.name).text;
        const localName = el.name.text;
        if (exportedName in modConsts) consts[localName] = modConsts[exportedName];
        if (exportedName in modTypes) typeAliases[localName] = modTypes[exportedName];
        if (exportedName in modHelpers) helpers[localName] = { ...modHelpers[exportedName], name: localName };
        if (modFns.has(exportedName)) fnRefs.set(localName, modFns.get(exportedName)!);
      }
    }
  }
}

export function parseFlowsFromSource(sourceText: string, filePath: string): ParsedFlow[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const parseDiags = (sf as unknown as { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics;
  if (parseDiags && parseDiags.length > 0) {
    const d = parseDiags[0];
    const pos = d.start !== undefined ? sf.getLineAndCharacterOfPosition(d.start) : undefined;
    const loc = pos ? `${filePath}:${pos.line + 1}:${pos.character + 1}` : filePath;
    throw new SyntaxError(`${loc}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);
  }
  const consts: Record<string, string | number | boolean> = {};
  const helpers: Record<string, ParsedHelper> = {};
  const typeAliases: Record<string, string[]> = {};
  const fnRefs = new Map<string, ResolvedFnRef>();
  collectRelativeImports(sf, filePath, consts, helpers, typeAliases, fnRefs);
  collectModuleDecls(sf, consts, helpers, typeAliases, fnRefs, false);
  const flows: ParsedFlow[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isIdentifier(callee) && callee.text === "defineFlow") {
        if (node.arguments.length !== 1 || !ts.isObjectLiteralExpression(unwrap(node.arguments[0]))) {
          const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          throw new Error(
            `${filePath}:${pos.line + 1}:${pos.character + 1}: defineFlow(...) expects a single config object literal: defineFlow({ name, states, initial, invariants, transitions, ... }).`,
          );
        }
        const arg = unwrap(node.arguments[0]) as ts.ObjectLiteralExpression;
        const exportName =
          ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)
            ? node.parent.name.text
            : undefined;
        try {
          flows.push(parseFlowObj(arg, filePath, sf, consts, helpers, typeAliases, fnRefs, exportName));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.startsWith(`${filePath}:`)) throw err;
          throw new Error(`${formatNodeLoc(arg, sf, filePath)}${msg}`);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return flows;
}

export function parseFlowsFromFile(filePath: string): ParsedFlow[] {
  return parseFlowsFromSource(fs.readFileSync(filePath, "utf8"), filePath);
}

const VALID_FLOW_KEYS = new Set([
  "name", "source", "protects", "states", "enums", "params", "paramConstraints",
  "actors", "records", "initial", "derived", "invariants", "transitions",
]);
const VALID_TRANSITION_KEYS = new Set([
  "from", "to", "source", "actor", "args", "guard", "apply", "applyActor", "applyRecords",
]);
const VALID_RECORD_UPDATE_KEYS = new Set(["at", "where", "all", "update"]);

function assertKnownKeys(props: Map<string, ts.Expression>, allowed: Set<string>, label: string, sf?: ts.SourceFile, filePath?: string): void {
  for (const [k, expr] of props.entries()) {
    if (!allowed.has(k)) {
      throw new Error(`${formatNodeLoc(expr, sf, filePath)}Unknown property "${k}" in ${label} (allowed: ${Array.from(allowed).join(", ")}).`);
    }
  }
}

function exprSource(expr: ts.Expression, fallback: ts.Node, sf: ts.SourceFile): string {
  const node = expr.pos >= 0 && expr.end >= 0 ? expr : fallback;
  return node.getText(sf).replace(/\s+/g, " ");
}

function parseFlowObj(
  obj: ts.ObjectLiteralExpression,
  filePath: string,
  sf: ts.SourceFile,
  consts: Record<string, string | number | boolean>,
  helpers: Record<string, ParsedHelper>,
  typeAliases: Record<string, string[]>,
  fnRefs: Map<string, ResolvedFnRef>,
  exportName?: string,
): ParsedFlow {
  const props = objProps(obj, "defineFlow(...)");
  assertKnownKeys(props, VALID_FLOW_KEYS, "defineFlow(...)", sf, filePath);
  const name = props.get("name") ? String(parseLit(props.get("name")!, consts, sf, filePath)) : "UnnamedFlow";
  if (!props.has("states")) {
    throw new Error(`${formatNodeLoc(obj, sf, filePath)}Missing [${name}].states (add e.g. states: ["active"] and status: "active" in initial).`);
  }
  const states = asArr(props.get("states"), `[${name}].states`).elements.map((e) => String(parseLit(e, consts, sf, filePath)));
  if (states.length === 0) {
    throw new Error(`${formatNodeLoc(props.get("states"), sf, filePath)}[${name}].states must contain at least one state.`);
  }
  const stateSet = new Set(states);

  const enums: Record<string, string[]> = { ...typeAliases };
  if (props.has("enums")) {
    for (const [eName, eExpr] of objProps(asObj(props.get("enums"), "enums"), "enums")) {
      enums[eName] = parseStringEnumList(asArr(eExpr, `enums.${eName}`), `enums.${eName}`, consts, sf, filePath);
    }
  }

  const params: ParamDef[] = [];
  if (props.has("params")) {
    for (const [pName, specExpr] of objProps(asObj(props.get("params"), "params"))) {
      const sp = objProps(asObj(specExpr, `params.${pName}`));
      if (sp.has("enum")) {
        const vals = parseStringEnumList(asArr(sp.get("enum"), `params.${pName}.enum`), `params.${pName}.enum`, consts, sf, filePath);
        params.push({ name: pName, kind: "enum", enumValues: vals });
      } else {
        params.push({
          name: pName,
          kind: sp.has("type") ? (String(parseLit(sp.get("type")!, consts, sf, filePath)) as "int" | "bool") : "int",
          min: sp.has("min") ? Number(parseLit(sp.get("min")!, consts, sf, filePath)) : undefined,
          max: sp.has("max") ? Number(parseLit(sp.get("max")!, consts, sf, filePath)) : undefined,
        });
      }
    }
  }

  const explicitFieldEnums = new Map<FieldSpec, string[] | undefined>();

  const actors: ActorGroupSpec[] = [];
  if (props.has("actors")) {
    for (const [gName, gExpr] of objProps(asObj(props.get("actors"), "actors"))) {
      const gp = objProps(asObj(gExpr, `actors.${gName}`));
      const initRaw = unwrap(gp.get("initial")!);
      let indexParamName: string | undefined;
      let initialParamName: string | undefined;
      let initialLocals: LocalBinding[] = [];
      let initObj: ts.ObjectLiteralExpression;
      if (ts.isArrowFunction(initRaw)) {
        indexParamName = initRaw.parameters[0]?.name.getText(sf);
        initialParamName = initRaw.parameters[1]?.name.getText(sf);
        const parsed = parseFnBody(initRaw, sf);
        initialLocals = parsed.locals;
        initObj = asObj(parsed.returnExpr, `actors.${gName}.initial()`);
      } else {
        initObj = asObj(initRaw, `actors.${gName}.initial`);
      }
      const aFields: FieldSpec[] = [];
      const aKindCtx: InferKindCtx = { paramName: initialParamName, params, locals: initialLocals, consts };
      for (const [fName, fExpr] of objProps(initObj)) {
        const lit = tryLit(fExpr);
        const explicit = extractExplicitEnumType(fExpr, enums);
        const inferred = inferExprKind(fExpr, enums, false, aKindCtx);
        const spec: FieldSpec = {
          name: fName,
          kind: inferred.kind,
          ...(inferred.enumValues ? { enumValues: inferred.enumValues } : {}),
          initialLiteral: lit,
          initialExpr: lit === undefined ? unwrap(fExpr) : undefined,
        };
        explicitFieldEnums.set(spec, explicit);
        aFields.push(spec);
      }
      actors.push({
        name: gName,
        count: Number(parseLit(gp.get("count")!, consts, sf, filePath)),
        ...(indexParamName ? { indexParamName } : {}),
        ...(initialParamName ? { initialParamName } : {}),
        initialLocals,
        fields: aFields,
      });
    }
  }

  const records: RecordGroupSpec[] = [];
  if (props.has("records")) {
    for (const [rName, rExpr] of objProps(asObj(props.get("records"), "records"))) {
      const rp = objProps(asObj(rExpr, `records.${rName}`));
      const initRaw = unwrap(rp.get("initial")!);
      let indexParamName: string | undefined;
      let initialParamName: string | undefined;
      let initialLocals: LocalBinding[] = [];
      let initObj: ts.ObjectLiteralExpression;
      if (ts.isArrowFunction(initRaw)) {
        indexParamName = initRaw.parameters[0]?.name.getText(sf);
        initialParamName = initRaw.parameters[1]?.name.getText(sf);
        const parsed = parseFnBody(initRaw, sf);
        initialLocals = parsed.locals;
        initObj = asObj(parsed.returnExpr, `records.${rName}.initial()`);
      } else {
        initObj = asObj(initRaw, `records.${rName}.initial`);
      }
      const rFields: FieldSpec[] = [];
      const rKindCtx: InferKindCtx = { paramName: initialParamName, params, locals: initialLocals, consts };
      for (const [fName, fExpr] of objProps(initObj)) {
        const lit = tryLit(fExpr);
        const explicit = extractExplicitEnumType(fExpr, enums);
        const inferred = inferExprKind(fExpr, enums, false, rKindCtx);
        const spec: FieldSpec = {
          name: fName,
          kind: inferred.kind,
          ...(inferred.enumValues ? { enumValues: inferred.enumValues } : {}),
          initialLiteral: lit,
          initialExpr: lit === undefined ? unwrap(fExpr) : undefined,
        };
        explicitFieldEnums.set(spec, explicit);
        rFields.push(spec);
      }
      records.push({
        name: rName,
        count: Number(parseLit(rp.get("count")!, consts, sf, filePath)),
        ...(indexParamName ? { indexParamName } : {}),
        ...(initialParamName ? { initialParamName } : {}),
        initialLocals,
        fields: rFields,
      });
    }
  }

  const initRaw = unwrap(props.get("initial")!);
  const initialParamName = ts.isArrowFunction(initRaw) ? initRaw.parameters[0]?.name.getText(sf) : undefined;
  let paramConstraint: ParsedFlow["paramConstraint"];
  if (props.has("paramConstraints")) {
    const { fn, sf: fnSf } = asFn(props.get("paramConstraints")!, `[${name}].paramConstraints`, sf, fnRefs);
    const pName = fn.parameters[0]?.name.getText(fnSf) ?? "p";
    const fnBody = parseFnBody(fn, fnSf);
    paramConstraint = { paramName: pName, fnBody, source: exprSource(fnBody.returnExpr, fn.body!, fnSf) };
  }
  const initObj = ts.isArrowFunction(initRaw)
    ? asObj(parseFnBody(initRaw, sf).returnExpr, "initial()")
    : asObj(initRaw, "initial");

  const fields: FieldSpec[] = [];
  const initParsed = ts.isArrowFunction(initRaw) ? parseFnBody(initRaw, sf) : undefined;
  const sKindCtx: InferKindCtx = { paramName: initialParamName, params, locals: initParsed?.locals, consts };
  for (const [fName, fExpr] of objProps(initObj)) {
    const lit = tryLit(fExpr);
    const explicit = extractExplicitEnumType(fExpr, enums);
    const inferred = inferExprKind(fExpr, enums, fName === "status", sKindCtx);
    const spec: FieldSpec = {
      name: fName,
      kind: inferred.kind,
      ...(inferred.enumValues ? { enumValues: inferred.enumValues } : {}),
      initialLiteral: lit,
      initialExpr: lit === undefined ? unwrap(fExpr) : undefined,
    };
    explicitFieldEnums.set(spec, explicit);
    fields.push(spec);
  }
  const statusField = fields.find((f) => f.name === "status");
  if (!statusField) {
    if (states.length === 1) {
      fields.unshift({ name: "status", kind: "state", initialLiteral: states[0] });
    } else {
      throw new Error(
        `Missing "status" field in [${name}].initial (expected one of: ${states.map((st) => JSON.stringify(st)).join(", ")}).`,
      );
    }
  } else if (typeof statusField.initialLiteral === "string" && !stateSet.has(statusField.initialLiteral)) {
    throw new Error(
      `Invalid [${name}].initial.status ${JSON.stringify(statusField.initialLiteral)} (expected one of: ${states.map((st) => JSON.stringify(st)).join(", ")}).`,
    );
  }

  const derived: ParsedDerived[] = [];
  if (props.has("derived")) {
    for (const [dName, fnExpr] of objProps(asObj(props.get("derived"), "derived"))) {
      const { fn, sf: fnSf } = asFn(fnExpr, `derived.${dName}`, sf, fnRefs);
      derived.push({ name: dName, bindings: parseBindings(fn, fnSf), fnBody: parseFnBody(fn, fnSf), source: fn.body!.getText(fnSf).replace(/\s+/g, " ") });
    }
  }

  const invariants: ParsedInvariant[] = [];
  for (const [iName, fnExpr] of objProps(asObj(props.get("invariants"), "invariants"))) {
    const { fn, sf: fnSf } = asFn(fnExpr, `invariants.${iName}`, sf, fnRefs);
    const fnBody = parseFnBody(fn, fnSf);
    invariants.push({ name: iName, bindings: parseBindings(fn, fnSf), fnBody, source: exprSource(fnBody.returnExpr, fn.body!, fnSf) });
  }

  const transRaw = unwrap(props.get("transitions")!);
  const transObj = ts.isArrowFunction(transRaw)
    ? asObj(parseFnBody(transRaw, sf).returnExpr, "transitions()")
    : asObj(transRaw, "transitions");

  const transitions: ParsedTransition[] = [];
  for (const [tName, tVal] of objProps(transObj)) {
    const tp = objProps(unwrapTransitionObj(tVal), `transitions.${tName}`);
    assertKnownKeys(tp, VALID_TRANSITION_KEYS, `transitions.${tName}`, sf, filePath);
    const fromRaw = tp.get("from");
    if (!fromRaw) {
      throw new Error(`${formatNodeLoc(tVal, sf, filePath)}Missing ${tName}.from (expected a state name or array of state names).`);
    }
    const fromUnwrapped = unwrap(fromRaw);
    const from = ts.isArrayLiteralExpression(fromUnwrapped)
      ? fromUnwrapped.elements.map((e) => String(parseLit(e, consts, sf, filePath)))
      : [String(parseLit(fromUnwrapped, consts, sf, filePath))];
    if (from.length === 0) {
      throw new Error(`${formatNodeLoc(fromRaw, sf, filePath)}${tName}.from must contain at least one state.`);
    }
    for (const st of from) {
      if (!stateSet.has(st)) {
        throw new Error(
          `${formatNodeLoc(fromRaw, sf, filePath)}Unknown state ${JSON.stringify(st)} in ${tName}.from (valid states: ${states.map((x) => JSON.stringify(x)).join(", ")}).`,
        );
      }
    }
    const to = tp.has("to") ? String(parseLit(tp.get("to")!, consts, sf, filePath)) : undefined;
    const tSourceAnchor = tp.has("source") ? String(parseLit(tp.get("source")!, consts, sf, filePath)) : undefined;
    if (to !== undefined && !stateSet.has(to)) {
      throw new Error(
        `${formatNodeLoc(tp.get("to"), sf, filePath)}Unknown state ${JSON.stringify(to)} in ${tName}.to (valid states: ${states.map((x) => JSON.stringify(x)).join(", ")}).`,
      );
    }
    const actorGroup = tp.has("actor") ? String(parseLit(tp.get("actor")!, consts, sf, filePath)) : undefined;
    const args: ArgFieldSpec[] = tp.has("args")
      ? [...objProps(asObj(tp.get("args"), `${tName}.args`)).entries()].map(([aName, e]) => parseArgSpec(aName, e, consts, sf, filePath))
      : [];

    const guard = tp.has("guard")
      ? (() => {
          const { fn, sf: fnSf } = asFn(tp.get("guard"), `${tName}.guard`, sf, fnRefs);
          return { bindings: parseBindings(fn, fnSf), fnBody: parseFnBody(fn, fnSf) };
        })()
      : undefined;

    const apply = tp.has("apply")
      ? (() => {
          const { fn: applyFn, sf: fnSf } = asFn(tp.get("apply"), `${tName}.apply`, sf, fnRefs);
          const bindings = parseBindings(applyFn, fnSf);
          const applyParsed = parseFnBody(applyFn, fnSf);
          const updates = parseUpdateBody(applyParsed.returnExpr, bindings.s, "s", `${tName}.apply`);
          return { bindings, locals: applyParsed.locals, updates };
        })()
      : { bindings: {}, locals: [], updates: {} };

    const applyActor = tp.has("applyActor")
      ? (() => {
          const { fn, sf: fnSf } = asFn(tp.get("applyActor"), `${tName}.applyActor`, sf, fnRefs);
          const bindings = parseBindings(fn, fnSf);
          const parsed = parseFnBody(fn, fnSf);
          const updates = parseUpdateBody(parsed.returnExpr, bindings.actor, "actor", `${tName}.applyActor`);
          return { bindings, locals: parsed.locals, updates };
        })()
      : undefined;

    const applyRecords = tp.has("applyRecords")
      ? (() => {
          const out: Record<string, ParsedRecordUpdate> = {};
          for (const [rName, rUpdExpr] of objProps(asObj(tp.get("applyRecords"), `${tName}.applyRecords`), `${tName}.applyRecords`)) {
            const rp = objProps(asObj(rUpdExpr, `${tName}.applyRecords.${rName}`), `${tName}.applyRecords.${rName}`);
            assertKnownKeys(rp, VALID_RECORD_UPDATE_KEYS, `${tName}.applyRecords.${rName}`, sf, filePath);
            const hasAt = rp.has("at");
            const hasWhere = rp.has("where");
            const hasAll = rp.has("all") && parseLit(rp.get("all")!, consts, sf, filePath) === true;
            const modeCount = Number(hasAt) + Number(hasWhere) + Number(hasAll);
            if (modeCount !== 1) {
              throw new Error(`${tName}.applyRecords.${rName} must specify exactly one of "at", "where", or "all: true".`);
            }
            const { fn: updFn, sf: updSf } = asFn(rp.get("update"), `${tName}.applyRecords.${rName}.update`, sf, fnRefs);
            const updBindings = parseBindings(updFn, updSf);
            const updParsed = parseFnBody(updFn, updSf);
            const updates = parseUpdateBody(updParsed.returnExpr, updBindings.record, "record", `${tName}.applyRecords.${rName}.update`);
            if (hasAt) {
              const { fn: atFn, sf: atSf } = asFn(rp.get("at"), `${tName}.applyRecords.${rName}.at`, sf, fnRefs);
              out[rName] = {
                mode: "at",
                at: { bindings: parseBindings(atFn, atSf), fnBody: parseFnBody(atFn, atSf) },
                update: { bindings: updBindings, locals: updParsed.locals, updates },
              };
            } else if (hasWhere) {
              const { fn: whereFn, sf: whereSf } = asFn(rp.get("where"), `${tName}.applyRecords.${rName}.where`, sf, fnRefs);
              out[rName] = {
                mode: "where",
                where: { bindings: parseBindings(whereFn, whereSf), fnBody: parseFnBody(whereFn, whereSf) },
                update: { bindings: updBindings, locals: updParsed.locals, updates },
              };
            } else {
              out[rName] = {
                mode: "all",
                update: { bindings: updBindings, locals: updParsed.locals, updates },
              };
            }
          }
          return out;
        })()
      : undefined;

    transitions.push({ name: tName, ...(tSourceAnchor ? { sourceAnchor: tSourceAnchor } : {}), from, to, actorGroup, args, guard, apply, applyActor, ...(applyRecords ? { applyRecords } : {}) });
  }

  // Finalize enumValues for state, actor, and record fields via a fixed-point pass so cross-field
  // copies (e.g. `ssoDomain: records.users[1].domain`) propagate the full source enum domain.
  const enumLookup: EnumSourceLookup = {
    stateFields: new Map(fields.map((f) => [f.name, f])),
    actorFields: new Map(actors.map((g) => [g.name, new Map(g.fields.map((f) => [f.name, f]))])),
    recordFields: new Map(records.map((r) => [r.name, new Map(r.fields.map((f) => [f.name, f]))])),
    params,
    consts,
  };
  for (let pass = 0; pass < 8; pass++) {
    let changed = false;
    for (const f of fields) {
      const assigned = transitions
        .filter((t) => f.name in t.apply.updates)
        .map((t) => ({ expr: t.apply.updates[f.name], bindings: t.apply.bindings, args: t.args, locals: t.apply.locals, actorGroup: t.actorGroup }));
      if (finalizeEnumFieldValues(f, explicitFieldEnums.get(f), assigned, enums, enumLookup)) changed = true;
    }
    for (const g of actors) {
      for (const f of g.fields) {
        const assigned = transitions
          .filter((t) => t.actorGroup === g.name && t.applyActor && f.name in t.applyActor.updates)
          .map((t) => ({ expr: t.applyActor!.updates[f.name], bindings: t.applyActor!.bindings, args: t.args, locals: t.applyActor!.locals, actorGroup: g.name }));
        if (finalizeEnumFieldValues(f, explicitFieldEnums.get(f), assigned, enums, enumLookup)) changed = true;
      }
    }
    for (const r of records) {
      for (const f of r.fields) {
        const assigned = transitions
          .filter((t) => t.applyRecords?.[r.name] && f.name in t.applyRecords[r.name].update.updates)
          .map((t) => ({
            expr: t.applyRecords![r.name].update.updates[f.name],
            bindings: t.applyRecords![r.name].update.bindings,
            args: t.args,
            locals: t.applyRecords![r.name].update.locals,
            actorGroup: t.actorGroup,
            currentRecordName: r.name,
          }));
        if (finalizeEnumFieldValues(f, explicitFieldEnums.get(f), assigned, enums, enumLookup)) changed = true;
      }
    }
    if (!changed) break;
  }

  const flowSourceAnchor = props.has("source") ? String(parseLit(props.get("source")!, consts, sf, filePath)) : undefined;
  let protects: FlowProtectionSpec[] | undefined;
  if (props.has("protects")) {
    const parseOneProtect = (expr: ts.Expression): FlowProtectionSpec => {
      const pp = objProps(asObj(expr, `[${name}].protects`), `[${name}].protects`);
      const table = String(parseLit(pp.get("table")!, consts, sf, filePath));
      const columns = pp.has("columns")
        ? asArr(pp.get("columns"), `[${name}].protects.columns`).elements.map((e) => String(parseLit(e, consts, sf, filePath)))
        : undefined;
      const allowedFiles = pp.has("allowedFiles")
        ? asArr(pp.get("allowedFiles"), `[${name}].protects.allowedFiles`).elements.map((e) => String(parseLit(e, consts, sf, filePath)))
        : undefined;
      return { table, ...(columns ? { columns } : {}), ...(allowedFiles ? { allowedFiles } : {}) };
    };
    const rawProt = unwrap(props.get("protects")!);
    protects = ts.isArrayLiteralExpression(rawProt)
      ? rawProt.elements.map((el) => parseOneProtect(el))
      : [parseOneProtect(rawProt)];
  }
  return {
    name,
    ...(flowSourceAnchor ? { sourceAnchor: flowSourceAnchor } : {}),
    ...(protects ? { protects } : {}),
    ...(exportName ? { exportName } : {}),
    filePath,
    sourceFile: sf,
    states,
    enums,
    consts,
    helpers,
    params,
    ...(paramConstraint ? { paramConstraint } : {}),
    actors,
    records,
    derived,
    initialParamName,
    fields,
    invariants,
    transitions,
  };
}
