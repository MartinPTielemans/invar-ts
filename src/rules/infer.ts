/**
 * `invar infer [--write]`: schema (`enumFields`, uniqueness) + observed-writes synthesis of a draft
 * `invar.rules.ts`, with a proof tier per inferred lifecycle edge.
 */

import type { FactsIR, FieldPath } from "../ir/facts.js";
import type { ProofTier, UngovernedLifecycle } from "../ir/derived.js";
import type { RulesSpec } from "../ir/rules.js";
import { weakestProofTier } from "../ir/derived.js";
import { classifyFacts, isOwnerField, type ClassifierResult } from "../analysis/classifier.js";
import { createFieldWrites, updateFieldWrites, writesPath } from "../analysis/context.js";
import { fromSet, matchField } from "../prove/finite.js";

export interface InferredEdge {
  readonly from: string;
  readonly to: string;
  readonly tier: ProofTier;
  readonly writers: readonly string[];
}

export interface InferredLifecycle {
  readonly entity: string;
  readonly field: FieldPath;
  readonly states: readonly string[];
  readonly initial: readonly string[];
  readonly edges: readonly InferredEdge[];
  /** Writers that set the field from any state (no source guard) — excluded from `moves`. */
  readonly wildcardWriters: readonly { readonly handler: string; readonly to: string }[];
  /** Writers whose new value is not a literal. */
  readonly opaqueWriters: readonly string[];
  readonly writerCount: number;
  readonly governed: boolean;
}

export interface InferredEntity {
  readonly entity: string;
  readonly lifecycles: readonly InferredLifecycle[];
  readonly frozen: readonly FieldPath[];
  readonly unique: readonly { readonly fields: readonly FieldPath[]; readonly name?: string; readonly partial: boolean }[];
  readonly scopedBy?: FieldPath;
}

export interface InferredRules {
  readonly entities: readonly InferredEntity[];
  readonly ungoverned: readonly UngovernedLifecycle[];
}

export function inferRules(facts: FactsIR, analysis?: ClassifierResult, rules?: RulesSpec): InferredRules {
  const result = analysis ?? classifyFacts(facts);
  const idx = result.index;
  const entities: InferredEntity[] = [];
  const ungoverned: UngovernedLifecycle[] = [];

  for (const [name, schema] of Object.entries(facts.entities).sort(([a], [b]) => a.localeCompare(b))) {
    const writers = idx.writersByEntity.get(name) ?? [];
    const lifecycles: InferredLifecycle[] = [];
    for (const [field, domain] of Object.entries(schema.enumFields).sort(([a], [b]) => a.localeCompare(b))) {
      const fieldWriters = writers.filter((w) => w.op !== "delete" && writesPath(w, field));
      if (fieldWriters.length === 0) continue;
      const match = matchField(field, (e) => e.entity ?? (e.readId ? idx.reads.get(e.readId)?.entity : undefined) ?? name, name);
      const initial = new Set<string>();
      const edgeMap = new Map<string, { from: string; to: string; tiers: ProofTier[]; writers: Set<string> }>();
      const wildcard: { handler: string; to: string }[] = [];
      const opaque: string[] = [];
      for (const w of fieldWriters) {
        const c = createFieldWrites(w).find((f) => f.path === field);
        if (c) {
          if (c.value.kind === "literal") initial.add(String(c.value.value));
          else opaque.push(w.handler);
        }
        const u = updateFieldWrites(w).find((f) => f.path === field);
        if (!u) continue;
        if (u.value.kind !== "literal") {
          opaque.push(w.handler);
          continue;
        }
        const to = String(u.value.value);
        const wa = result.writes.get(w.id)!;
        const preds = (pred: (cls: string) => boolean) => wa.guards.filter((g) => pred(g.classification)).map((g) => w.guards[g.guardIndex].predicate);
        const fromB = fromSet(preds(() => true), match, domain);
        if (fromB.size === domain.length) {
          wildcard.push({ handler: w.handler, to });
          continue;
        }
        const fromAtomic = fromSet(preds((c) => c === "atomic"), match, domain);
        const fromA = fromSet(preds((c) => c === "atomic" || c === "stable"), match, domain);
        const constrained = (s: Set<string>) => s.size < domain.length;
        for (const from of fromB) {
          if (from === to) continue;
          const tier: ProofTier = wa.provenanceCapped
            ? "SEQUENTIAL"
            : constrained(fromAtomic) && fromAtomic.has(from)
              ? "PROVEN"
              : constrained(fromA) && fromA.has(from)
                ? "PROVEN"
                : "SEQUENTIAL";
          const key = `${from}>${to}`;
          const e = edgeMap.get(key) ?? { from, to, tiers: [], writers: new Set<string>() };
          e.tiers.push(tier);
          e.writers.add(w.handler);
          edgeMap.set(key, e);
        }
      }
      const edges: InferredEdge[] = [...edgeMap.values()]
        .map((e) => ({ from: e.from, to: e.to, tier: weakestProofTier(e.tiers), writers: [...e.writers].sort() }))
        .sort((a, b) => domain.indexOf(a.from) - domain.indexOf(b.from) || domain.indexOf(a.to) - domain.indexOf(b.to));
      const hasUpdateWriter = fieldWriters.some((w) => updateFieldWrites(w).some((f) => f.path === field));
      if (!hasUpdateWriter && edges.length === 0 && wildcard.length === 0) continue;
      const governed = (rules?.entities[name]?.lifecycles ?? []).some((l) => l.field === field);
      const lc: InferredLifecycle = {
        entity: name,
        field,
        states: [...domain],
        initial: [...initial].sort(),
        edges,
        wildcardWriters: wildcard,
        opaqueWriters: [...new Set(opaque)],
        writerCount: fieldWriters.length,
        governed,
      };
      lifecycles.push(lc);
      if (!governed) {
        ungoverned.push({
          entity: name,
          field,
          states: [...domain],
          writerCount: fieldWriters.length,
          edges: [
            ...edges.map((e) => ({ from: e.from, to: e.to, tier: e.tier })),
            ...wildcard.map((w) => ({ from: "*", to: w.to, tier: "UNCHECKED" as ProofTier })),
          ],
        });
      }
    }

    // Frozen candidates: set on create, never written by updates.
    const created = new Set(writers.flatMap((w) => createFieldWrites(w).map((f) => f.path)));
    const frozen = result.mutable.allMutable.has(name)
      ? []
      : [...created].filter((f) => f !== "*" && !f.includes("*") && !schema.identity.includes(f) && !result.mutable.isMutable(name, f) && !schema.enumFields[f]).sort();

    const unique = schema.uniqueness
      .filter((u) => u.enforced === "constraint" && !(u.fields.length === schema.identity.length && u.fields.every((f) => schema.identity.includes(f))))
      .map((u) => ({ fields: [...u.fields], ...(u.name ? { name: u.name } : {}), partial: u.partialWhere !== undefined }));

    const configured = result.ownerFields.get(name);
    const ownerCandidates = [...new Set([...created, ...schema.references.map((r) => r.field)])].filter((f) => isOwnerField(f, configured)).sort();
    const scopedBy = ownerCandidates[0];

    if (lifecycles.length || frozen.length || unique.length || scopedBy) {
      entities.push({ entity: name, lifecycles, frozen, unique, ...(scopedBy ? { scopedBy } : {}) });
    }
  }
  return { entities, ungoverned };
}

