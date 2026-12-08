import * as ts from "typescript";
import { generateCounterexampleTest, type TestRunner } from "../src/codegen.js";
import { WasmZ3Backend } from "../src/solver.js";
import { verifyFlowSourceWithBackend, type DecodedSnapshot, type FlowVerificationReport, type InvariantResult } from "../src/verifier.js";

interface PlaygroundExample {
  id: string;
  label: string;
  fileName: string;
  story?: string;
  code: string;
  fixId?: string;
}

declare const __PLAYGROUND_EXAMPLES__: PlaygroundExample[];

const EXAMPLES: PlaygroundExample[] = __PLAYGROUND_EXAMPLES__;

const PRESET_LABELS: Record<string, string> = {
  "medusa-race-buggy": "Payment Race · Buggy",
  "medusa-race-fixed": "Payment Race · Fixed",
  "medusa-ledger": "Payment Ledger",
  "bullmq-lease": "BullMQ Job Lease",
  "auth-strategy-audit": "Auth Strategy",
};

const backend = new WasmZ3Backend();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const editor = $<HTMLTextAreaElement>("editor");
const hlEl = $<HTMLElement>("hl");
const gutterEl = $<HTMLDivElement>("gutter");
const cursorPosEl = $<HTMLSpanElement>("cursor-pos");
const presetsEl = $<HTMLDivElement>("presets");
const fileLabelEl = $<HTMLSpanElement>("file-label");
const verifyBtn = $<HTMLButtonElement>("verify-btn");
const verifyKbdEl = $<HTMLElement>("verify-kbd");
const kSelect = $<HTMLSelectElement>("k-select");
const z3StatusEl = $<HTMLParagraphElement>("z3-status");
const z3StatusTextEl = $<HTMLSpanElement>("z3-status-text");
const resultsEl = $<HTMLDivElement>("results");
const timingLabelEl = $<HTMLSpanElement>("timing-label");
const tabProofBtn = $<HTMLButtonElement>("tab-proof");
const tabTestBtn = $<HTMLButtonElement>("tab-test");
const shareBtn = $<HTMLButtonElement>("share-btn");
const installBtn = $<HTMLButtonElement>("install-btn");
const installHintEl = $<HTMLSpanElement>("install-hint");

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
verifyKbdEl.textContent = IS_MAC ? "⌘↵" : "Ctrl↵";
verifyBtn.title = `Verify with Z3 (${IS_MAC ? "⌘" : "Ctrl"}+Enter)`;

const INDENT = "  ";

let currentExample: PlaygroundExample | null = EXAMPLES[0];
let activeTab: "proof" | "test" = "proof";
let testRunner: TestRunner = "vitest";
let lastReports: FlowVerificationReport[] = [];
let lastError: string | null = null;
let solving = false;
const presetOutcome = new Map<string, "proven" | "violated">();

type Scalar = string | number | boolean;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function currentFileName(): string {
  return currentExample?.fileName ?? "custom.flow.ts";
}

/* ================================================================ syntax highlighting */

const K = ts.SyntaxKind;
const LITERAL_KEYWORDS = new Set<ts.SyntaxKind>([K.TrueKeyword, K.FalseKeyword, K.NullKeyword]);
const REGEX_PRECEDERS = new Set<ts.SyntaxKind>([
  K.Identifier,
  K.NumericLiteral,
  K.BigIntLiteral,
  K.StringLiteral,
  K.CloseParenToken,
  K.CloseBracketToken,
  K.CloseBraceToken,
  K.ThisKeyword,
  K.TrueKeyword,
  K.FalseKeyword,
  K.NullKeyword,
  K.NoSubstitutionTemplateLiteral,
  K.TemplateTail,
  K.PlusPlusToken,
  K.MinusMinusToken,
]);

interface Tok {
  kind: ts.SyntaxKind;
  text: string;
}

function isTrivia(kind: ts.SyntaxKind): boolean {
  return (
    kind === K.WhitespaceTrivia ||
    kind === K.NewLineTrivia ||
    kind === K.SingleLineCommentTrivia ||
    kind === K.MultiLineCommentTrivia ||
    kind === K.ShebangTrivia ||
    kind === K.ConflictMarkerTrivia
  );
}

