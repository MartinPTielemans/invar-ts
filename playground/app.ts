import { generateCounterexampleTest, type TestRunner } from "../src/codegen.js";
import { WasmZ3Backend } from "../src/solver.js";
import { verifyFlowSourceWithBackend, type DecodedSnapshot, type FlowVerificationReport } from "../src/verifier.js";

interface PlaygroundExample {
  id: string;
  label: string;
  fileName: string;
  code: string;
  fixId?: string;
}

declare const __PLAYGROUND_EXAMPLES__: PlaygroundExample[];

const EXAMPLES: PlaygroundExample[] = __PLAYGROUND_EXAMPLES__;

const backend = new WasmZ3Backend();

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const editor = $<HTMLTextAreaElement>("editor");
const gutterEl = $<HTMLPreElement>("gutter");
const cursorPosEl = $<HTMLSpanElement>("cursor-pos");
const lineCountEl = $<HTMLSpanElement>("line-count");
const exampleButtonsEl = $<HTMLDivElement>("example-buttons");
const fileLabelEl = $<HTMLSpanElement>("file-label");
const verifyBtn = $<HTMLButtonElement>("verify-btn");
const verifyKbdEl = $<HTMLElement>("verify-kbd");
const kSelect = $<HTMLSelectElement>("k-select");
const z3StatusEl = $<HTMLSpanElement>("z3-status");
const z3StatusTextEl = $<HTMLSpanElement>("z3-status-text");
const resultsBodyEl = $<HTMLDivElement>("results-body");
const timingLabelEl = $<HTMLSpanElement>("timing-label");
const tabProofBtn = $<HTMLButtonElement>("tab-proof");
const tabTestBtn = $<HTMLButtonElement>("tab-test");
const shareBtn = $<HTMLButtonElement>("share-btn");
const quickstartBtn = $<HTMLButtonElement>("quickstart-btn");

const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
verifyKbdEl.textContent = IS_MAC ? "⌘↵" : "Ctrl↵";
verifyBtn.title = `Verify (${IS_MAC ? "⌘" : "Ctrl"}+Enter)`;

const INDENT = "  ";

let currentExample = EXAMPLES[0];
let activeTab: "proof" | "test" = "proof";
let testRunner: TestRunner = "vitest";
let lastReports: FlowVerificationReport[] = [];
let lastError: string | null = null;

type Scalar = string | number | boolean;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtObj(obj: Record<string, Scalar>): string {
  return Object.entries(obj)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(", ");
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

function flash(el: HTMLElement, text: string, restore: string, ms = 1500) {
  el.textContent = text;
  window.setTimeout(() => {
    el.textContent = restore;
  }, ms);
}

function setStatus(state: "loading" | "ready" | "error", text: string) {
  z3StatusEl.className = `status ${state === "loading" ? "" : state}`;
  z3StatusTextEl.textContent = text;
}

/* ---------------- editor ---------------- */

let gutterLines = 0;

function syncGutter() {
  const lines = editor.value.split("\n").length;
  if (lines !== gutterLines) {
    gutterLines = lines;
    let out = "";
    for (let i = 1; i <= lines; i++) out += i === lines ? `${i}` : `${i}\n`;
    gutterEl.textContent = out;
    lineCountEl.textContent = `${lines} line${lines === 1 ? "" : "s"}`;
  }
  gutterEl.scrollTop = editor.scrollTop;
}

function syncCursor() {
  const before = editor.value.slice(0, editor.selectionStart);
  const line = before.split("\n").length;
  const col = before.length - before.lastIndexOf("\n");
  const sel = Math.abs(editor.selectionEnd - editor.selectionStart);
  cursorPosEl.textContent = `Ln ${line}, Col ${col}${sel ? ` (${sel} selected)` : ""}`;
}

function setEditorValue(code: string) {
  editor.value = code;
  editor.scrollTop = 0;
  editor.scrollLeft = 0;
  syncGutter();
  syncCursor();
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
editor.addEventListener("input", () => {
  syncGutter();
  syncCursor();
});
editor.addEventListener("scroll", () => {
  gutterEl.scrollTop = editor.scrollTop;
});
for (const ev of ["keyup", "click", "select", "focus"]) editor.addEventListener(ev, syncCursor);
document.addEventListener("selectionchange", () => {
  if (document.activeElement === editor) syncCursor();
});

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    if (!verifyBtn.disabled) void runVerification();
  }
});