const q = (s: string) => JSON.stringify(s);
const ident = (s: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(s) ? s : q(s));

export interface RenderOptions {
  /** Module specifier for the DSL import (default `"invar-ts"`). */
  readonly importFrom?: string;
  /** Include lifecycles that are already governed by an existing rules file. */
  readonly includeGoverned?: boolean;
}

/** Renders a ready-to-paste `invar.rules.ts`. */
export function renderInferredRulesTs(inferred: InferredRules, opts: RenderOptions = {}): string {
  const used = new Set<string>(["defineRules", "entity"]);
  const blocks: string[] = [];
  for (const e of inferred.entities) {
    const items: string[] = [];
    for (const l of e.lifecycles) {
      if (l.governed && !opts.includeGoverned) continue;
      used.add("lifecycle");
      const byFrom = new Map<string, InferredEdge[]>();
      for (const edge of l.edges) byFrom.set(edge.from, [...(byFrom.get(edge.from) ?? []), edge]);
      const moveLines = [...byFrom].map(([from, edges]) => {
        const tos = edges.map((x) => q(x.to)).join(", ");
        const notes = edges.map((x) => `${x.to}: ${x.tier} (${x.writers.join(", ")})`).join("; ");
        return `        ${ident(from)}: [${tos}], // ${notes}`;
      });
      const lines = [
        `    lifecycle({`,
        `      field: ${q(l.field)},`,
        `      states: [${l.states.map(q).join(", ")}],`,
        `      initial: [${l.initial.map(q).join(", ")}],${l.initial.length === 0 ? " // TODO: no literal create value observed" : ""}`,
        `      moves: {`,
        ...moveLines,
        `      },`,
        ...l.wildcardWriters.map((w) => `      // TODO wildcard writer ${w.handler} sets ${q(w.to)} from any state (UNCHECKED) — add a source-state guard`),
        ...l.opaqueWriters.map((h) => `      // TODO ${h} writes ${l.field} from a non-literal value (OPAQUE)`),
        `    }),`,
      ];
      items.push(lines.join("\n"));
    }
    if (e.frozen.length) {
      used.add("frozen");
      items.push(`    frozen([${e.frozen.map(q).join(", ")}]), // never written after create`);
    }
    for (const u of e.unique) {
      used.add("unique");
      items.push(`    unique([${u.fields.map(q).join(", ")}]),${u.partial ? " // TODO: partial constraint — add { where }" : ""} // schema: ${u.name ?? "constraint"}`);
    }
    if (e.scopedBy) {
      used.add("scoped");
      items.push(`    scoped({ by: ${q(e.scopedBy)} }),`);
    }
    if (items.length === 0) continue;
    blocks.push(`  entity(${q(e.entity)},\n${items.join("\n")}\n  ),`);
  }
  const order = ["defineRules", "entity", "lifecycle", "row", "frozen", "unique", "scoped", "audit"].filter((n) => used.has(n));
  return [
    `// Generated by \`invar infer\`. Review every edge: tiers show how each observed transition is guarded today.`,
    `// PROVEN = atomic / interference-free guard; SEQUENTIAL = holds only without concurrency; UNCHECKED = unguarded.`,
    `import { ${order.join(", ")} } from ${q(opts.importFrom ?? "invar-ts")};`,
    ``,
    `export default defineRules(`,
    ...blocks,
    `);`,
    ``,
  ].join("\n");
}