function tokenize(src: string): Tok[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, src);
  const toks: Tok[] = [];
  const templateDepths: number[] = [];
  let braceDepth = 0;
  let prevSig: ts.SyntaxKind = K.Unknown;
  let guard = 0;
  for (;;) {
    let kind = scanner.scan();
    if (kind === K.EndOfFileToken || guard++ > 200_000) break;
    if (kind === K.CloseBraceToken && templateDepths.length && templateDepths[templateDepths.length - 1] === braceDepth) {
      kind = scanner.reScanTemplateToken(false);
      if (kind === K.TemplateTail) templateDepths.pop();
    } else if (kind === K.OpenBraceToken) {
      braceDepth++;
    } else if (kind === K.CloseBraceToken) {
      braceDepth--;
    } else if ((kind === K.SlashToken || kind === K.SlashEqualsToken) && !REGEX_PRECEDERS.has(prevSig)) {
      kind = scanner.reScanSlashToken();
    }
    if (kind === K.TemplateHead) templateDepths.push(braceDepth);
    toks.push({ kind, text: scanner.getTokenText() });
    if (!isTrivia(kind)) prevSig = kind;
  }
  // Anything the scanner refused to consume (shouldn't happen) is emitted verbatim.
  const consumed = toks.reduce((n, t) => n + t.text.length, 0);
  if (consumed < src.length) toks.push({ kind: K.Unknown, text: src.slice(consumed) });
  return toks;
}

function classify(toks: Tok[], i: number, prev: Tok | undefined, next: Tok | undefined): string {
  const { kind, text } = toks[i];
  if (kind === K.SingleLineCommentTrivia || kind === K.MultiLineCommentTrivia || kind === K.ShebangTrivia) return "t-com";
  if (
    kind === K.StringLiteral ||
    kind === K.NoSubstitutionTemplateLiteral ||
    kind === K.TemplateHead ||
    kind === K.TemplateMiddle ||
    kind === K.TemplateTail ||
    kind === K.RegularExpressionLiteral
  )
    return "t-str";
  if (kind === K.NumericLiteral || kind === K.BigIntLiteral) return "t-num";

  const isWord = kind === K.Identifier || kind === K.PrivateIdentifier || (kind >= K.FirstKeyword && kind <= K.LastKeyword);
  if (isWord) {
    const afterDot = prev?.kind === K.DotToken || prev?.kind === K.QuestionDotToken;
    const isKey =
      next?.kind === K.ColonToken && (prev?.kind === K.OpenBraceToken || prev?.kind === K.CommaToken);
    if (afterDot) return next?.kind === K.OpenParenToken ? "t-fn" : "t-pr";
    if (isKey) return "t-pr";
    if (LITERAL_KEYWORDS.has(kind) || (kind === K.Identifier && text === "undefined")) return "t-lit";
    if (kind !== K.Identifier && kind !== K.PrivateIdentifier) return "t-kw";
    if (next?.kind === K.OpenParenToken) return "t-fn";
    if (/^[A-Z]/.test(text)) return "t-ty";
    return "";
  }
  if (kind >= K.FirstPunctuation && kind <= K.LastPunctuation) return "t-pu";
  return "";
}

function highlight(src: string): string {
  const toks = tokenize(src);
  const sigIdx: number[] = [];
  toks.forEach((t, i) => {
    if (!isTrivia(t.kind)) sigIdx.push(i);
  });
  const prevOf = new Map<number, Tok | undefined>();
  const nextOf = new Map<number, Tok | undefined>();
  sigIdx.forEach((ti, j) => {
    prevOf.set(ti, j > 0 ? toks[sigIdx[j - 1]] : undefined);
    nextOf.set(ti, j < sigIdx.length - 1 ? toks[sigIdx[j + 1]] : undefined);
  });
  let out = "";
  toks.forEach((t, i) => {
    const cls = classify(toks, i, prevOf.get(i), nextOf.get(i));
    out += cls ? `<span class="${cls}">${esc(t.text)}</span>` : esc(t.text);
  });
  return out;
}

/* ================================================================ editor */

let gutterLines = 0;
let currentLine = 1;

function renderGutter() {
  const lines = editor.value.split("\n").length;
  if (lines !== gutterLines) {
    gutterLines = lines;
    let out = "";
    for (let i = 1; i <= lines; i++) out += `<span>${i}</span>`;
    gutterEl.innerHTML = out;
    currentLine = 0;
  }
}

