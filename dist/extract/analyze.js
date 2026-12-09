/**
 * Per-function analyzer: walks a handler body, builds the scope tree + basic-block CFG, asks
 * adapters to recognize store operations, and emits primitive facts with guards, ack usage,
 * conflict re-reads, waivers, invokes, externals, and HandleEscapes.
 */
import ts from "typescript";
import { DIALECT_DEFAULTS, } from "../adapters/types.js";
import { calleeName, compactText, constString, dottedName, flattenChain, isChainTop, isFunctionLike, isInlineFunction, lineCol, relFile, resolveConstInitializer, spanOf, typeText, unwrapExpr, } from "./ast.js";
import { CfgBuilder } from "./cfg.js";
import { andAll, canonicalizeSources, indexWaivers, negate, ROW_EXISTS, ValueNormalizer, walkExpr, waiversFor, } from "./values.js";
import { paramBindingsOf, registerParams, resolveCallTarget, substituteParams, substituteSources, } from "./summaries.js";
export const AUTH_NAME_RE = /auth|session|identity|currentuser|requireuser|getuser|requireowner|requireadmin|requirestudio|verifytoken|verifyjwt|verifysignature|constructevent|clerk|kinde|getviewer|requiremember|protectedprocedure/i;
const STORE_HANDLE_TYPE_RE = /\b(DrizzleD1Database|BaseSQLiteDatabase|PgDatabase|MySqlDatabase|NodePgDatabase|PostgresJsDatabase|NeonHttpDatabase|LibSQLDatabase|BetterSQLite3Database|BunSQLiteDatabase|DrizzleDatabase|SQLiteTransaction|PgTransaction|MySqlTransaction|PrismaClient|TransactionClient|Kysely|Transaction<|Knex|SupabaseClient|GenericDatabaseWriter|GenericDatabaseReader|DatabaseWriter|DatabaseReader|MutationCtx|QueryCtx|ActionCtx|GenericMutationCtx|GenericQueryCtx|GenericActionCtx|D1Database)\b/;
// ───────────────────────────── Handler naming ─────────────────────────────
/** Human symbol for a handler function (`generate`, `Class.method`, `listStudioInvoices`). */
export function symbolOf(fn) {
    if (ts.isFunctionDeclaration(fn) && fn.name)
        return withOuter(fn, fn.name.text);
    if ((ts.isMethodDeclaration(fn) || ts.isGetAccessorDeclaration(fn) || ts.isSetAccessorDeclaration(fn)) && fn.name) {
        const cls = fn.parent;
        const clsName = ts.isClassLike(cls) && cls.name ? cls.name.text : undefined;
        const owner = clsName ?? ownerName(cls);
        const name = fn.name.getText();
        return owner ? `${owner}.${name}` : name;
    }
    const owner = ownerName(fn);
    if (owner)
        return withOuter(fn, owner);
    const { line, col } = lineCol(fn);
    return `anonymous@${line}:${col}`;
}
function withOuter(fn, name) {
    let cur = fn.parent;
    while (cur && !ts.isSourceFile(cur)) {
        if (isFunctionLike(cur))
            return `${symbolOf(cur)}>${name}`;
        cur = cur.parent;
    }
    return name;
}
function ownerName(node) {
    let cur = node.parent;
    let viaProp;
    while (cur && !ts.isSourceFile(cur)) {
        if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name))
            return cur.name.text;
        if (ts.isPropertyAssignment(cur) || ts.isMethodDeclaration(cur)) {
            const n = cur.name.getText().replace(/^["']|["']$/g, "");
            if (n !== "handler" && n !== "resolve" && !viaProp)
                viaProp = n;
        }
        if (ts.isPropertyDeclaration(cur) && cur.name)
            return cur.name.getText();
        if (ts.isExportAssignment(cur))
            return viaProp ? `default.${viaProp}` : "default";
        if (isFunctionLike(cur) && cur !== node)
            return undefined;
        cur = cur.parent;
    }
    return viaProp;
}
// ───────────────────────────── Analyzer ─────────────────────────────
export function analyzeFunction(state, fn) {
    const memo = state.summaries.get(fn);
    if (memo)
        return memo;
    if (state.inProgress.has(fn))
        return undefined;
    if (!isFunctionLike(fn) || !fn.body)
        return undefined;
    state.inProgress.add(fn);
    try {
        const analyzer = new FunctionAnalyzer(state, fn);
        const summary = analyzer.run();
        state.summaries.set(fn, summary);
        return summary;
    }
    finally {
        state.inProgress.delete(fn);
    }
}
export function handlerIdOf(state, fn) {
    const known = state.handlerIds.get(fn);
    if (known)
        return known;
    const file = relFile(state.rootDir, fn.getSourceFile().fileName);
    const ep = state.entrypoints.get(fn);
    let id = `${file}#${ep?.symbol ?? symbolOf(fn)}`;
    if (state.usedHandlerIds.has(id))
        id = `${id}@${lineCol(fn).line}`;
    state.usedHandlerIds.add(id);
    state.handlerIds.set(fn, id);
    return id;
}
class FunctionAnalyzer {
    ts = ts;
    checker;
    sourceFile;
    file;
    dialect;
    registry;
    config;
    convexCtx;
    state;
    fn;
    handlerId;
    symbol;
    entry;
    norm;
    waiverIndex;
    scopeStack = [];
    allScopes = [];
    rootScope;
    pathGuards = [];
    loops = [];
    tries = [];
    callbackDepth = 0;
    handleDecls = new Set();
    batchMembers = new Map();
    batchScopesByCall = new Map();
    consumedCalls = new Set();
    readByCall = new Map();
    writeByCall = new Map();
    ackVars = new Map();
    // Summary accumulation
    ownReads = [];
    ownWrites = [];
    ownInvokes = [];
    ownExternals = [];
    helperReadEntities = new Set();
    helperWriteEntities = new Set();
    throwGuards = [];
    authCalls = [];
    firstStoreOpSeen = false;
    returnsRow;
    returnsRowConflict = false;
    returnProps = {};
    returnSources = [];
    helperEffects = false;
    constructor(state, fn) {
        this.state = state;
        this.fn = fn;
        this.checker = state.checker;
        this.sourceFile = fn.getSourceFile();
        this.file = relFile(state.rootDir, this.sourceFile.fileName);
        this.dialect = state.dialect;
        this.registry = state.registry;
        this.config = state.config;
        this.entry = state.entrypoints.get(fn);
        this.handlerId = handlerIdOf(state, fn);
        this.symbol = this.handlerId.slice(this.handlerId.indexOf("#") + 1);
        this.convexCtx = this.detectConvexCtx();
        this.norm = new ValueNormalizer(state.checker, state.rootDir, state.registry);
        this.norm.fnBody = fn.body;
        this.norm.hooks = {
            callSources: (call) => this.helperCallSources(call),
            callRow: (call) => this.helperCallRow(call),
            isStoreHandle: (node) => this.isStoreHandle(node),
            isResolvableCall: (call) => this.resolveTarget(call) !== undefined,
        };
        let wi = state.waivers.get(this.sourceFile);
        if (!wi)
            state.waivers.set(this.sourceFile, (wi = indexWaivers(this.sourceFile, state.rootDir)));
        this.waiverIndex = wi;
        const rootKey = this.rootDefaultsKey();
        this.rootScope = this.createScope(`scope:${this.handlerId}`, undefined, DIALECT_DEFAULTS[rootKey], rootKey, fn);
        this.scopeStack.push(this.rootScope);
    }
    // ─────────── OpContext ───────────
    toExpr(node) {
        return this.norm.toExpr(node);
    }
    toPredicates(node) {
        const e = unwrapExpr(node);
        if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
            return [...this.toPredicates(e.left), ...this.toPredicates(e.right)];
        }
        return [this.norm.toExpr(e)];
    }
    toFieldWrites(node, options) {
        return this.norm.fieldWrites(node, options, node);
    }
    resolveEntity(node) {
        const e = unwrapExpr(node);
        const s = constString(this.checker, e);
        if (s !== undefined)
            return this.registry.lookup(s)?.name ?? s;
        // Declaration-resolved table reference.
        try {
            let sym = this.checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e);
            if (sym && sym.flags & ts.SymbolFlags.Alias)
                sym = this.checker.getAliasedSymbol(sym);
            const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
            if (decl) {
                const hit = this.registry.byDeclaration.get(decl);
                if (hit)
                    return hit;
            }
        }
        catch {
            /* ignore */
        }
        const name = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : undefined;
        if (name) {
            const ent = this.registry.lookup(name);
            if (ent)
                return ent.name;
        }
        return undefined;
    }
    resolveColumn(node) {
        const e = unwrapExpr(node);
        if (!ts.isPropertyAccessExpression(e))
            return undefined;
        const entity = this.resolveEntity(e.expression);
        if (!entity)
            return undefined;
        return { entity, path: e.name.text };
    }
    isStoreHandle(node) {
        const e = unwrapExpr(node);
        if (ts.isIdentifier(e)) {
            const decl = this.norm.declOf(e);
            if (decl && this.handleDecls.has(decl))
                return true;
        }
        if (ts.isObjectLiteralExpression(e)) {
            return e.properties.some((p) => ts.isShorthandPropertyAssignment(p) ? this.isStoreHandle(p.name) : ts.isPropertyAssignment(p) ? this.isStoreHandle(p.initializer) : false);
        }
        if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) {
            const t = typeText(this.checker, e);
            if (t && STORE_HANDLE_TYPE_RE.test(t))
                return true;
        }
        return false;
    }
    markStoreHandle(node) {
        let e = unwrapExpr(node);
        while (ts.isPropertyAccessExpression(e))
            e = unwrapExpr(e.expression);
        if (ts.isIdentifier(e)) {
            const decl = this.norm.declOf(e);
            if (decl)
                this.handleDecls.add(decl);
        }
    }
    typeText(node) {
        return typeText(this.checker, node);
    }
    possibleKeys(node) {
        return this.norm.possibleKeys(node);
    }
    constString(node) {
        return constString(this.checker, node);
    }
    resolveConst(node) {
        return resolveConstInitializer(this.checker, node);
    }
    span(node) {
        return spanOf(node, this.state.rootDir);
    }
    convexFunctionId(node) {
        const text = dottedName(node);
        if (!text) {
            const s = this.constString(node);
            return s && s.includes(":") ? s : undefined;
        }
        const parts = text.split(".");
        if (parts.length < 3 || !["internal", "api", "components"].includes(parts[0]))
            return undefined;
        const fnName = parts[parts.length - 1];
        const mod = parts.slice(1, -1).join("/");
        return `${mod}:${fnName}`;
    }
    resolvesToAnalyzedFunction(call) {
        return this.resolveTarget(call) !== undefined;
    }
    // ─────────── Setup ───────────
    detectConvexCtx() {
        if (this.entry?.convexCtx)
            return this.entry.convexCtx;
        if (!this.state.convexPresent)
            return "none";
        const first = this.fn.parameters[0];
        if (!first)
            return "none";
        const text = (first.type ? first.type.getText() : "") + " " + typeText(this.checker, first);
        if (/MutationCtx|DatabaseWriter/.test(text))
            return "mutation";
        if (/ActionCtx/.test(text))
            return "action";
        if (/QueryCtx|DatabaseReader/.test(text))
            return "query";
        return "none";
    }
    rootDefaultsKey() {
        if (this.convexCtx === "mutation" || this.convexCtx === "query")
            return "convex.mutation";
        if (this.convexCtx === "action")
            return "convex.action";
        if (this.dialect === "d1")
            return "d1.statement";
        if (this.dialect === "supabase")
            return "supabase.statement";
        return "autocommit.statement";
    }
    createScope(id, parent, d, key, node, extra) {
        this.state.usedDefaults.add(key);
        const override = this.config?.dialect;
        const isTx = d.atomicity === "tx" && d.span === "interactive_tx";
        const fact = {
            id,
            ...(parent ? { parentId: parent.fact.id } : {}),
            handler: this.handlerId,
            file: this.file,
            atomicity: d.atomicity,
            isolation: isTx && override?.defaultIsolation ? override.defaultIsolation : d.isolation,
            writeConflict: isTx && override?.defaultWriteConflict ? override.defaultWriteConflict : d.writeConflict,
            span: d.span,
            authModel: "app",
            dialect: this.convexCtx !== "none" ? "convex" : this.dialect,
            sourceSpan: this.span(node),
            ...extra,
        };
        const s = { fact, cfg: new CfgBuilder(id) };
        this.allScopes.push(s);
        return s;
    }
    get scope() {
        return this.scopeStack[this.scopeStack.length - 1];
    }
    // ─────────── Run ───────────
    run() {
        registerParams(this.fn, this.norm);
        // Store-handle params: Convex ctx, typed db/tx/prisma params.
        this.fn.parameters.forEach((p, i) => {
            const t = (p.type ? p.type.getText() : "") + " " + typeText(this.checker, p);
            if (STORE_HANDLE_TYPE_RE.test(t) || (i === 0 && this.convexCtx !== "none"))
                this.markDecl(p);
            if (ts.isObjectBindingPattern(p.name)) {
                for (const el of p.name.elements) {
                    const tt = typeText(this.checker, el);
                    if (STORE_HANDLE_TYPE_RE.test(tt))
                        this.handleDecls.add(el);
                }
            }
        });
        this.prepassBatches(this.fn.body);
        const body = this.fn.body;
        if (ts.isBlock(body)) {
            this.walkStatements(body.statements);
        }
        else {
            this.walkExpr(body);
            this.recordReturn(body);
            this.emit({ kind: "return", ok: true, span: this.span(body) });
        }
        return this.finish();
    }
    markDecl(p) {
        this.handleDecls.add(p);
    }
    /** Pre-pass: batch/array-mode scopes (`db.batch([...])`, `$transaction([...])`) and their members. */
    prepassBatches(body) {
        const visit = (n) => {
            if (n !== body && (ts.isFunctionDeclaration(n) || ts.isClassDeclaration(n)))
                return;
            if (ts.isCallExpression(n) && isChainTop(n)) {
                const name = calleeName(n);
                if (name === "batch" || name === "$transaction" || (this.config?.matchers ?? []).some((m) => (m.scopes ?? []).some((s) => s.callee.endsWith(name ?? "\u0000")))) {
                    const op = this.recognize(n);
                    const scopeOp = op.find((o) => o.kind === "scope" && o.mode === "array");
                    if (scopeOp) {
                        const { line, col } = lineCol(n);
                        const d = { atomicity: scopeOp.atomicity, isolation: scopeOp.isolation, writeConflict: scopeOp.writeConflict, span: scopeOp.span, note: scopeOp.label };
                        const s = this.createScope(`${this.rootScope.fact.id}/batch@${line}:${col}`, undefined, d, scopeOp.defaultsKey ?? scopeOp.label, n);
                        s.pendingParent = true;
                        this.batchScopesByCall.set(n, s);
                        for (const m of this.batchMemberCalls(scopeOp.body))
                            this.batchMembers.set(m, s);
                    }
                }
            }
            ts.forEachChild(n, visit);
        };
        visit(body);
    }
    batchMemberCalls(body, depth = 0) {
        if (depth > 4)
            return [];
        const e = unwrapExpr(body);
        const out = [];
        const addExpr = (x) => {
            const u = unwrapExpr(x);
            if (ts.isCallExpression(u)) {
                const name = calleeName(u);
                if ((name === "map" || name === "flatMap") && u.arguments[0] && isInlineFunction(unwrapExpr(u.arguments[0]))) {
                    const cb = unwrapExpr(u.arguments[0]);
                    if (ts.isBlock(cb.body)) {
                        const walk = (n) => {
                            if (ts.isReturnStatement(n) && n.expression)
                                addExpr(n.expression);
                            else if (!isFunctionLike(n))
                                ts.forEachChild(n, walk);
                        };
                        ts.forEachChild(cb.body, walk);
                    }
                    else
                        addExpr(cb.body);
                    return;
                }
                out.push(u);
            }
            else if (ts.isConditionalExpression(u)) {
                addExpr(u.whenTrue);
                addExpr(u.whenFalse);
            }
            else if (ts.isIdentifier(u)) {
                out.push(...this.batchMemberCalls(u, depth + 1));
            }
        };
        if (ts.isArrayLiteralExpression(e)) {
            for (const el of e.elements)
                addExpr(ts.isSpreadElement(el) ? el.expression : el);
            return out;
        }
        if (ts.isIdentifier(e)) {
            const decl = this.norm.declOf(e);
            if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
                out.push(...this.batchMemberCalls(decl.initializer, depth + 1));
                // `stmts.push(x)` additions
                const sym = decl;
                const visit = (n) => {
                    if (ts.isCallExpression(n) && calleeName(n) === "push") {
                        const recv = unwrapExpr(unwrapExpr(n.expression).expression ?? n.expression);
                        if (ts.isIdentifier(recv) && this.norm.declOf(recv) === sym)
                            for (const a of n.arguments)
                                addExpr(ts.isSpreadElement(a) ? a.expression : a);
                    }
                    ts.forEachChild(n, visit);
                };
                visit(this.fn.body);
            }
            return out;
        }
        if (ts.isCallExpression(e) || ts.isConditionalExpression(e))
            addExpr(e);
        return out;
    }
    // ─────────── Recognition ───────────
    recognize(call) {
        const chain = flattenChain(call);
        for (const a of this.state.adapters) {
            let r;
            try {
                r = a.recognize(chain, call, this);
            }
            catch (err) {
                this.state.notes.add(`adapter ${a.name} failed on ${this.file}:${lineCol(call).line}: ${err.message}`);
                r = undefined;
            }
            if (r && (!Array.isArray(r) || r.length > 0)) {
                this.state.usedAdapters.add(a.name);
                return Array.isArray(r) ? [...r] : [r];
            }
        }
        return [];
    }
    recognizeNode(node) {
        for (const a of this.state.adapters) {
            if (!a.recognizeNode)
                continue;
            let r;
            try {
                r = a.recognizeNode(node, this);
            }
            catch {
                r = undefined;
            }
            if (r && (!Array.isArray(r) || r.length > 0)) {
                this.state.usedAdapters.add(a.name);
                return Array.isArray(r) ? [...r] : [r];
            }
        }
        return [];
    }
    resolveTarget(call) {
        const t = resolveCallTarget(this.checker, call, (sf) => this.state.analyzedFiles.has(sf));
        if (t && t !== this.fn)
            return t;
        return undefined;
    }
    convexTarget(call) {
        if (this.convexCtx === "none")
            return undefined;
        const name = calleeName(call);
        if (name !== "runQuery" && name !== "runMutation" && name !== "runAction")
            return undefined;
        const ref = call.arguments[0];
        const id = ref ? this.convexFunctionId(ref) : undefined;
        return id ? this.state.convexFunctions.get(id) : undefined;
    }
    summaryFor(call) {
        const t = this.resolveTarget(call) ?? this.convexTarget(call);
        return t ? analyzeFunction(this.state, t) : undefined;
    }
    helperCallRow(call) {
        const r = this.readByCall.get(call);
        if (r)
            return { readId: r.readId, entity: r.entity, many: r.many };
        const s = this.summaryFor(call);
        return s?.returnsRow;
    }
    helperCallSources(call) {
        const r = this.readByCall.get(call);
        if (r)
            return [{ kind: "read", readId: r.readId }];
        const s = this.summaryFor(call);
        if (!s)
            return undefined;
        const convex = this.convexTarget(call) !== undefined;
        if (convex) {
            // Cross-scope (1-hop): sources are the callee's own reads plus caller args.
            const argSrc = call.arguments.slice(1).flatMap((a) => this.norm.taint(a));
            return [...s.returnSources.filter((x) => x.kind !== "param"), ...argSrc];
        }
        return substituteSources(s.returnSources, s, call, this.norm);
    }
    // ─────────── Emission helpers ───────────
    emit(step) {
        return this.scope.cfg.emit(step);
    }
    stepTarget(call) {
        const batch = this.batchMembers.get(call);
        if (batch)
            return { scope: batch, block: batch.cfg.entry };
        return { scope: this.scope, block: this.scope.cfg.currentBlock };
    }
    emitAt(call, step) {
        const batch = this.batchMembers.get(call);
        if (batch) {
            batch.cfg.emitInto(batch.cfg.entry, step);
            return { scope: batch, block: batch.cfg.entry };
        }
        const block = this.emit(step);
        return { scope: this.scope, block };
    }
    nodeId(prefix, node, suffix = "") {
        const { line, col } = lineCol(node);
        return `${prefix}:${this.file}:${line}:${col}${suffix}`;
    }
    guardFacts() {
        return this.pathGuards.map((g) => ({ predicate: g.predicate, sources: this.norm.sourcesOf(g.predicate), form: g.form, span: g.span }));
    }
    identityFrom(entity, predicates) {
        const ent = this.registry.lookup(entity);
        const identity = ent?.identity ?? [];
        if (identity.length === 0)
            return [];
        const hits = [];
        for (const col of identity) {
            const p = predicates.find((x) => x.kind === "binary" &&
                x.op === "===" &&
                ((x.left.kind === "field" && !x.left.readId && x.left.path === col) || (x.right.kind === "field" && !x.right.readId && x.right.path === col)));
            if (!p)
                return [];
            hits.push(p);
        }
        return hits;
    }
    setAuthModel(scope, m) {
        if (!m)
            return;
        const cur = scope.fact.authModel;
        if (m === "rls" || (m === "unknown" && cur === "app"))
            scope.fact.authModel = m;
    }
    handleOps(call, ops) {
        for (const op of ops) {
            switch (op.kind) {
                case "read":
                    this.emitRead(call, op);
                    break;
                case "write":
                    this.emitWrite(call, op);
                    break;
                case "invoke": {
                    const { scope, block } = this.emitAt(call, { kind: "invoke", id: this.nodeId("inv", call) });
                    const fact = {
                        id: this.nodeId("inv", call),
                        callee: op.callee,
                        ...(op.resolvedCallee ? { resolvedCallee: op.resolvedCallee } : this.resolvedConvexCallee(op.callee)),
                        callerScopeId: scope.fact.id,
                        blockId: block,
                        sharesScopeWithCaller: op.sharesScopeWithCaller,
                        enqueue: op.enqueue,
                        argFlow: this.argFlowFromArgs(op.args, undefined),
                        span: this.span(call),
                    };
                    this.state.invokes.push(fact);
                    this.ownInvokes.push(fact);
                    this.firstStoreOpSeen = true;
                    break;
                }
                case "external": {
                    const id = this.nodeId("ext", call);
                    const { scope, block } = this.emitAt(call, { kind: "external", id });
                    const fact = { id, kind: op.externalKind, effect: op.effect, scopeId: scope.fact.id, blockId: block, label: op.label, span: this.span(call) };
                    this.state.externals.push(fact);
                    this.ownExternals.push(fact);
                    break;
                }
                case "escape": {
                    const { line } = lineCol(call);
                    this.state.handleEscapes.push({ file: this.file, line, reason: op.reason, entities: op.entities, ...(op.store ? { store: op.store } : {}) });
                    break;
                }
                case "scope":
                    break;
            }
        }
    }
    resolvedConvexCallee(callee) {
        const fn = this.state.convexFunctions.get(callee);
        return fn ? { resolvedCallee: handlerIdOf(this.state, fn) } : {};
    }
    emitRead(call, op) {
        const id = this.nodeId("read", call);
        const { scope, block } = this.emitAt(call, { kind: "read", id });
        const ent = this.registry.lookup(op.entity);
        const fact = {
            id,
            entity: op.entity,
            scopeId: scope.fact.id,
            blockId: block,
            ...(op.lockMode ? { lockMode: op.lockMode } : {}),
            predicates: [...op.predicates],
            identityPredicates: [...(op.identityPredicates ?? this.identityFrom(op.entity, op.predicates))],
            fieldsRead: [...(op.fieldsRead ?? (ent && ent.fields.length ? ent.fields : ["*"]))],
            ...(op.existenceCheck ? { existenceCheck: true } : {}),
            span: this.span(call),
        };
        this.state.reads.push(fact);
        this.ownReads.push(fact);
        this.setAuthModel(scope, op.authModel);
        this.readByCall.set(call, { readId: id, entity: op.entity, many: !!op.many, fact });
        for (const j of op.joined ?? []) {
            const jid = `${id}#${j.path}`;
            this.emitAt(call, { kind: "read", id: jid });
            const jent = this.registry.lookup(j.entity);
            const jf = {
                id: jid,
                entity: j.entity,
                scopeId: scope.fact.id,
                blockId: block,
                ...(op.lockMode ? { lockMode: op.lockMode } : {}),
                predicates: [...(j.predicates ?? [])],
                identityPredicates: this.identityFrom(j.entity, j.predicates ?? []),
                fieldsRead: [...(jent && jent.fields.length ? jent.fields : ["*"])],
                span: this.span(call),
            };
            this.state.reads.push(jf);
            this.ownReads.push(jf);
        }
        this.firstStoreOpSeen = true;
    }
    emitWrite(call, op) {
        const id = this.nodeId("write", call);
        const { scope, block } = this.emitAt(call, { kind: "write", id });
        const whereGuards = op.where.map((w) => ({
            predicate: w,
            sources: canonicalizeSources([{ kind: "statement" }, ...this.norm.sourcesOf(w)]),
            form: "where",
            span: this.span(call),
        }));
        const waivers = waiversFor(this.waiverIndex, call);
        const fact = {
            id,
            op: op.op,
            entity: op.entity,
            scopeId: scope.fact.id,
            blockId: block,
            handler: this.handlerId,
            fields: [...op.fields],
            ...(op.createFields ? { createFields: [...op.createFields] } : {}),
            ...(op.onConflict ? { onConflict: op.onConflict } : {}),
            guards: [...this.guardFacts(), ...whereGuards],
            identityPredicates: [...(op.identityPredicates ?? this.identityFrom(op.entity, op.where))],
            onNoMatch: op.onNoMatch,
            ackUse: this.initialAckUse(call, op),
            ...(op.opaqueSpreads && op.opaqueSpreads.length ? { opaqueSpreads: [...op.opaqueSpreads] } : {}),
            ...(waivers.length ? { waivers } : {}),
            span: this.span(call),
        };
        this.state.writes.push(fact);
        this.ownWrites.push(fact);
        this.writeByCall.set(call, fact);
        this.setAuthModel(scope, op.authModel);
        for (const t of this.tries)
            t.writes.push(fact);
        this.firstStoreOpSeen = true;
    }
    initialAckUse(call, op) {
        const batch = this.batchMembers.get(call);
        if (batch) {
            // Batch members are acknowledged through the batch call's result.
            const batchCall = [...this.batchScopesByCall.entries()].find(([, s]) => s === batch)?.[0];
            return batchCall && ts.isCallExpression(batchCall) ? this.initialAckUse(batchCall, { ...op, yieldsAck: true }) : "unknown";
        }
        let node = call;
        let parent = node.parent;
        while (parent && (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isNonNullExpression(parent))) {
            node = parent;
            parent = parent.parent;
        }
        if (!parent)
            return "unknown";
        if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent))
            return "ignored";
        if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === node))
            return "returned";
        if (ts.isVariableDeclaration(parent))
            return op.yieldsAck ? "unknown" : "ignored";
        if (ts.isArrayLiteralExpression(parent))
            return "ignored";
        return "unknown";
    }
    // ─────────── Statements ───────────
    walkStatements(statements) {
        const saved = this.pathGuards.length;
        for (const s of statements)
            this.walkStatement(s);
        this.pathGuards.length = saved;
    }
    walkStatement(s) {
        if (ts.isBlock(s)) {
            this.walkStatements(s.statements);
            return;
        }
        if (ts.isVariableStatement(s)) {
            for (const d of s.declarationList.declarations)
                this.walkVarDecl(d);
            return;
        }
        if (ts.isExpressionStatement(s)) {
            this.walkExpr(s.expression);
            return;
        }
        if (ts.isIfStatement(s)) {
            this.walkIf(s);
            return;
        }
        if (ts.isReturnStatement(s)) {
            if (s.expression) {
                this.walkExpr(s.expression);
                if (this.callbackDepth === 0)
                    this.recordReturn(s.expression);
            }
            if (this.callbackDepth === 0)
                this.emit({ kind: "return", ok: returnOk(s.expression), span: this.span(s) });
            this.scope.cfg.terminate();
            return;
        }
        if (ts.isThrowStatement(s)) {
            this.walkExpr(s.expression);
            this.emit({ kind: "throw", span: this.span(s) });
            if (this.callbackDepth === 0) {
                const branch = this.pathGuards.filter((g) => g.kind === "branch").map((g) => g.predicate);
                this.throwGuards.push({ predicate: negate(andAll(branch)), span: this.span(s) });
            }
            this.scope.cfg.terminate();
            return;
        }
        if (ts.isTryStatement(s)) {
            this.walkTry(s);
            return;
        }
        if (ts.isForOfStatement(s) || ts.isForInStatement(s) || ts.isForStatement(s) || ts.isWhileStatement(s) || ts.isDoStatement(s)) {
            this.walkLoop(s);
            return;
        }
        if (ts.isBreakStatement(s) || ts.isContinueStatement(s)) {
            const loop = this.loops[this.loops.length - 1];
            if (loop)
                this.scope.cfg.addEdge(this.scope.cfg.currentBlock, ts.isBreakStatement(s) ? loop.exit : loop.header);
            this.scope.cfg.terminate();
            return;
        }
        if (ts.isSwitchStatement(s)) {
            this.walkSwitch(s);
            return;
        }
        if (ts.isLabeledStatement(s)) {
            this.walkStatement(s.statement);
            return;
        }
        if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s) || ts.isEnumDeclaration(s))
            return;
        ts.forEachChild(s, (c) => {
            if (ts.isExpression(c))
                this.walkExpr(c);
        });
    }
    walkVarDecl(d) {
        if (!d.initializer)
            return;
        this.walkExpr(d.initializer);
        const init = unwrapAwaitExpr(d.initializer);
        // Store handle propagation (`const db = getDb(env.DB)`, `const { db } = await requireStudio()`).
        if (ts.isIdentifier(d.name)) {
            if (this.isStoreHandle(d.initializer) || STORE_HANDLE_TYPE_RE.test(typeText(this.checker, d.name)))
                this.handleDecls.add(d);
        }
        else if (ts.isObjectBindingPattern(d.name)) {
            for (const el of d.name.elements)
                if (STORE_HANDLE_TYPE_RE.test(typeText(this.checker, el)))
                    this.handleDecls.add(el);
        }
        if (!ts.isCallExpression(init) && !ts.isTaggedTemplateExpression(init)) {
            // Propagate ack variable alias: `const first = rows[0]` or `const ok = rows.length > 0`.
            if (ts.isIdentifier(d.name)) {
                const base = ts.isElementAccessExpression(init) || ts.isPropertyAccessExpression(init) ? unwrapExpr(init.expression) : undefined;
                if (base && ts.isIdentifier(base)) {
                    const bdecl = this.norm.declOf(base);
                    const aw = bdecl ? this.ackVars.get(bdecl) : undefined;
                    if (aw) {
                        this.ackVars.set(d, aw);
                        this.norm.acks.set(d, aw.id);
                    }
                }
            }
            return;
        }
        const callKey = init;
        // Read bindings
        const read = this.readByCall.get(callKey);
        if (read) {
            this.bindRow(d.name, d, { readId: read.readId, entity: read.entity, many: read.many });
            return;
        }
        const write = this.writeByCall.get(callKey);
        if (write) {
            const ackDecl = ts.isIdentifier(d.name) ? d : ts.isArrayBindingPattern(d.name) && d.name.elements[0] && ts.isBindingElement(d.name.elements[0]) ? d.name.elements[0] : ts.isObjectBindingPattern(d.name) ? d : undefined;
            if (ackDecl) {
                this.ackVars.set(ackDecl, write);
                this.norm.acks.set(ackDecl, write.id);
            }
            if (ts.isObjectBindingPattern(d.name))
                for (const el of d.name.elements) {
                    this.ackVars.set(el, write);
                    this.norm.acks.set(el, write.id);
                }
            return;
        }
        if (!ts.isCallExpression(init))
            return;
        // Promise.all([...reads])
        if (calleeName(init) === "all" && init.arguments[0] && ts.isArrayLiteralExpression(unwrapExpr(init.arguments[0])) && ts.isArrayBindingPattern(d.name)) {
            const arr = unwrapExpr(init.arguments[0]);
            d.name.elements.forEach((el, i) => {
                if (!ts.isBindingElement(el))
                    return;
                const member = arr.elements[i];
                if (!member)
                    return;
                const mcall = unwrapAwaitExpr(member);
                const r = ts.isCallExpression(mcall) ? this.readByCall.get(mcall) : undefined;
                if (r)
                    this.bindRow(el.name, el, { readId: r.readId, entity: r.entity, many: r.many });
            });
            return;
        }
        // Helper returning a read / object of reads.
        const summary = this.summaryFor(init);
        if (summary) {
            if (summary.returnsRow && ts.isIdentifier(d.name))
                this.norm.rows.set(d, summary.returnsRow);
            if (ts.isObjectBindingPattern(d.name)) {
                for (const el of d.name.elements) {
                    const key = el.propertyName ? el.propertyName.getText() : el.name.text;
                    const row = summary.returnProps[key];
                    if (row && ts.isIdentifier(el.name))
                        this.norm.rows.set(el, row);
                    if (["db", "tx", "prisma", "ctx", "supabase", "client", "trx", "knex"].includes(key))
                        this.handleDecls.add(el);
                }
            }
        }
    }
    /** Binds `x` / `[x]` / `[[x],[y]]` patterns to a read result. */
    bindRow(name, decl, row) {
        if (ts.isIdentifier(name)) {
            this.norm.rows.set(decl, row);
            return;
        }
        if (ts.isArrayBindingPattern(name)) {
            const first = name.elements[0];
            if (first && ts.isBindingElement(first)) {
                if (ts.isIdentifier(first.name))
                    this.norm.rows.set(first, { ...row, many: false });
                else
                    this.bindRow(first.name, first, { ...row, many: false });
            }
            return;
        }
        if (ts.isObjectBindingPattern(name) && !row.many) {
            // `const { status } = row` style: leave to bindingElementExpr via rows on the declaration.
            this.norm.rows.set(decl, row);
        }
    }
    recordReturn(expr) {
        const e = unwrapAwaitExpr(expr);
        const setRow = (row) => {
            if (!row)
                return;
            if (this.returnsRow && this.returnsRow.readId !== row.readId)
                this.returnsRowConflict = true;
            this.returnsRow = row;
        };
        if (ts.isCallExpression(e)) {
            const r = this.readByCall.get(e);
            if (r)
                setRow({ readId: r.readId, entity: r.entity, many: r.many });
            const w = this.writeByCall.get(e);
            if (w && w.ackUse !== "branched")
                w.ackUse = "returned";
        }
        if (ts.isIdentifier(e)) {
            const decl = this.norm.declOf(e);
            const row = decl ? this.norm.rows.get(decl) : undefined;
            setRow(row);
            const w = decl ? this.ackVars.get(decl) : undefined;
            if (w && w.ackUse !== "branched")
                w.ackUse = "returned";
        }
        // Also mark `ackUse: "returned"` when the return expression derives from a write ack
        // (e.g. `return claimed.length > 0`, `return Number(res.numDeletedRows) > 0`, `return updated > 0`, `return Boolean(row)`).
        const markReturnedAck = (n) => {
            if (isFunctionLike(n))
                return;
            if (ts.isIdentifier(n)) {
                const decl = this.norm.declOf(n);
                const w = decl ? this.ackVars.get(decl) : undefined;
                if (w && w.ackUse !== "branched")
                    w.ackUse = "returned";
            }
            else if (ts.isCallExpression(n)) {
                const w = this.writeByCall.get(n);
                if (w && w.ackUse !== "branched")
                    w.ackUse = "returned";
            }
            ts.forEachChild(n, markReturnedAck);
        };
        markReturnedAck(e);
        if (ts.isObjectLiteralExpression(e)) {
            for (const p of e.properties) {
                const key = ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) ? p.name.getText() : undefined;
                const v = ts.isPropertyAssignment(p) ? unwrapExpr(p.initializer) : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
                if (!key || !v || !ts.isIdentifier(v))
                    continue;
                const decl = this.norm.declOf(v);
                const row = decl ? this.norm.rows.get(decl) : undefined;
                if (row)
                    this.returnProps[key] = row;
            }
        }
        this.returnSources.push(...this.norm.sourcesOf(this.norm.toExpr(expr)).filter((s) => s.kind !== "statement"));
    }
    walkIf(s) {
        this.walkExpr(s.expression);
        const cfg = this.scope.cfg;
        const c = this.norm.toExpr(s.expression);
        this.markExistenceChecks(c);
        const ack = this.ackInCondition(s.expression);
        const condBlock = cfg.currentBlock;
        const condTerminated = cfg.terminated;
        const span = this.span(s.expression);
        const thenB = cfg.newBlock();
        if (!condTerminated)
            cfg.addEdge(condBlock, thenB);
        cfg.setCurrent(thenB);
        const readsBeforeThen = this.ownReads.length;
        this.pathGuards.push({ predicate: c, form: "if_return", span, kind: "branch" });
        this.walkStatement(s.thenStatement);
        this.pathGuards.pop();
        const thenEnd = cfg.terminated ? undefined : cfg.currentBlock;
        const thenReads = this.ownReads.slice(readsBeforeThen);
        let elseB;
        let elseEnd;
        let elseReads = [];
        if (s.elseStatement || ack) {
            elseB = cfg.newBlock();
            if (!condTerminated)
                cfg.addEdge(condBlock, elseB);
            cfg.setCurrent(elseB);
            if (s.elseStatement) {
                const before = this.ownReads.length;
                this.pathGuards.push({ predicate: negate(c), form: "if_return", span, kind: "branch" });
                this.walkStatement(s.elseStatement);
                this.pathGuards.pop();
                elseReads = this.ownReads.slice(before);
            }
            elseEnd = cfg.terminated ? undefined : cfg.currentBlock;
        }
        const join = cfg.newBlock();
        if (thenEnd)
            cfg.addEdge(thenEnd, join);
        if (elseB) {
            if (elseEnd)
                cfg.addEdge(elseEnd, join);
        }
        else if (!condTerminated)
            cfg.addEdge(condBlock, join);
        cfg.setCurrent(join);
        const thenExit = exitKind(s.thenStatement);
        const elseExit = s.elseStatement ? exitKind(s.elseStatement) : undefined;
        if (thenExit && elseExit) {
            cfg.terminate();
        }
        else if (thenExit) {
            this.pathGuards.push({ predicate: negate(c), form: exitForm(thenExit), span, kind: "exit" });
        }
        else if (elseExit) {
            this.pathGuards.push({ predicate: c, form: exitForm(elseExit), span, kind: "exit" });
        }
        if (!thenEnd && !elseB && condTerminated)
            cfg.terminate();
        if (ack) {
            for (const w of ack.writes) {
                w.ackUse = "branched";
                const successBlock = ack.polarity === "success" ? thenB : elseB;
                if (successBlock)
                    w.ackBranch = successBlock;
                const failReads = ack.polarity === "success" ? elseReads : thenReads;
                if (failReads.some((r) => r.entity === w.entity))
                    w.hasConflictReread = true;
            }
        }
    }
    markExistenceChecks(c) {
        walkExpr(c, (x) => {
            if (x.kind === "field" && x.path === ROW_EXISTS && x.readId) {
                const r = this.ownReads.find((rr) => rr.id === x.readId);
                if (r)
                    r.existenceCheck = true;
            }
        });
    }
    /** Detects ack-branch conditions over a write result (`updated.length === 0`, `!res`, `count > 0`). */
    ackInCondition(cond) {
        const writes = [];
        const isAckRef = (n) => {
            const u = ts.isExpression(n) ? unwrapAwaitExpr(n) : n;
            if (ts.isIdentifier(u)) {
                const decl = this.norm.declOf(u);
                const w = decl ? this.ackVars.get(decl) : undefined;
                if (w) {
                    if (!writes.includes(w))
                        writes.push(w);
                    return true;
                }
            }
            if (ts.isCallExpression(u)) {
                const w = this.writeByCall.get(u);
                if (w) {
                    if (!writes.includes(w))
                        writes.push(w);
                    return true;
                }
            }
            if (ts.isPropertyAccessExpression(u) || ts.isElementAccessExpression(u))
                return isAckRef(u.expression);
            return false;
        };
        const polarity = ackPolarity(cond, isAckRef);
        if (!polarity || writes.length === 0)
            return undefined;
        return { writes, polarity };
    }
    walkTry(s) {
        const cfg = this.scope.cfg;
        const pre = cfg.currentBlock;
        const frame = { writes: [] };
        this.tries.push(frame);
        const tryB = cfg.newBlock();
        cfg.fallthroughTo(tryB);
        this.walkStatements(s.tryBlock.statements);
        this.tries.pop();
        const tryEnd = cfg.terminated ? undefined : cfg.currentBlock;
        const join = cfg.newBlock();
        if (tryEnd)
            cfg.addEdge(tryEnd, join);
        if (s.catchClause) {
            const catchB = cfg.newBlock();
            cfg.addEdge(pre, catchB);
            cfg.addEdge(tryB, catchB);
            if (tryEnd)
                cfg.addEdge(tryEnd, catchB);
            cfg.setCurrent(catchB);
            const readsBefore = this.ownReads.length;
            const helperBefore = new Set(this.helperReadEntities);
            this.walkStatements(s.catchClause.block.statements);
            const catchReadEntities = new Set([
                ...this.ownReads.slice(readsBefore).map((r) => r.entity),
                ...[...this.helperReadEntities].filter((e) => !helperBefore.has(e)),
                ...this.catchHelperReadEntities(s.catchClause.block),
            ]);
            for (const w of frame.writes)
                if (catchReadEntities.has(w.entity))
                    w.hasConflictReread = true;
            if (!cfg.terminated)
                cfg.addEdge(cfg.currentBlock, join);
        }
        else if (!tryEnd) {
            cfg.addEdge(tryB, join);
        }
        cfg.setCurrent(join);
        if (!tryEnd && s.catchClause && exitKind(s.catchClause.block))
            cfg.terminate();
        if (s.finallyBlock)
            this.walkStatements(s.finallyBlock.statements);
    }
    catchHelperReadEntities(block) {
        const out = [];
        const visit = (n) => {
            if (ts.isCallExpression(n)) {
                const s = this.summaryFor(n);
                if (s)
                    out.push(...s.readEntities);
            }
            if (!isFunctionLike(n))
                ts.forEachChild(n, visit);
        };
        visit(block);
        return out;
    }
    walkLoop(s) {
        const cfg = this.scope.cfg;
        if (ts.isForStatement(s) && s.initializer) {
            if (ts.isVariableDeclarationList(s.initializer))
                for (const d of s.initializer.declarations)
                    this.walkVarDecl(d);
            else
                this.walkExpr(s.initializer);
        }
        if (ts.isForOfStatement(s) || ts.isForInStatement(s)) {
            this.walkExpr(s.expression);
            // `for (const m of rows)` binds a row of a many-read.
            if (ts.isForOfStatement(s) && ts.isVariableDeclarationList(s.initializer)) {
                const d = s.initializer.declarations[0];
                const iter = unwrapAwaitExpr(s.expression);
                if (d && ts.isIdentifier(iter)) {
                    const decl = this.norm.declOf(iter);
                    const row = decl ? this.norm.rows.get(decl) : undefined;
                    if (row && row.many)
                        this.bindRow(d.name, d, { ...row, many: false });
                }
            }
        }
        const header = cfg.newBlock();
        cfg.fallthroughTo(header);
        if (ts.isWhileStatement(s) || ts.isForStatement(s)) {
            const cond = ts.isWhileStatement(s) ? s.expression : s.condition;
            if (cond)
                this.walkExpr(cond);
        }
        const bodyB = cfg.newBlock();
        const exit = cfg.newBlock();
        cfg.addEdge(header, bodyB);
        cfg.addEdge(header, exit);
        cfg.setCurrent(bodyB);
        this.loops.push({ header, exit });
        const saved = this.pathGuards.length;
        this.walkStatement(s.statement);
        // `continue`-guards from the body do not escape the loop.
        this.pathGuards.length = saved;
        this.loops.pop();
        if (ts.isForStatement(s) && s.incrementor)
            this.walkExpr(s.incrementor);
        if (ts.isDoStatement(s))
            this.walkExpr(s.expression);
        if (!cfg.terminated)
            cfg.addEdge(cfg.currentBlock, header);
        cfg.setCurrent(exit);
    }
    walkSwitch(s) {
        const cfg = this.scope.cfg;
        this.walkExpr(s.expression);
        const disc = this.norm.toExpr(s.expression);
        const head = cfg.currentBlock;
        const exit = cfg.newBlock();
        this.loops.push({ header: exit, exit });
        let prevEnd;
        let hasDefault = false;
        for (const clause of s.caseBlock.clauses) {
            const b = cfg.newBlock();
            cfg.addEdge(head, b);
            if (prevEnd)
                cfg.addEdge(prevEnd, b);
            cfg.setCurrent(b);
            const pred = ts.isCaseClause(clause) ? { kind: "binary", op: "===", left: disc, right: this.norm.toExpr(clause.expression) } : { kind: "literal", value: true };
            if (ts.isDefaultClause(clause))
                hasDefault = true;
            this.pathGuards.push({ predicate: pred, form: "if_return", span: this.span(clause), kind: "branch" });
            this.walkStatements(clause.statements);
            this.pathGuards.pop();
            prevEnd = cfg.terminated ? undefined : cfg.currentBlock;
        }
        if (prevEnd)
            cfg.addEdge(prevEnd, exit);
        if (!hasDefault)
            cfg.addEdge(head, exit);
        this.loops.pop();
        cfg.setCurrent(exit);
    }
    // ─────────── Expressions ───────────
    walkExpr(node) {
        this.visitExpr(node);
    }
    visitExpr(n) {
        if (isFunctionLike(n)) {
            const parent = n.parent;
            if (parent && ts.isCallExpression(parent) && parent.arguments.includes(n)) {
                // Function constructors (`Effect.fn(...)(fn)`, `Effect.fnUntraced(fn)`) define separate
                // methods rather than executing inline in the enclosing factory's CFG.
                if (isDeferredFnConstructorCall(parent))
                    return;
                this.walkCallback(n, parent);
            }
            return;
        }
        if (ts.isClassExpression(n))
            return;
        if (ts.isCallExpression(n)) {
            this.visitCall(n);
            return;
        }
        if (ts.isTaggedTemplateExpression(n)) {
            const ops = this.recognizeNode(n);
            ts.forEachChild(n.template, (c) => this.visitExpr(c));
            if (ops.length)
                this.handleOps(n, ops);
            return;
        }
        if (ts.isAwaitExpression(n)) {
            this.visitExpr(n.expression);
            this.emitAwait(n);
            return;
        }
        if (ts.isAsExpression(n) && n.type.kind === ts.SyntaxKind.AnyKeyword) {
            if (this.isStoreHandle(n.expression)) {
                this.state.handleEscapes.push({ file: this.file, line: lineCol(n).line, reason: `store handle cast to any: ${compactText(n, 80)}`, entities: "all" });
            }
        }
        if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
            this.visitExpr(n.left);
            const c = this.norm.toExpr(n.left);
            this.pathGuards.push({
                predicate: n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? c : negate(c),
                form: "if_return",
                span: this.span(n.left),
                kind: "branch",
            });
            this.visitExpr(n.right);
            this.pathGuards.pop();
            return;
        }
        if (ts.isConditionalExpression(n)) {
            this.visitExpr(n.condition);
            const c = this.norm.toExpr(n.condition);
            const span = this.span(n.condition);
            this.pathGuards.push({ predicate: c, form: "if_return", span, kind: "branch" });
            this.visitExpr(n.whenTrue);
            this.pathGuards.pop();
            this.pathGuards.push({ predicate: negate(c), form: "if_return", span, kind: "branch" });
            this.visitExpr(n.whenFalse);
            this.pathGuards.pop();
            return;
        }
        ts.forEachChild(n, (c) => this.visitExpr(c));
    }
    emitAwait(n) {
        this.emit({ kind: "await", span: this.span(n) });
        const cur = this.scope;
        if (cur.splitAtFirstAwait && !cur.splitDone) {
            cur.splitDone = true;
            const parent = this.allScopes.find((s) => s.fact.id === cur.fact.parentId);
            const { line, col } = lineCol(n);
            const sib = this.createScope(`${cur.fact.id}/post-await@${line}:${col}`, parent, DIALECT_DEFAULTS["sqlite.tx.post-await"], "sqlite.tx.post-await", n);
            this.scopeStack[this.scopeStack.length - 1] = sib;
            this.state.notes.add("Sync SQLite driver: async transaction callbacks are split at the first await (statements after it run outside the transaction).");
        }
    }
    walkCallback(fn, call) {
        const cfg = this.scope.cfg;
        const pre = cfg.currentBlock;
        const preTerminated = cfg.terminated;
        const cb = cfg.newBlock();
        if (!preTerminated)
            cfg.addEdge(pre, cb);
        cfg.setCurrent(cb);
        // Bind row params of array methods over many-reads (`rows.every(m => m.status === "paid")`).
        const callee = unwrapExpr(call.expression);
        if (ts.isPropertyAccessExpression(callee) && fn.parameters[0]) {
            const recv = unwrapExpr(callee.expression);
            if (ts.isIdentifier(recv)) {
                const decl = this.norm.declOf(recv);
                const row = decl ? this.norm.rows.get(decl) : undefined;
                if (row && row.many)
                    this.bindRow(fn.parameters[0].name, fn.parameters[0], { ...row, many: false });
            }
        }
        this.callbackDepth++;
        const saved = this.pathGuards.length;
        if (ts.isBlock(fn.body))
            this.walkStatements(fn.body.statements);
        else
            this.walkExpr(fn.body);
        this.pathGuards.length = saved;
        this.callbackDepth--;
        const end = cfg.terminated ? undefined : cfg.currentBlock;
        const join = cfg.newBlock();
        if (!preTerminated)
            cfg.addEdge(pre, join);
        if (end)
            cfg.addEdge(end, join);
        cfg.setCurrent(join);
        if (preTerminated)
            cfg.terminate();
    }
    visitCall(call) {
        if (this.consumedCalls.has(call))
            return;
        if (!isChainTop(call)) {
            ts.forEachChild(call, (c) => this.visitExpr(c));
            return;
        }
        const ops = this.recognize(call);
        const scopeOp = ops.find((o) => o.kind === "scope");
        if (scopeOp) {
            this.walkScope(call, scopeOp);
            this.handleOps(call, ops.filter((o) => o.kind !== "scope"));
            return;
        }
        if (ops.length) {
            // Walk argument sub-expressions (subqueries, payload expressions) but not query-builder lambdas.
            this.walkChainArgs(call);
            this.handleOps(call, ops);
            return;
        }
        // Generic call: walk children (callbacks inline), then apply helper summary effects.
        ts.forEachChild(call, (c) => this.visitExpr(c));
        this.applyHelperCall(call);
    }
    walkChainArgs(call) {
        const chain = flattenChain(call);
        const args = [...(chain.rootCall?.args ?? []), ...chain.links.flatMap((l) => l.args ?? [])];
        for (const a of args) {
            if (isFunctionLike(unwrapExpr(a)))
                continue;
            this.visitExpr(a);
        }
    }
    walkScope(call, op) {
        if (op.mode === "array") {
            const s = this.batchScopesByCall.get(call);
            if (s && s.pendingParent) {
                s.fact.parentId = this.scope.fact.id;
                s.pendingParent = false;
            }
            // Members inline in the array are recognized during this walk and routed to the batch scope.
            this.walkChainArgs(call);
            return;
        }
        // Interactive transaction callback.
        const cb = this.resolveCallback(op.body);
        for (const a of call.arguments)
            if (unwrapExpr(a) !== cb && a !== op.body)
                this.visitExpr(a);
        if (!cb)
            return;
        const { line, col } = lineCol(call);
        const parent = this.scope;
        const isSavepoint = parent.fact.atomicity === "tx" && parent.fact.span === "interactive_tx";
        const d = { atomicity: op.atomicity, isolation: op.isolation, writeConflict: op.writeConflict, span: op.span, note: op.label };
        const child = this.createScope(`${parent.fact.id}/tx@${line}:${col}`, parent, d, op.defaultsKey ?? op.label, call, isSavepoint ? { isSavepoint: true } : undefined);
        if (op.splitAtFirstAwait && cb.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword))
            child.splitAtFirstAwait = true;
        const txParam = cb.parameters[0];
        if (txParam)
            this.handleDecls.add(txParam);
        this.scopeStack.push(child);
        const savedDepth = this.callbackDepth;
        this.callbackDepth = 0;
        const savedGuards = this.pathGuards.length;
        if (ts.isBlock(cb.body))
            this.walkStatements(cb.body.statements);
        else
            this.walkExpr(cb.body);
        this.pathGuards.length = savedGuards;
        this.callbackDepth = savedDepth;
        this.scopeStack.pop();
        this.state.notes.add(`Transaction scopes: ${op.label}`);
    }
    resolveCallback(body) {
        const e = unwrapExpr(body);
        if (isInlineFunction(e))
            return e;
        // Unwrap Effect wrappers passed to `sql.withTransaction(Effect.gen(function* () { ... }))`.
        if (ts.isCallExpression(e) && e.arguments[0]) {
            const inner = unwrapExpr(e.arguments[0]);
            if (isInlineFunction(inner))
                return inner;
        }
        if (ts.isIdentifier(e)) {
            const r = resolveConstInitializer(this.checker, e);
            if (isInlineFunction(r))
                return r;
        }
        return undefined;
    }
    /** Effects of a call to an analyzed helper (2-hop summaries) or an unanalyzed call receiving a store handle. */
    applyHelperCall(call) {
        const name = calleeName(call) ?? "";
        const target = this.resolveTarget(call);
        if (!target) {
            const passesHandle = call.arguments.some((a) => this.isStoreHandle(a));
            if (AUTH_NAME_RE.test(name) || AUTH_NAME_RE.test(dottedName(call.expression) ?? "")) {
                if (!this.firstStoreOpSeen)
                    this.authCalls.push(dottedName(call.expression) ?? name);
                return;
            }
            if (passesHandle && !isBenignHandleCall(name) && !isReadOnlySqlExecute(call)) {
                this.state.handleEscapes.push({
                    file: this.file,
                    line: lineCol(call).line,
                    reason: `store handle passed to unanalyzed call ${compactText(call.expression, 80)}`,
                    entities: "all",
                });
            }
            this.maybeAssertGuard(call);
            return;
        }
        const s = analyzeFunction(this.state, target);
        if (!s)
            return;
        if (s.authCalls.length && !this.firstStoreOpSeen)
            this.authCalls.push(s.symbol);
        for (const e of s.readEntities)
            this.helperReadEntities.add(e);
        for (const e of s.writeEntities)
            this.helperWriteEntities.add(e);
        if (s.hasStoreEffects) {
            this.helperEffects = true;
            const id = this.nodeId("inv", call);
            const { scope, block } = this.emitAt(call, { kind: "invoke", id });
            const fact = {
                id,
                callee: s.handlerId,
                resolvedCallee: s.handlerId,
                callerScopeId: scope.fact.id,
                blockId: block,
                sharesScopeWithCaller: true,
                enqueue: "none",
                argFlow: this.argFlowFromArgs(call.arguments, s),
                span: this.span(call),
            };
            this.state.invokes.push(fact);
            this.ownInvokes.push(fact);
            this.firstStoreOpSeen = true;
        }
        // Externals performed by the helper run in the caller's scope.
        for (const ext of s.externals) {
            const id = `${this.nodeId("ext", call)}>${ext.id}`;
            const { scope, block } = this.emitAt(call, { kind: "external", id });
            const fact = { id, kind: ext.kind, effect: ext.effect, scopeId: scope.fact.id, blockId: block, label: `${s.symbol} → ${ext.label}`, span: this.span(call) };
            this.state.externals.push(fact);
            this.ownExternals.push(fact);
        }
        // Throw guards hold after the helper returns.
        if (isStatementLevel(call) && s.throwGuards.length) {
            for (const g of s.throwGuards) {
                const predicate = substituteParams(g.predicate, s, call, this.norm);
                if (predicate.kind === "literal" && predicate.value === true)
                    continue;
                this.pathGuards.push({ predicate, form: "if_throw", span: this.span(call), kind: "exit" });
            }
        }
    }
    /** `assert(c)`, `invariant(c, msg)`, `ok(c)` → `if_throw` guard on `c`. */
    maybeAssertGuard(call) {
        const name = calleeName(call);
        if (!name || !isStatementLevel(call) || !call.arguments[0])
            return;
        if (!/^(assert|invariant|ok|strictEqual|assertTrue|ensure)$/.test(name))
            return;
        const c = this.norm.toExpr(call.arguments[0]);
        this.markExistenceChecks(c);
        this.pathGuards.push({ predicate: c, form: "if_throw", span: this.span(call), kind: "exit" });
    }
    argFlowFromArgs(args, summary) {
        const out = [];
        const clientParams = new Set(this.entry?.clientParams ?? []);
        const flowOf = (paramIndex, paramName, value) => {
            const expr = this.norm.toExpr(value);
            const flow = { paramIndex, ...(paramName !== undefined ? { paramName } : {}) };
            if (expr.kind === "field" && expr.readId) {
                flow.originReadId = expr.readId;
                if (expr.path !== ROW_EXISTS)
                    flow.originField = expr.path;
            }
            else {
                const srcs = this.norm.sourcesOf(expr);
                const reads = srcs.filter((s) => s.kind === "read");
                if (reads.length === 1 && srcs.every((s) => s.kind === "read" || s.kind === "statement"))
                    flow.originReadId = reads[0].readId;
            }
            const srcs = this.norm.sourcesOf(expr);
            if (srcs.some((s) => s.kind === "param" && clientParams.has(s.name.split(".")[0])))
                flow.fromClientInput = true;
            return flow;
        };
        if (summary) {
            for (const b of summary.paramBindings) {
                const arg = args[b.index];
                if (!arg)
                    continue;
                if (b.path.length === 0) {
                    if (!this.isStoreHandle(arg))
                        out.push(flowOf(b.index, b.name, arg));
                    continue;
                }
                const obj = unwrapExpr(arg);
                if (ts.isObjectLiteralExpression(obj)) {
                    const prop = obj.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === b.path[0]);
                    if (prop && b.path.length === 1) {
                        const v = ts.isPropertyAssignment(prop) ? prop.initializer : prop.name;
                        if (!this.isStoreHandle(v))
                            out.push(flowOf(b.index, b.name, v));
                    }
                }
            }
            return out;
        }
        // Convex-style `(ref, { a, b })` or positional args.
        args.forEach((a, i) => {
            const e = unwrapExpr(a);
            if (ts.isObjectLiteralExpression(e)) {
                for (const p of e.properties) {
                    if (ts.isPropertyAssignment(p))
                        out.push(flowOf(0, p.name.getText().replace(/^["']|["']$/g, ""), p.initializer));
                    else if (ts.isShorthandPropertyAssignment(p))
                        out.push(flowOf(0, p.name.text, p.name));
                }
            }
            else if (!this.isStoreHandle(a)) {
                out.push(flowOf(i, undefined, a));
            }
        });
        return out;
    }
    // ─────────── Finish ───────────
    finish() {
        const hasOwn = this.ownReads.length + this.ownWrites.length + this.ownInvokes.length > 0;
        const emitScopes = hasOwn || this.ownExternals.length > 0 || !!this.entry;
        if (emitScopes) {
            for (const s of this.allScopes) {
                if (s.pendingParent)
                    s.fact.parentId = this.rootScope.fact.id;
                const blocks = s.cfg.build();
                this.state.scopes.push({ ...s.fact, entryBlock: s.cfg.entry, blocks });
            }
        }
        if (this.entry) {
            const authCalls = [...new Set([...(this.entry.declaredAuth ?? []), ...this.authCalls])];
            this.state.entrypointFacts.push({
                id: `ep:${this.handlerId}`,
                symbol: this.entry.symbol,
                file: this.file,
                exposure: this.entry.exposure,
                scopeId: this.rootScope.fact.id,
                authCalls,
                clientParams: [...this.entry.clientParams],
                span: this.span(this.fn),
            });
        }
        const readEntities = new Set([...this.ownReads.map((r) => r.entity), ...this.helperReadEntities]);
        const writeEntities = new Set([...this.ownWrites.map((w) => w.entity), ...this.helperWriteEntities]);
        const directAuth = this.authCalls.length > 0;
        return {
            handlerId: this.handlerId,
            file: this.file,
            symbol: this.symbol,
            rootScopeId: this.rootScope.fact.id,
            paramBindings: paramBindingsOf(this.fn),
            ownReads: this.ownReads.map((r) => r.id),
            ownWrites: this.ownWrites.map((w) => w.id),
            readEntities: [...readEntities].sort(),
            writeEntities: [...writeEntities].sort(),
            locks: this.ownReads.filter((r) => r.lockMode).map((r) => r.id),
            throwGuards: this.throwGuards.filter((g) => !(g.predicate.kind === "literal" && g.predicate.value === false)),
            authCalls: directAuth ? [...new Set(this.authCalls)] : [],
            externals: [...this.ownExternals],
            invokes: this.ownInvokes.map((i) => i.id),
            ...(this.returnsRow && !this.returnsRowConflict ? { returnsRow: this.returnsRow } : {}),
            returnProps: { ...this.returnProps },
            returnSources: canonicalizeSources(this.returnSources).filter((s) => s.kind !== "statement"),
            hasStoreEffects: hasOwn || this.helperEffects,
            hasOwnStoreEffects: hasOwn,
            convexCtx: this.convexCtx,
        };
    }
}
// ───────────────────────────── Statement helpers ─────────────────────────────
function unwrapAwaitExpr(node) {
    let e = unwrapExpr(node);
    for (;;) {
        if (ts.isAwaitExpression(e)) {
            e = unwrapExpr(e.expression);
            continue;
        }
        if (ts.isYieldExpression(e) && e.expression) {
            e = unwrapExpr(e.expression);
            continue;
        }
        // Effect `.pipe(Effect.orDie)` / `.pipe(Effect.mapError(...))` preserves the underlying SQL op.
        if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(unwrapExpr(e.expression)) && unwrapExpr(e.expression).name.text === "pipe") {
            e = unwrapExpr(unwrapExpr(e.expression).expression);
            continue;
        }
        break;
    }
    return e;
}
/** Whether a statement always exits (and how). */
function exitKind(s) {
    if (ts.isThrowStatement(s))
        return "throw";
    if (ts.isReturnStatement(s))
        return "return";
    if (ts.isContinueStatement(s))
        return "continue";
    if (ts.isBreakStatement(s))
        return "break";
    if (ts.isBlock(s)) {
        for (const st of s.statements) {
            const k = exitKind(st);
            if (k)
                return k;
        }
        return undefined;
    }
    if (ts.isIfStatement(s) && s.elseStatement) {
        const a = exitKind(s.thenStatement);
        const b = exitKind(s.elseStatement);
        if (a && b)
            return a === "throw" || b === "throw" ? (a === "throw" && b === "throw" ? "throw" : "return") : a;
    }
    if (ts.isTryStatement(s)) {
        const t = exitKind(s.tryBlock);
        if (t && (!s.catchClause || exitKind(s.catchClause.block)))
            return t;
    }
    if (ts.isExpressionStatement(s)) {
        // `process.exit()`, `redirect()`/`notFound()` (Next.js), `error()` (SvelteKit) never return.
        const e = unwrapExpr(s.expression);
        const call = ts.isAwaitExpression(e) ? unwrapExpr(e.expression) : e;
        if (ts.isCallExpression(call) && /^(redirect|notFound|permanentRedirect|unauthorized|forbidden)$/.test(calleeName(call) ?? ""))
            return "throw";
    }
    return undefined;
}
function exitForm(k) {
    if (k === "throw")
        return "if_throw";
    if (k === "return")
        return "if_return";
    return "filter_skip";
}
function returnOk(expr) {
    if (!expr)
        return true;
    const e = unwrapExpr(expr);
    const obj = ts.isObjectLiteralExpression(e) ? e : undefined;
    if (obj) {
        for (const p of obj.properties) {
            if (!ts.isPropertyAssignment(p))
                continue;
            const k = p.name.getText();
            const v = unwrapExpr(p.initializer);
            if ((k === "ok" || k === "success") && v.kind === ts.SyntaxKind.FalseKeyword)
                return false;
            if (k === "error" && !(v.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(v) && v.text === "undefined")))
                return false;
        }
    }
    const text = compactText(e, 200);
    if (/status\s*:\s*[45]\d\d|,\s*[45]\d\d\s*\)\s*$/.test(text) && /Response|json|status/.test(text))
        return false;
    return true;
}
function isStatementLevel(call) {
    let node = call;
    let parent = node.parent;
    while (parent && (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent))) {
        node = parent;
        parent = parent.parent;
    }
    return !!parent && (ts.isExpressionStatement(parent) || ts.isVariableDeclaration(parent));
}
function isBenignHandleCall(name) {
    return /^(log|info|warn|error|debug|trace|console|JSON|stringify|String|Number|Boolean|push|set|get|has|resolve|all|allSettled|race|then|catch|finally|waitUntil|drizzle|createClient|createServerClient|createBrowserClient|PrismaClient|Kysely|knex|convexTest|dbOrTx)$/i.test(name) || /^(drizzle|prisma|kysely|supabase|typeorm|mikroorm)Adapter$/i.test(name);
}
/** True for function-factory calls whose function arg defines a deferred method rather than running inline. */
function isDeferredFnConstructorCall(call) {
    const expr = unwrapExpr(call.expression);
    if (ts.isCallExpression(expr)) {
        // Curried form: `Effect.fn("name")(function* (...) { ... })`
        const inner = dottedName(expr.expression) ?? calleeName(expr) ?? "";
        if (/(^|\.)(fn|fnUntraced|fnRegular)$/.test(inner))
            return true;
    }
    const name = dottedName(expr) ?? calleeName(call) ?? "";
    return /(^|\.)(fn|fnUntraced|fnRegular|provideServiceEffect|effect|scoped)$/.test(name);
}
/** True for read-only Kysely `sql\`SELECT ...\`.execute(db)` calls that cannot mutate any table. */
function isReadOnlySqlExecute(call) {
    const callee = unwrapExpr(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "execute")
        return false;
    const recv = unwrapExpr(callee.expression);
    if (!ts.isTaggedTemplateExpression(recv))
        return false;
    const text = ts.isNoSubstitutionTemplateLiteral(recv.template) ? recv.template.text : recv.template.head.text;
    return /^\s*(SELECT|WITH\b[\s\S]*?\bSELECT|EXPLAIN|SHOW)\b/i.test(text) && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE)\b/i.test(text);
}
/** Polarity of an ack check: `"fail"` = branch taken when nothing matched. */
function ackPolarity(cond, isAckRef) {
    const e = unwrapExpr(cond);
    if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.ExclamationToken) {
        const inner = ackPolarity(e.operand, isAckRef);
        return inner === "success" ? "fail" : inner === "fail" ? "success" : undefined;
    }
    if (ts.isBinaryExpression(e)) {
        const k = e.operatorToken.kind;
        const S = ts.SyntaxKind;
        if (k === S.AmpersandAmpersandToken || k === S.BarBarToken) {
            return ackPolarity(e.left, isAckRef) ?? ackPolarity(e.right, isAckRef);
        }
        const lAck = isAckRef(e.left);
        const rAck = !lAck && isAckRef(e.right);
        if (!lAck && !rAck)
            return undefined;
        const other = unwrapExpr(lAck ? e.right : e.left);
        const zeroish = (ts.isNumericLiteral(other) && Number(other.text) === 0) ||
            (ts.isBigIntLiteral(other) && other.text === "0n") ||
            other.kind === S.NullKeyword ||
            (ts.isIdentifier(other) && other.text === "undefined");
        const one = ts.isNumericLiteral(other) && Number(other.text) === 1;
        if (zeroish) {
            if (k === S.EqualsEqualsEqualsToken || k === S.EqualsEqualsToken || (lAck && k === S.LessThanEqualsToken))
                return "fail";
            if (k === S.ExclamationEqualsEqualsToken || k === S.ExclamationEqualsToken || (lAck && k === S.GreaterThanToken) || (rAck && k === S.LessThanToken))
                return "success";
        }
        if (one) {
            if ((lAck && k === S.LessThanToken) || (rAck && k === S.GreaterThanToken))
                return "fail";
            if ((lAck && k === S.GreaterThanEqualsToken) || k === S.EqualsEqualsEqualsToken)
                return "success";
            if (k === S.ExclamationEqualsEqualsToken)
                return "fail";
        }
        return undefined;
    }
    if (isAckRef(e))
        return "success";
    return undefined;
}
//# sourceMappingURL=analyze.js.map