/* ---------------- examples ---------------- */

function renderExampleButtons() {
  exampleButtonsEl.innerHTML = "";
  for (const ex of EXAMPLES) {
    const btn = document.createElement("button");
    btn.type = "button";
    const active = ex.id === currentExample.id;
    btn.className = `seg${active ? " active" : ""}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(active));
    btn.title = ex.fileName;
    btn.textContent = ex.label;
    btn.addEventListener("click", () => selectExample(ex.id, true));
    exampleButtonsEl.appendChild(btn);
  }
  exampleButtonsEl.querySelector<HTMLElement>(".seg.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function selectExample(id: string, autoVerify: boolean) {
  const ex = EXAMPLES.find((e) => e.id === id) ?? EXAMPLES[0];
  currentExample = ex;
  setEditorValue(ex.code);
  fileLabelEl.textContent = ex.fileName;
  renderExampleButtons();
  history.replaceState(null, "", `#ex=${encodeURIComponent(ex.id)}`);
  if (autoVerify) void runVerification();
}

/* ---------------- trace rendering ---------------- */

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
  for (const g of snapshotGroups(snap)) for (const [k, v] of g.entries) m.set(`${g.label}.${k}`, JSON.stringify(v));
  return m;
}

function renderState(snap: DecodedSnapshot, prev: Map<string, string> | null): string {
  return snapshotGroups(snap)
    .map((g) => {
      const chips = g.entries
        .map(([k, v]) => {
          const val = JSON.stringify(v);
          const changed = prev !== null && prev.get(`${g.label}.${k}`) !== val;
          return `<span class="kv${changed ? " changed" : ""}"${changed ? ` title="was ${esc(prev?.get(`${g.label}.${k}`) ?? "—")}"` : ""}><span class="k">${esc(k)}</span><span class="v">${esc(val)}</span></span>`;
        })
        .join("");
      return `<div class="state-group"><span class="state-group-label">${esc(g.label)}</span>${chips || `<span class="state-group-label">∅</span>`}</div>`;
    })
    .join("");
}

function renderTrace(r: FlowVerificationReport["results"][number]): string {
  const trace = r.trace!;
  const params = Object.entries(trace.params);
  const paramsHtml = params.length
    ? `<div class="params"><span class="params-label">witness params</span>${params
        .map(([k, v]) => `<span class="kv"><span class="k">${esc(k)}</span><span class="v">${esc(JSON.stringify(v))}</span></span>`)
        .join("")}</div>`
    : "";

  let prev = flatSnapshot(trace.initial);
  const steps = [
    `<li class="step init"><span class="step-index">init</span><div class="step-main"><div class="step-head"><span class="step-action">initial state</span></div><div class="state">${renderState(trace.initial, null)}</div></div></li>`,
  ];
  trace.steps.forEach((st, idx) => {
    const isLast = idx === trace.steps.length - 1;
    const args = st.args && Object.keys(st.args).length ? fmtObj(st.args) : "";
    const actor = st.actorLabel ? `<span class="actor">${esc(st.actorLabel)}</span>` : "";
    const breakTag = isLast ? `<span class="break-tag">breaks ${esc(r.name)}</span>` : "";
    steps.push(
      `<li class="step${isLast ? " breaking" : ""}"><span class="step-index">${idx + 1}</span><div class="step-main"><div class="step-head"><span class="step-action">${esc(st.action)}</span><span class="step-args">(${esc(args)})</span>${actor}${breakTag}</div><div class="state">${renderState(st.snapshot, prev)}</div></div></li>`,
    );
    prev = flatSnapshot(st.snapshot);
  });

  const n = trace.steps.length;
  return `
    <details class="trace" open>
      <summary>Counterexample trace <span class="trace-sub">· ${n} step${n === 1 ? "" : "s"} · shortest path to violation</span></summary>
      ${paramsHtml}
      <ol class="timeline">${steps.join("")}</ol>
    </details>
    <div class="card-actions">
      <button class="btn sm view-test-inline" type="button">View generated regression test →</button>
    </div>
  `;
}