function renderHighlight() {
  // A trailing newline needs a visible character so the final empty line keeps its height.
  hlEl.innerHTML = highlight(editor.value) + (editor.value.endsWith("\n") ? " " : "");
}

function syncScroll() {
  const x = editor.scrollLeft;
  const y = editor.scrollTop;
  hlEl.style.transform = `translate(${-x}px, ${-y}px)`;
  gutterEl.style.transform = `translateY(${-y}px)`;
}

function syncCursor() {
  const before = editor.value.slice(0, editor.selectionStart);
  const line = before.split("\n").length;
  const col = before.length - before.lastIndexOf("\n");
  const sel = Math.abs(editor.selectionEnd - editor.selectionStart);
  cursorPosEl.textContent = `Ln ${line}, Col ${col}${sel ? ` · ${sel} sel` : ""}`;
  if (line !== currentLine) {
    gutterEl.children[currentLine - 1]?.classList.remove("cur");
    gutterEl.children[line - 1]?.classList.add("cur");
    currentLine = line;
  }
}

function syncModified() {
  const modified = currentExample !== null && editor.value !== currentExample.code;
  fileLabelEl.classList.toggle("modified", modified);
}

function refreshEditor() {
  renderGutter();
  renderHighlight();
  syncScroll();
  syncCursor();
  syncModified();
}

function setEditorValue(code: string) {
  editor.value = code;
  editor.scrollTop = 0;
  editor.scrollLeft = 0;
  editor.setSelectionRange(0, 0);
  refreshEditor();
}

/** Insert text at the selection while keeping native undo history when possible. */
function insertText(text: string) {
  editor.focus();
  if (!document.execCommand("insertText", false, text)) {
    editor.setRangeText(text, editor.selectionStart, editor.selectionEnd, "end");
    editor.dispatchEvent(new Event("input"));
  }
}

function handleTab(outdent: boolean) {
  const { value, selectionStart: start, selectionEnd: end } = editor;
  if (!outdent && start === end) {
    insertText(INDENT);
    return;
  }
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const lineEndIdx = value.indexOf("\n", end - (end > start && value[end - 1] === "\n" ? 1 : 0));
  const lineEnd = lineEndIdx === -1 ? value.length : lineEndIdx;
  const lines = value.slice(lineStart, lineEnd).split("\n");
  let firstDelta = 0;
  let totalDelta = 0;
  const next = lines.map((ln, i) => {
    let d: number;
    let out: string;
    if (outdent) {
      const strip = ln.startsWith(INDENT) ? INDENT.length : ln.startsWith(" ") || ln.startsWith("\t") ? 1 : 0;
      out = ln.slice(strip);
      d = -strip;
    } else {
      out = INDENT + ln;
      d = INDENT.length;
    }
    if (i === 0) firstDelta = d;
    totalDelta += d;
    return out;
  });
  editor.setSelectionRange(lineStart, lineEnd);
  insertText(next.join("\n"));
  const newStart = Math.max(lineStart, start + firstDelta);
  editor.setSelectionRange(newStart, start === end ? newStart : Math.max(newStart, end + totalDelta));
}

function handleEnter() {
  const { value, selectionStart: start } = editor;
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const indent = /^[ \t]*/.exec(value.slice(lineStart, start))?.[0] ?? "";
  const prev = value.slice(lineStart, start).trimEnd().slice(-1);
  const nextCh = value[editor.selectionEnd];
  const opens = prev === "{" || prev === "[" || prev === "(";
  const closes = (prev === "{" && nextCh === "}") || (prev === "[" && nextCh === "]") || (prev === "(" && nextCh === ")");
  if (closes) {
    insertText(`\n${indent}${INDENT}\n${indent}`);
    const caret = editor.selectionStart - indent.length - 1;
    editor.setSelectionRange(caret, caret);
  } else {
    insertText(`\n${indent}${opens ? INDENT : ""}`);
  }
}

editor.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") return; // handled globally
  if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    handleTab(e.shiftKey);
    return;
  }
  if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.isComposing) {
    e.preventDefault();
    handleEnter();
  }
});
editor.addEventListener("input", refreshEditor);
editor.addEventListener("scroll", syncScroll, { passive: true });
document.addEventListener("selectionchange", () => {
  if (document.activeElement === editor) syncCursor();
});

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    if (!solving) void runVerification();
  }
});

