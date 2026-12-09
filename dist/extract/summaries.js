/**
 * 2-hop local helper summaries (reads, writes, guards, auth calls, invokes, locks, externals),
 * 1-hop cross-scope provenance (`runQuery` → `action` → `runMutation` arg flow), and
 * ParamRef → caller-read tracing.
 */
import ts from "typescript";
import { isFunctionLike, unwrapExpr } from "./ast.js";
import { canonicalizeSources, mapExpr } from "./values.js";
export const EMPTY_SUMMARY_FIELDS = {
    ownReads: [],
    ownWrites: [],
    readEntities: [],
    writeEntities: [],
    locks: [],
    throwGuards: [],
    authCalls: [],
    externals: [],
    invokes: [],
    returnProps: {},
    returnSources: [],
    hasStoreEffects: false,
    hasOwnStoreEffects: false,
};
/** Resolves a call to a function-like declaration with a body inside the analyzed files. */
export function resolveCallTarget(checker, call, isAnalyzedFile) {
    const callee = unwrapExpr(call.expression);
    let target = callee;
    if (ts.isPropertyAccessExpression(callee))
        target = callee.name;
    let sym;
    try {
        sym = checker.getSymbolAtLocation(target);
        if (sym && sym.flags & ts.SymbolFlags.Alias)
            sym = checker.getAliasedSymbol(sym);
    }
    catch {
        return undefined;
    }
    const decls = [];
    if (sym?.valueDeclaration)
        decls.push(sym.valueDeclaration);
    for (const d of sym?.declarations ?? [])
        if (!decls.includes(d))
            decls.push(d);
    if (decls.length === 0)
        return undefined;
    let fn;
    for (const decl of decls) {
        if (isFunctionLike(decl) && decl.body) {
            fn = decl;
            break;
        }
        if ((ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl) || ts.isPropertyAssignment(decl)) && decl.initializer) {
            const init = unwrapExpr(decl.initializer);
            if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && init.body) {
                fn = init;
                break;
            }
        }
    }
    if (!fn || !isAnalyzedFile(fn.getSourceFile()))
        return undefined;
    return fn;
}
/** Parameter bindings of a function (identifier params and destructured object params). */
export function paramBindingsOf(fn) {
    const out = [];
    fn.parameters.forEach((p, index) => {
        if (ts.isIdentifier(p.name)) {
            out.push({ name: p.name.text, index, path: [] });
            return;
        }
        const visit = (pattern, path) => {
            if (ts.isIdentifier(pattern)) {
                out.push({ name: path.join("."), index, path });
                return;
            }
            if (ts.isObjectBindingPattern(pattern)) {
                for (const el of pattern.elements) {
                    const key = el.propertyName ? el.propertyName.getText().replace(/^["']|["']$/g, "") : el.name.text;
                    if (ts.isIdentifier(el.name))
                        out.push({ name: [...path, key].join("."), index, path: [...path, key] });
                    else
                        visit(el.name, [...path, key]);
                }
            }
            if (ts.isArrayBindingPattern(pattern)) {
                pattern.elements.forEach((el, i) => {
                    if (ts.isBindingElement(el))
                        visit(el.name, [...path, String(i)]);
                });
            }
        };
        visit(p.name, []);
    });
    return out;
}
/** Registers a function's params (and destructured bindings) in a normalizer's param table. */
export function registerParams(fn, normalizer) {
    fn.parameters.forEach((p) => {
        if (ts.isIdentifier(p.name)) {
            normalizer.params.set(p, p.name.text);
            return;
        }
        const visit = (pattern, path) => {
            if (ts.isObjectBindingPattern(pattern)) {
                for (const el of pattern.elements) {
                    const key = el.propertyName ? el.propertyName.getText().replace(/^["']|["']$/g, "") : el.name.text;
                    if (ts.isIdentifier(el.name))
                        normalizer.params.set(el, [...path, key].join("."));
                    else
                        visit(el.name, [...path, key]);
                }
            }
            else if (ts.isArrayBindingPattern(pattern)) {
                pattern.elements.forEach((el, i) => {
                    if (!ts.isBindingElement(el))
                        return;
                    if (ts.isIdentifier(el.name))
                        normalizer.params.set(el, [...path, String(i)].join("."));
                    else
                        visit(el.name, [...path, String(i)]);
                });
            }
        };
        visit(p.name, []);
    });
}
function bindingFor(name, bindings) {
    let best;
    for (const b of bindings) {
        if (name === b.name || name.startsWith(`${b.name}.`)) {
            if (!best || b.name.length > best.name.length)
                best = b;
        }
    }
    if (!best)
        return undefined;
    const rest = name === best.name ? [] : name.slice(best.name.length + 1).split(".");
    return { binding: best, rest };
}
/**
 * Substitutes a helper's `param` expressions with the caller's argument expressions
 * (normalized in the caller's environment).
 */
export function substituteParams(expr, summary, call, caller) {
    return mapExpr(expr, (e) => {
        if (e.kind !== "param")
            return e;
        const hit = bindingFor(e.name, summary.paramBindings);
        if (!hit)
            return e;
        const arg = call.arguments[hit.binding.index];
        if (!arg)
            return { kind: "absent" };
        return caller.pathFrom(arg, [...hit.binding.path, ...hit.rest]);
    });
}
/** Substitutes `param` sources of a helper's return provenance with the caller's argument taint. */
export function substituteSources(sources, summary, call, caller) {
    const out = [];
    for (const s of sources) {
        if (s.kind !== "param" || s.name.startsWith("$")) {
            out.push(s);
            continue;
        }
        const hit = bindingFor(s.name, summary.paramBindings);
        if (!hit) {
            out.push(s);
            continue;
        }
        const arg = call.arguments[hit.binding.index];
        if (!arg)
            continue;
        out.push(...caller.sourcesOf(caller.pathFrom(arg, [...hit.binding.path, ...hit.rest])));
    }
    return out;
}
/**
 * Post-pass: a helper's `ParamRef` that every resolved caller passes from a read is traced to
 * those caller `ReadId`s (`param` sources gain `originReadId`, and the `read` source is added).
 * Unresolved or mixed provenance keeps the plain ParamRef (provenance cutoff is decided in analysis).
 */
export function traceParamOrigins(writes, invokes, summariesByHandler) {
    // handlerId → paramRoot → origin read ids (undefined entry = some caller not from a read)
    const origins = new Map();
    for (const inv of invokes) {
        if (!inv.resolvedCallee)
            continue;
        const summary = summariesByHandler.get(inv.resolvedCallee);
        if (!summary)
            continue;
        let byParam = origins.get(inv.resolvedCallee);
        if (!byParam)
            origins.set(inv.resolvedCallee, (byParam = new Map()));
        for (const b of summary.paramBindings) {
            const flow = inv.argFlow.find((f) => (f.paramName !== undefined ? f.paramName === b.name || f.paramName === b.path.join(".") : f.paramIndex === b.index));
            const prev = byParam.get(b.name);
            if (prev === null)
                continue;
            if (!flow || !flow.originReadId) {
                byParam.set(b.name, null);
                continue;
            }
            byParam.set(b.name, new Set([...(prev ?? []), flow.originReadId]));
        }
    }
    for (const w of writes) {
        const handlerOrigins = origins.get(w.handler);
        if (!handlerOrigins)
            continue;
        for (const g of w.guards) {
            const next = [];
            for (const s of g.sources) {
                if (s.kind !== "param" || s.originReadId) {
                    next.push(s);
                    continue;
                }
                const root = [...handlerOrigins.keys()].filter((k) => s.name === k || s.name.startsWith(`${k}.`)).sort((a, b) => b.length - a.length)[0];
                const ids = root ? handlerOrigins.get(root) : undefined;
                if (!ids || ids.size === 0) {
                    next.push(s);
                    continue;
                }
                for (const id of [...ids].sort()) {
                    next.push({ kind: "param", name: s.name, originReadId: id });
                    next.push({ kind: "read", readId: id });
                }
            }
            g.sources = canonicalizeSources(next);
        }
    }
}
//# sourceMappingURL=summaries.js.map