/* ---------------- results ---------------- */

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
        ? `<span class="tab-count violated">${violated}</span>`
        : `<span class="tab-count proven">${proven}/${all.length}</span>`;
  tabProofBtn.innerHTML = `Verification${count}`;
}

function highlightComments(code: string): string {
  return esc(code)
    .split("\n")
    .map((ln) => (/^\s*\/\//.test(ln) ? `<span class="c">${ln}</span>` : ln))
    .join("\n");
}

function renderResults(animate = false) {
  updateTabs();
  resultsBodyEl.classList.toggle("fade-in", animate);

  if (lastError) {
    resultsBodyEl.innerHTML = `
      <div class="test-wrap error-box">
        <div class="test-toolbar"><span class="badge violated">error</span><span class="method">verification did not complete</span></div>
        <pre class="code-out">${esc(lastError)}</pre>
      </div>`;
    return;
  }

  if (lastReports.length === 0) {
    resultsBodyEl.innerHTML = `<div class="empty-state"><span>Press <strong>Verify with Z3</strong> to prove invariants or find the shortest counterexample.</span></div>`;
    return;
  }

  if (activeTab === "test") {
    const generated = lastReports
      .map((r) => generateCounterexampleTest(r, { runner: testRunner, flowImportPath: `./${currentExample.fileName}` }))
      .filter((g): g is NonNullable<typeof g> => g !== null);

    if (generated.length === 0) {
      resultsBodyEl.innerHTML = `
        <div class="summary proven">
          <div class="summary-verdict"><span class="verdict-glyph">✓</span>Nothing to regress</div>
          <div class="summary-title">No counterexample regression tests needed</div>
          <div class="summary-sub">Every invariant in this flow was proven for all inputs and unbounded steps. Break an invariant (or load <strong>Medusa Race (Buggy)</strong>) to generate a Vitest / node:test regression test.</div>
        </div>`;
      return;
    }

    const fullCode = generated.map((g) => `// ${g.fileName}\n${g.content}`).join("\n");
    resultsBodyEl.innerHTML = `
      <div class="test-wrap">
        <div class="test-toolbar">
          <div class="segmented" role="tablist" aria-label="Test runner">
            <button id="runner-vitest" class="seg ${testRunner === "vitest" ? "active" : ""}" type="button">Vitest</button>
            <button id="runner-node" class="seg ${testRunner === "node" ? "active" : ""}" type="button">node:test</button>
          </div>
          <button id="copy-test-btn" class="btn sm" type="button">Copy test code</button>
        </div>
        <pre class="code-out">${highlightComments(fullCode)}</pre>
      </div>`;
    $("runner-vitest").addEventListener("click", () => {
      testRunner = "vitest";
      renderResults();
    });
    $("runner-node").addEventListener("click", () => {
      testRunner = "node";
      renderResults();
    });
    $("copy-test-btn").addEventListener("click", async (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      flash(btn, (await copyText(fullCode)) ? "Copied ✓" : "Copy failed", "Copy test code");
    });
    return;
  }

  const fragments: string[] = [];

  for (const report of lastReports) {
    const total = report.results.length;
    const provenCount = report.results.filter((r) => r.status === "proven").length;
    const violatedCount = report.results.filter((r) => r.status === "violated").length;
    const dead = report.reachability.filter((r) => !r.reachable);
    const tone = violatedCount > 0 ? "violated" : provenCount === total ? "proven" : "warn";
    const verdict = tone === "violated" ? "Violated" : tone === "proven" ? "Proven" : "Inconclusive";
    const glyph = tone === "violated" ? "✗" : tone === "proven" ? "✓" : "!";
    const summaryText =
      violatedCount > 0
        ? `${violatedCount} invariant${violatedCount > 1 ? "s" : ""} violated · ${provenCount}/${total} proven`
        : provenCount === total
          ? `All ${provenCount}/${total} invariants proven for every input and unbounded steps`
          : `${provenCount}/${total} proven — needs a stronger invariant or higher k`;

    const fixButton =
      violatedCount > 0 && currentExample.fixId
        ? `<button id="open-fix-btn" class="btn sm danger-outline" type="button">Load FOR UPDATE fix →</button>`
        : "";

    const metaParts = [
      `${report.stateCount} states`,
      `${report.transitionCount} transitions`,
      ...(report.paramCount ? [`${report.paramCount} symbolic params`] : []),
      ...report.actorSummary,
      report.solver,
      `${report.totalDurationMs}ms`,
    ];

    fragments.push(`
      <div class="summary ${tone}">
        <div class="summary-top">
          <div class="summary-verdict"><span class="verdict-glyph">${glyph}</span>${verdict}</div>
          ${fixButton}
        </div>
        <div class="summary-title"><span class="flow">${esc(report.flowName)}</span></div>
        <div class="summary-sub">${esc(summaryText)}</div>
        <div class="meta-row">${metaParts.map((m) => `<span>${esc(m)}</span>`).join("")}</div>
      </div>
      <div class="section-label">Invariants</div>
    `);

    // Violations first, then everything else in source order.
    const ordered = [...report.results].sort((a, b) => Number(b.status === "violated") - Number(a.status === "violated"));
    for (const r of ordered) {
      const methodNote =
        r.status === "proven"
          ? r.proofMethod === "k-induction"
            ? `∀ inputs · ∞ steps · ${r.kInductionDepth}-induction · ${r.durationMs}ms`
            : r.proofMethod === "houdini-synthesis" && r.autoLemmas?.length
              ? `∀ inputs · ∞ steps · auto-lemma (${r.autoLemmas.join(", ")}) · ${r.durationMs}ms`
              : `∀ inputs · ∞ steps · 1-induction · ${r.durationMs}ms`
          : `${r.durationMs}ms`;

      let detailHtml = "";
      if (r.status === "violated" && r.trace) detailHtml = renderTrace(r);
      else if (r.status === "not_inductive" && r.repairHint) detailHtml = `<div class="hint">${esc(r.repairHint)}</div>`;

      fragments.push(`
        <div class="card ${r.status}">
          <div class="card-head">
            <span class="card-name">${esc(r.name)}</span>
            <div class="card-side">
              <span class="method">${esc(methodNote)}</span>
              <span class="badge ${r.status}">${esc(r.status.replace("_", " "))}</span>
            </div>
          </div>
          <div class="card-body">
            <pre class="rule-code">${esc(r.source)}</pre>
            ${detailHtml}
          </div>
        </div>
      `);
    }

    if (report.reachability.length > 0) {
      const reachTitle =
        dead.length === 0
          ? `All ${report.reachability.length} transitions reachable from init`
          : `${dead.length} unreachable transition${dead.length > 1 ? "s" : ""}`;
      fragments.push(`
        <div class="section-label">Anti-vacuity</div>
        <div class="card">
          <div class="card-head">
            <span class="card-name">${esc(reachTitle)}</span>
            <span class="badge ${dead.length === 0 ? "proven" : "not_inductive"}">${dead.length === 0 ? "reachable" : "dead code"}</span>
          </div>
          <div class="card-body">
            <div class="reach-grid">
              ${report.reachability
                .map(
                  (tr) =>
                    `<span class="reach-pill ${tr.reachable ? "ok" : "dead"}"><span class="mark">${tr.reachable ? "✓" : "✗"}</span>${esc(tr.transition)}${tr.minSteps ? `<span class="steps">${tr.minSteps} step${tr.minSteps > 1 ? "s" : ""}</span>` : ""}</span>`,
                )
                .join("")}
            </div>
          </div>
        </div>
      `);
    }
  }

  resultsBodyEl.innerHTML = fragments.join("");

  document.getElementById("open-fix-btn")?.addEventListener("click", () => {
    if (currentExample.fixId) selectExample(currentExample.fixId, true);
  });
  for (const btn of resultsBodyEl.querySelectorAll(".view-test-inline")) {
    btn.addEventListener("click", () => {
      activeTab = "test";
      renderResults(true);
    });
  }
}

/* ---------------- verification ---------------- */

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
        reject(new Error(`Z3 WASM worker crashed: ${msg}\n\nThis flow triggers an internal Z3 error in the browser build. Try a different k, simplify the flow, or verify locally with \`npx invar-ts verify\`. Reload the page to restart the solver.`));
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
  verifyBtn.disabled = true;
  verifyBtn.classList.add("busy");
  lastError = null;
  timingLabelEl.textContent = "solving…";
  try {
    const start = performance.now();
    const kInduction = Number(kSelect.value) || 3;
    const reports = await withSolverWatchdog(
      verifyFlowSourceWithBackend(editor.value, backend, currentExample.fileName, {
        kInduction,
        maxDepth: 8,
        checkReachability: true,
        replay: false,
      }),
    );
    const elapsed = Math.round(performance.now() - start);
    lastReports = reports;
    timingLabelEl.textContent = `verified in ${elapsed} ms · k=${kInduction}`;
    setStatus("ready", "Z3 WASM ready");
  } catch (err) {
    lastReports = [];
    lastError = err instanceof Error ? err.message : String(err);
    timingLabelEl.textContent = "error";
    if (solverCrashed) setStatus("error", "Z3 worker crashed");
  } finally {
    verifyBtn.disabled = false;
    verifyBtn.classList.remove("busy");
    renderResults(true);
    resultsBodyEl.scrollTop = 0;
  }
}

verifyBtn.addEventListener("click", () => {
  void runVerification();
});

kSelect.addEventListener("change", () => {
  void runVerification();
});

tabProofBtn.addEventListener("click", () => {
  activeTab = "proof";
  renderResults(true);
});

tabTestBtn.addEventListener("click", () => {
  activeTab = "test";
  renderResults(true);
});

shareBtn.addEventListener("click", async () => {
  const isModified = editor.value !== currentExample.code;
  const hash = isModified ? `#code=${encodeCodeToHash(editor.value)}` : `#ex=${encodeURIComponent(currentExample.id)}`;
  const url = `${window.location.origin}${window.location.pathname}${hash}`;
  history.replaceState(null, "", hash);
  flash(shareBtn, (await copyText(url)) ? "Link copied ✓" : "Copy failed", "Copy Share Link", 1600);
});

quickstartBtn.addEventListener("click", async () => {
  const hint = quickstartBtn.querySelector<HTMLElement>(".copy-hint")!;
  const ok = await copyText("npx invar-ts init");
  quickstartBtn.classList.toggle("copied", ok);
  hint.textContent = ok ? "copied" : "failed";
  window.setTimeout(() => {
    quickstartBtn.classList.remove("copied");
    hint.textContent = "copy";
  }, 1500);
});

async function boot() {
  renderExampleButtons();

  const hash = window.location.hash.slice(1);
  if (hash.startsWith("code=")) {
    const decoded = decodeCodeFromHash(hash.slice(5));
    if (decoded) {
      setEditorValue(decoded);
      fileLabelEl.textContent = "custom.flow.ts";
    } else {
      selectExample(EXAMPLES[0].id, false);
    }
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
    setStatus("loading", "Loading Z3 WASM…");
    await backend.warmup();
    setStatus("ready", "Z3 WASM ready");
    await runVerification();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus("error", "WASM unavailable");
    lastError = msg;
    renderResults(true);
  }
}

void boot();