/* ================================================================ presets */

function renderPresets() {
  presetsEl.innerHTML = "";
  for (const ex of EXAMPLES) {
    const btn = document.createElement("button");
    btn.type = "button";
    const active = ex.id === currentExample?.id;
    btn.className = `preset${active ? " active" : ""}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(active));
    btn.title = ex.fileName;
    const outcome = presetOutcome.get(ex.id);
    btn.innerHTML = `${esc(PRESET_LABELS[ex.id] ?? ex.label)}${outcome ? `<span class="preset-mark ${outcome}" aria-label="${outcome}"></span>` : ""}`;
    btn.addEventListener("click", () => selectExample(ex.id, true));
    presetsEl.appendChild(btn);
  }
}

function selectExample(id: string, autoVerify: boolean) {
  const ex = EXAMPLES.find((e) => e.id === id) ?? EXAMPLES[0];
  currentExample = ex;
  fileLabelEl.textContent = ex.fileName;
  setEditorValue(ex.code);
  renderPresets();
  presetsEl.querySelector<HTMLElement>(".preset.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  history.replaceState(null, "", `#ex=${encodeURIComponent(ex.id)}`);
  if (autoVerify) void runVerification();
}

/* ================================================================ results: proof */

interface StateGroup {
  label: string;
  entries: [string, Scalar][];
}

function snapshotGroups(snap: DecodedSnapshot): StateGroup[] {
  const groups: StateGroup[] = [{ label: "s", entries: Object.entries(snap.s) }];
  for (const [group, items] of Object.entries(snap.actors ?? {})) {
    items.forEach((a, i) => groups.push({ label: `${group}#${i}`, entries: Object.entries(a) }));
  }
  for (const [table, rows] of Object.entries(snap.records ?? {})) {
    rows.forEach((r, i) => groups.push({ label: `${table}[${i}]`, entries: Object.entries(r) }));
  }
  return groups;
}

function flatSnapshot(snap: DecodedSnapshot): Map<string, string> {
  const m = new Map<string, string>();
  for (const g of snapshotGroups(snap)) {
    for (const [k, v] of g.entries) m.set(g.label === "s" ? k : `${g.label}.${k}`, JSON.stringify(v));
  }
  return m;
}

function kv(k: string, v: string): string {
  return `<span class="kv"><span class="k">${esc(k)}</span><span class="eq">=</span><span class="v">${esc(v)}</span></span>`;
}

function renderInitialState(snap: DecodedSnapshot): string {
  return `<div class="t-state">${snapshotGroups(snap)
    .map(
      (g) =>
        `<div class="t-state-row"><span class="t-group">${esc(g.label)}</span>${
          g.entries.map(([k, v]) => kv(k, JSON.stringify(v))).join("") || `<span class="t-group">∅</span>`
        }</div>`,
    )
    .join("")}</div>`;
}

function renderChanges(prev: Map<string, string>, next: Map<string, string>): string {
  const changes: string[] = [];
  for (const [k, v] of next) {
    const was = prev.get(k);
    if (was !== v) {
      changes.push(
        `<span class="kv"><span class="k">${esc(k)}</span><span class="eq"> </span>${
          was !== undefined ? `<span class="was">${esc(was)}</span><span class="arrow">→</span>` : ""
        }<span class="v">${esc(v)}</span></span>`,
      );
    }
  }
  return changes.length ? `<div class="t-changes">${changes.join("")}</div>` : `<div class="t-quiet">no state change</div>`;
}

function fmtArgs(args?: Record<string, Scalar>): string {
  if (!args || Object.keys(args).length === 0) return "()";
  return `(${Object.entries(args)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join(", ")})`;
}

function renderViolation(r: InvariantResult): string {
  const trace = r.trace!;
  const params = Object.entries(trace.params);
  const n = trace.steps.length;

  let prev = flatSnapshot(trace.initial);
  const rows = [`<li><span class="t-idx">0</span><div class="t-body"><div class="t-head"><span class="t-args">initial state</span></div>${renderInitialState(trace.initial)}</div></li>`];
  trace.steps.forEach((st, idx) => {
    const isLast = idx === n - 1;
    const next = flatSnapshot(st.snapshot);
    rows.push(`
      <li class="${isLast ? "breaking" : ""}">
        <span class="t-idx">${idx + 1}</span>
        <div class="t-body">
          <div class="t-head">
            ${st.actorLabel ? `<span class="t-actor">${esc(st.actorLabel)}</span>` : ""}
            <span class="t-action">${esc(st.action)}</span><span class="t-args">${esc(fmtArgs(st.args))}</span>
          </div>
          ${renderChanges(prev, next)}
          ${isLast ? `<div class="t-break">✗ <code>${esc(r.name)}</code> no longer holds after this step</div>` : ""}
        </div>
      </li>`);
    prev = next;
  });

  return `
    <div class="violation">
      <div class="v-head">
        <h4 class="v-name">${esc(r.name)}</h4>
        <span class="v-sub">violated in ${n} step${n === 1 ? "" : "s"} · ${r.durationMs} ms</span>
      </div>
      <pre class="expr">${highlight(r.source)}</pre>
      ${
        params.length
          ? `<div class="witness"><span class="witness-label">Witness</span>${params.map(([k, v]) => kv(k, JSON.stringify(v))).join("")}</div>`
          : ""
      }
      <ol class="trace" aria-label="Counterexample trace">${rows.join("")}</ol>
      <div class="v-actions"><button class="link-btn js-view-test" type="button">View generated regression test →</button></div>
    </div>`;
}

function methodLabel(r: InvariantResult): string {
  if (r.status === "violated") return "counterexample";
  if (r.status === "not_inductive") return "not inductive";
  switch (r.proofMethod) {
    case "k-induction":
      return `${r.kInductionDepth ?? "k"}-ind`;
    case "houdini-synthesis":
      return "auto-lemma";
    case "spacer-pdr":
      return "PDR";
    default:
      return "1-ind";
  }
}

function renderInvariantTable(results: InvariantResult[]): string {
  const rows = results
    .map((r) => {
      const mark = r.status === "proven" ? "✓" : r.status === "violated" ? "✗" : "!";
      const lemmas = r.proofMethod === "houdini-synthesis" && r.autoLemmas?.length ? ` title="auto-lemmas: ${esc(r.autoLemmas.join(", "))}"` : "";
      const hint = r.status === "not_inductive" && r.repairHint ? `<div class="inv-hint">${esc(r.repairHint)}</div>` : "";
      return `<tr>
        <td><span class="inv-mark ${r.status}" aria-label="${r.status}">${mark}</span></td>
        <td class="inv-main"><div class="inv-name">${esc(r.name)}</div><div class="inv-expr" title="${esc(r.source)}">${highlight(r.source.replace(/\s+/g, " "))}</div>${hint}</td>
        <td class="inv-method"${lemmas}>${esc(methodLabel(r))}</td>
        <td class="num">${r.durationMs} ms</td>
      </tr>`;
    })
    .join("");
  return `<table class="inv-table"><thead><tr><th></th><th>Invariant</th><th>Method</th><th class="num">Time</th></tr></thead><tbody>${rows}</tbody></table>`;
}

function renderReachability(report: FlowVerificationReport): string {
  if (report.reachability.length === 0) return "";
  const total = report.reachability.length;
  const dead = report.reachability.filter((r) => !r.reachable).length;
  const items = report.reachability
    .map((tr) =>
      tr.reachable
        ? `<span>${esc(tr.transition)}${tr.minSteps ? `<sub>${tr.minSteps}</sub>` : ""}</span>`
        : `<span class="dead" title="unreachable from init">${esc(tr.transition)}</span>`,
    )
    .join(" ");
  return `
    <div class="reach">
      <span class="reach-label">Reachability</span>
      <span class="reach-sum ${dead ? "dead" : "ok"}">${dead ? `${dead} of ${total} unreachable` : `${total}/${total} reachable`}</span>
      <span class="reach-list" title="minimum steps from init">${items}</span>
    </div>`;
}

function renderReport(report: FlowVerificationReport, showFix: boolean): string {
  const total = report.results.length;
  const violated = report.results.filter((r) => r.status === "violated");
  const proven = report.results.filter((r) => r.status === "proven").length;
  const tone = violated.length > 0 ? "violated" : proven === total ? "proven" : "warn";
  const title =
    tone === "violated"
      ? `${violated.length} of ${total} invariant${total === 1 ? "" : "s"} violated`
      : tone === "proven"
        ? `All ${total} invariant${total === 1 ? "" : "s"} proven for every input and unbounded steps`
        : `${proven} of ${total} proven · ${total - proven} not inductive`;
  const mark = tone === "violated" ? "✗" : tone === "proven" ? "✓" : "!";
  const meta = [
    `<b>${esc(report.flowName)}</b>`,
    `${report.transitionCount} transitions`,
    ...report.actorSummary.map(esc),
    ...(report.paramCount ? [`${report.paramCount} symbolic param${report.paramCount === 1 ? "" : "s"}`] : []),
    `${report.totalDurationMs} ms`,
  ].join(" · ");
  const fix = showFix ? `<button class="btn sm danger js-load-fix" type="button">Load FOR UPDATE fix →</button>` : "";
  const story =
    currentExample && editor.value === currentExample.code && currentExample.story
      ? `<p class="story-banner">${esc(currentExample.story)}</p>`
      : "";
  const boolSplit =
    report.boolParamSplits?.length
      ? `<div class="story-banner">${report.boolParamSplits
          .map(
            (sp) =>
              `Param <code>${esc(sp.param)}</code>: <strong>${sp.violatedValue}</strong> → violated · <strong>${sp.oppositeValue}</strong> → ${sp.oppositeProven}/${sp.oppositeTotal} proven`,
          )
          .join(" · ")}</div>`
      : "";

  const rest = report.results.filter((r) => r.status !== "violated");
  return `
    <div class="verdict ${tone}">
      <span class="verdict-mark" aria-hidden="true">${mark}</span>
      <div class="verdict-text">
        <p class="verdict-title">${esc(title)}</p>
        <p class="verdict-meta">${meta}</p>
      </div>
      ${fix}
    </div>
    ${story}
    ${boolSplit}
    ${
      violated.length
        ? `<div class="section"><div class="section-label"><span>Counterexample</span><span>shortest path to violation</span></div>${violated.map(renderViolation).join("")}</div>`
        : ""
    }
    ${
      rest.length
        ? `<div class="section"><div class="section-label"><span>${violated.length ? "Other invariants" : "Invariants"}</span><span>∀ inputs · ∞ steps</span></div>${renderInvariantTable(rest)}</div>`
        : ""
    }
    ${renderReachability(report)}`;
}

/* ================================================================ results: test */

function renderTestTab(): string {
  const generated = lastReports
    .map((r) => generateCounterexampleTest(r, { runner: testRunner, flowImportPath: `./${currentFileName()}` }))
    .filter((g): g is NonNullable<typeof g> => g !== null);

  if (generated.length === 0) {
    const buggy = EXAMPLES.find((e) => e.fixId);
    return `
      <div class="note">
        <h3>Nothing to regress</h3>
        <p>Every invariant in this flow is proven, so there is no counterexample to turn into a test. Break an invariant in the editor, or load a flow with a known bug.</p>
        ${buggy && buggy.id !== currentExample?.id ? `<button class="btn sm js-load-buggy" type="button" data-id="${esc(buggy.id)}">Load ${esc(PRESET_LABELS[buggy.id] ?? buggy.label)}</button>` : ""}
      </div>`;
  }

  const code = generated.map((g) => (generated.length > 1 ? `// ${g.fileName}\n${g.content}` : g.content)).join("\n");
  return `
    <div class="test-wrap">
      <div class="test-bar">
        <div class="seg" role="tablist" aria-label="Test runner">
          <button type="button" data-runner="vitest" class="${testRunner === "vitest" ? "active" : ""}">Vitest</button>
          <button type="button" data-runner="node" class="${testRunner === "node" ? "active" : ""}">node:test</button>
        </div>
        <span class="test-file">${esc(generated.map((g) => g.fileName).join(", "))}</span>
        <button class="btn sm js-copy-test" type="button">Copy</button>
      </div>
      <pre class="test-code"><code>${highlight(code)}</code></pre>
    </div>`;
}

/* ================================================================ results: render */

function updateTabs() {
  tabProofBtn.classList.toggle("active", activeTab === "proof");
  tabTestBtn.classList.toggle("active", activeTab === "test");
  tabProofBtn.setAttribute("aria-selected", String(activeTab === "proof"));
  tabTestBtn.setAttribute("aria-selected", String(activeTab === "test"));
  const all = lastReports.flatMap((r) => r.results);
  const violated = all.filter((r) => r.status === "violated").length;
  const proven = all.filter((r) => r.status === "proven").length;
  const count =
    all.length === 0
      ? ""
      : violated > 0
        ? `<span class="tab-count violated">${violated} ✗</span>`
        : `<span class="tab-count proven">${proven}/${all.length}</span>`;
  tabProofBtn.innerHTML = `Proof${count}`;
}

function renderResults() {
  updateTabs();

  if (lastError) {
    resultsEl.innerHTML = `
      <div class="verdict warn">
        <span class="verdict-mark" aria-hidden="true">!</span>
        <div class="verdict-text"><p class="verdict-title">Verification did not complete</p><p class="verdict-meta">${esc(currentFileName())}</p></div>
      </div>
      <pre class="error-out">${esc(lastError)}</pre>`;
    return;
  }

  if (lastReports.length === 0) {
    resultsEl.innerHTML = `<div class="placeholder">${solving ? `<span class="spinner" aria-hidden="true"></span>Solving…` : "Press Verify to prove the invariants or find the shortest counterexample."}</div>`;
    return;
  }

  if (activeTab === "test") {
    resultsEl.innerHTML = renderTestTab();
  } else {
    const anyViolated = lastReports.some((r) => r.results.some((x) => x.status === "violated"));
    resultsEl.innerHTML = lastReports.map((r) => renderReport(r, anyViolated && !!currentExample?.fixId)).join("");
  }
}

resultsEl.addEventListener("click", async (e) => {
  const target = (e.target as HTMLElement).closest<HTMLElement>("button");
  if (!target) return;
  if (target.classList.contains("js-load-fix") && currentExample?.fixId) {
    selectExample(currentExample.fixId, true);
  } else if (target.classList.contains("js-view-test")) {
    activeTab = "test";
    renderResults();
    resultsEl.scrollTop = 0;
  } else if (target.classList.contains("js-load-buggy") && target.dataset.id) {
    activeTab = "test";
    selectExample(target.dataset.id, true);
  } else if (target.dataset.runner) {
    testRunner = target.dataset.runner as TestRunner;
    renderResults();
  } else if (target.classList.contains("js-copy-test")) {
    const code = resultsEl.querySelector(".test-code")?.textContent ?? "";
    flash(target, (await copyText(code)) ? "Copied" : "Copy failed", "Copy");
  }
});

/* ================================================================ verification */

const SOLVER_TIMEOUT_MS = 60_000;
let solverCrashed = false;

/**
 * A crashed Z3 pthread (e.g. WASM "memory access out of bounds") never settles the pending promise.
 * Surface that as an error instead of leaving the UI on "solving…" forever.
 */
function withSolverWatchdog<T>(work: Promise<T>): Promise<T> {
  if (solverCrashed) return Promise.reject(new Error("The Z3 WASM worker crashed earlier in this session. Reload the page to restart the solver."));
  let onError: (e: ErrorEvent) => void = () => {};
  let timer = 0;
  const guard = new Promise<never>((_, reject) => {
    onError = (e: ErrorEvent) => {
      const msg = String(e.message || e.error || "");
      if (/RuntimeError|memory access out of bounds|Aborted|unreachable/i.test(msg)) {
        solverCrashed = true;
        reject(
          new Error(
            `Z3 WASM worker crashed: ${msg}\n\nThis flow triggers an internal Z3 error in the browser build. Try a different k, simplify the flow, or verify locally with \`npx invar-ts verify\`. Reload the page to restart the solver.`,
          ),
        );
      }
    };
    window.addEventListener("error", onError);
    timer = window.setTimeout(
      () => reject(new Error(`Z3 did not answer within ${SOLVER_TIMEOUT_MS / 1000}s. Try a lower k or verify locally with \`npx invar-ts verify\`.`)),
      SOLVER_TIMEOUT_MS,
    );
  });
  return Promise.race([work, guard]).finally(() => {
    window.removeEventListener("error", onError);
    window.clearTimeout(timer);
  });
}

async function runVerification() {
  if (solving) return;
  solving = true;
  verifyBtn.disabled = true;
  resultsEl.classList.add("busy");
  timingLabelEl.textContent = "solving…";
  if (lastReports.length === 0) renderResults();
  const exampleAtStart = currentExample;
  const codeAtStart = editor.value;
  try {
    const start = performance.now();
    const kInduction = Number(kSelect.value) || 3;
    const reports = await withSolverWatchdog(
      verifyFlowSourceWithBackend(codeAtStart, backend, currentFileName(), {
        kInduction,
        maxDepth: 8,
        checkReachability: true,
        replay: false,
      }),
    );
    const elapsed = Math.round(performance.now() - start);
    lastReports = reports;
    lastError = null;
    timingLabelEl.textContent = `${elapsed} ms · k=${kInduction}`;
    setStatus("ready", "Z3 WebAssembly ready");
    if (exampleAtStart && codeAtStart === exampleAtStart.code) {
      const violated = reports.some((r) => r.results.some((x) => x.status === "violated"));
      presetOutcome.set(exampleAtStart.id, violated ? "violated" : "proven");
      renderPresets();
    }
  } catch (err) {
    lastReports = [];
    lastError = err instanceof Error ? err.message : String(err);
    timingLabelEl.textContent = "error";
    if (solverCrashed) setStatus("error", "Z3 worker crashed — reload to restart");
  } finally {
    solving = false;
    verifyBtn.disabled = false;
    resultsEl.classList.remove("busy");
    renderResults();
    resultsEl.scrollTop = 0;
  }
}

/* ================================================================ chrome */

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function flash(el: HTMLElement, text: string, restore: string, ms = 1400) {
  el.textContent = text;
  window.setTimeout(() => {
    el.textContent = restore;
  }, ms);
}

function setStatus(state: "loading" | "ready" | "error", text: string) {
  z3StatusEl.className = `z3-status ${state}`;
  z3StatusTextEl.textContent = text;
}

function encodeCodeToHash(code: string): string {
  const bytes = new TextEncoder().encode(code);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeCodeFromHash(hashVal: string): string | null {
  try {
    const padded = hashVal.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((hashVal.length + 3) % 4);
    const bin = atob(padded);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

verifyBtn.addEventListener("click", () => void runVerification());
kSelect.addEventListener("change", () => void runVerification());

tabProofBtn.addEventListener("click", () => {
  activeTab = "proof";
  renderResults();
});
tabTestBtn.addEventListener("click", () => {
  activeTab = "test";
  renderResults();
});

shareBtn.addEventListener("click", async () => {
  const isModified = currentExample === null || editor.value !== currentExample.code;
  const hash = isModified ? `#code=${encodeCodeToHash(editor.value)}` : `#ex=${encodeURIComponent(currentExample!.id)}`;
  const url = `${window.location.origin}${window.location.pathname}${hash}`;
  history.replaceState(null, "", hash);
  flash(shareBtn, (await copyText(url)) ? "Link copied" : "Copy failed", "Copy link");
});

installBtn.addEventListener("click", async () => {
  const ok = await copyText("npx invar-ts init");
  installBtn.classList.toggle("copied", ok);
  installHintEl.textContent = ok ? "Copied" : "Failed";
  window.setTimeout(() => {
    installBtn.classList.remove("copied");
    installHintEl.textContent = "Copy";
  }, 1400);
});

async function boot() {
  const hash = window.location.hash.slice(1);
  const decoded = hash.startsWith("code=") ? decodeCodeFromHash(hash.slice(5)) : null;
  if (decoded !== null) {
    currentExample = null;
    fileLabelEl.textContent = "custom.flow.ts";
    setEditorValue(decoded);
    renderPresets();
  } else if (hash.startsWith("ex=")) {
    selectExample(decodeURIComponent(hash.slice(3)), false);
  } else {
    selectExample(EXAMPLES[0].id, false);
  }

  try {
    if (typeof SharedArrayBuffer === "undefined") {
      throw new Error(
        "SharedArrayBuffer is unavailable in this browser context. Reload once so the COOP/COEP service worker activates, or open over HTTPS/localhost.",
      );
    }
    setStatus("loading", "Loading Z3 WebAssembly…");
    await backend.warmup();
    setStatus("ready", "Z3 WebAssembly ready");
    await runVerification();
  } catch (err) {
    setStatus("error", "Z3 WebAssembly unavailable");
    lastError = err instanceof Error ? err.message : String(err);
    renderResults();
  }
}

void boot();
