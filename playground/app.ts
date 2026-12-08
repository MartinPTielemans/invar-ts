import { init as initZ3 } from "z3-solver";
import { generateCounterexampleTest, type TestRunner } from "../src/codegen.js";
import type { BatchQuery, BatchQueryResult, CheckStatus, SmtSolverBackend } from "../src/solver.js";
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

class BrowserWasmZ3Backend implements SmtSolverBackend {
  readonly kind = "wasm-z3" as const;
  private ctxPromise: Promise<any> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private getContext(): Promise<any> {
    if (!this.ctxPromise) {
      this.ctxPromise = (async () => {
        if (typeof SharedArrayBuffer === "undefined") {
          throw new Error(
            "SharedArrayBuffer is unavailable in this browser context. Reload once so the COOP/COEP service worker activates, or open over HTTPS/localhost.",
          );
        }
        const z3 = await initZ3();
        return z3.Context("playground");
      })().catch((err) => {
        this.ctxPromise = null;
        throw err;
      });
    }
    return this.ctxPromise;
  }

  async warmup(): Promise<void> {
    await this.getContext();
  }

  runBatch(preamble: string[], queries: BatchQuery[]): Promise<BatchQueryResult[]> {
    const task = this.queue.then(async () => {
      if (queries.length === 0) return [];
      const Z3 = await this.getContext();
      const results: BatchQueryResult[] = [];
      for (const q of queries) {
        const solver = new Z3.Solver();
        solver.fromString(
          [
            "(set-logic QF_NIA)",
            ...preamble,
            ...(q.decls ?? []),
            ...q.assertions.map((a) => `(assert ${a})`),
          ].join("\n"),
        );
        const status = (await solver.check()) as CheckStatus;
        if (status === "sat" && q.getValues?.length) {
          const model = solver.model();
          const values = new Map<string, string>();
          for (const decl of model.decls()) {
            const v = model.get(decl);
            if (v) values.set(decl.name().toString(), v.toString());
          }
          results.push({ status, values });
        } else {
          results.push({ status });
        }
      }
      return results;
    });
    this.queue = task.catch(() => {});
    return task;
  }

  async close(): Promise<void> {}
}

const backend = new BrowserWasmZ3Backend();

const editor = document.getElementById("editor") as HTMLTextAreaElement;
const exampleButtonsEl = document.getElementById("example-buttons") as HTMLDivElement;
const fileLabelEl = document.getElementById("file-label") as HTMLSpanElement;
const verifyBtn = document.getElementById("verify-btn") as HTMLButtonElement;
const kSelect = document.getElementById("k-select") as HTMLSelectElement;
const z3StatusEl = document.getElementById("z3-status") as HTMLSpanElement;
const z3StatusTextEl = document.getElementById("z3-status-text") as HTMLSpanElement;
const resultsBodyEl = document.getElementById("results-body") as HTMLDivElement;
const timingLabelEl = document.getElementById("timing-label") as HTMLSpanElement;
const tabProofBtn = document.getElementById("tab-proof") as HTMLButtonElement;
const tabTestBtn = document.getElementById("tab-test") as HTMLButtonElement;
const shareBtn = document.getElementById("share-btn") as HTMLButtonElement;

let currentExample = EXAMPLES[0];
let activeTab: "proof" | "test" = "proof";
let testRunner: TestRunner = "vitest";
let lastReports: FlowVerificationReport[] = [];
let lastError: string | null = null;

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtObj(obj: Record<string, string | number | boolean>): string {
  return Object.entries(obj)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(", ");
}

function fmtSnapshot(snap: DecodedSnapshot): string {
  const parts = [`s: { ${fmtObj(snap.s)} }`];
  if (snap.actors) {
    for (const [group, items] of Object.entries(snap.actors)) {
      parts.push(`${group}: [${items.map((a, i) => `#${i}{${fmtObj(a)}}`).join(", ")}]`);
    }
  }
  if (snap.records) {
    for (const [table, rows] of Object.entries(snap.records)) {
      parts.push(`${table}: [${rows.map((r, i) => `[${i}]{${fmtObj(r)}}`).join(", ")}]`);
    }
  }
  return parts.join(" · ");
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

function setStatus(state: "loading" | "ready" | "error", text: string) {
  z3StatusEl.className = `pill ${state === "ready" ? "ready" : state === "error" ? "error" : ""}`;
  z3StatusTextEl.textContent = text;
}

function renderExampleButtons() {
  exampleButtonsEl.innerHTML = "";
  for (const ex of EXAMPLES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `example-btn${ex.id === currentExample.id ? " active" : ""}`;
    btn.textContent = ex.label;
    btn.addEventListener("click", () => {
      selectExample(ex.id, true);
    });
    exampleButtonsEl.appendChild(btn);
  }
}

function selectExample(id: string, autoVerify: boolean) {
  const ex = EXAMPLES.find((e) => e.id === id) ?? EXAMPLES[0];
  currentExample = ex;
  editor.value = ex.code;
  fileLabelEl.textContent = ex.fileName;
  renderExampleButtons();
  history.replaceState(null, "", `#ex=${encodeURIComponent(ex.id)}`);
  if (autoVerify) void runVerification();
}

function renderResults() {
  tabProofBtn.classList.toggle("active", activeTab === "proof");
  tabTestBtn.classList.toggle("active", activeTab === "test");

  if (lastError) {
    resultsBodyEl.innerHTML = `<div class="banner violated"><div class="banner-title">Verification Error</div><pre class="code-out" style="margin-top:8px">${esc(lastError)}</pre></div>`;
    return;
  }

  if (lastReports.length === 0) {
    resultsBodyEl.innerHTML = `<div class="empty-state">Click <strong>Verify with Z3</strong> to formally prove invariants or find the shortest counterexample trace.</div>`;
    return;
  }

  if (activeTab === "test") {
    const generated = lastReports
      .map((r) => generateCounterexampleTest(r, { runner: testRunner, flowImportPath: `./${currentExample.fileName}` }))
      .filter((g): g is NonNullable<typeof g> => g !== null);

    if (generated.length === 0) {
      resultsBodyEl.innerHTML = `
        <div class="banner proven">
          <div class="banner-title">No counterexample regression tests needed</div>
          <div style="margin-top:4px;color:var(--muted)">Every invariant in this flow was proven for all inputs and unbounded steps. Break an invariant (or switch to <strong>Medusa Race (Buggy)</strong>) to auto-generate a Vitest / node:test regression test.</div>
        </div>
      `;
      return;
    }

    const fullCode = generated.map((g) => `// ${g.fileName}\n${g.content}`).join("\n");
    resultsBodyEl.innerHTML = `
      <div class="test-code-wrap">
        <div class="test-toolbar">
          <div style="display:flex;gap:6px">
            <button id="runner-vitest" class="example-btn ${testRunner === "vitest" ? "active" : ""}" type="button">Vitest</button>
            <button id="runner-node" class="example-btn ${testRunner === "node" ? "active" : ""}" type="button">node:test</button>
          </div>
          <button id="copy-test-btn" class="secondary" type="button">Copy Test Code</button>
        </div>
        <pre class="code-out">${esc(fullCode)}</pre>
      </div>
    `;
    document.getElementById("runner-vitest")?.addEventListener("click", () => {
      testRunner = "vitest";
      renderResults();
    });
    document.getElementById("runner-node")?.addEventListener("click", () => {
      testRunner = "node";
      renderResults();
    });
    document.getElementById("copy-test-btn")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      await navigator.clipboard.writeText(fullCode);
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = "Copy Test Code";
      }, 1500);
    });
    return;
  }

  const fragments: string[] = [];

  for (const report of lastReports) {
    const provenCount = report.results.filter((r) => r.status === "proven").length;
    const violatedCount = report.results.filter((r) => r.status === "violated").length;
    const dead = report.reachability.filter((r) => !r.reachable);
    const bannerClass = violatedCount > 0 ? "violated" : provenCount === report.results.length ? "proven" : "warn";
    const summaryText =
      violatedCount > 0
        ? `${violatedCount} invariant${violatedCount > 1 ? "s" : ""} violated (${provenCount}/${report.results.length} proven)`
        : provenCount === report.results.length
          ? `All ${provenCount}/${report.results.length} invariants mathematically proven`
          : `${provenCount}/${report.results.length} proven (needs stronger invariant or higher k)`;

    const fixButton =
      violatedCount > 0 && currentExample.fixId
        ? `<button id="open-fix-btn" class="secondary" type="button">Load FOR UPDATE Fix →</button>`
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
      <div class="banner ${bannerClass}">
        <div class="banner-top">
          <span class="banner-title">${esc(report.flowName)} — ${esc(summaryText)}</span>
          ${fixButton}
        </div>
        <div class="meta-row">${metaParts.map((m) => `<span>${esc(m)}</span>`).join("")}</div>
      </div>
    `);

    for (const r of report.results) {
      const methodNote =
        r.status === "proven"
          ? r.proofMethod === "k-induction"
            ? `∀ inputs, ∞ steps · ${r.kInductionDepth}-induction · ${r.durationMs}ms`
            : r.proofMethod === "houdini-synthesis" && r.autoLemmas?.length
              ? `∀ inputs, ∞ steps · auto-lemma (${r.autoLemmas.join(", ")}) · ${r.durationMs}ms`
              : `∀ inputs, ∞ steps · 1-induction · ${r.durationMs}ms`
          : `${r.durationMs}ms`;

      let detailHtml = "";
      if (r.status === "violated" && r.trace) {
        const paramLine =
          Object.keys(r.trace.params).length > 0
            ? `<div class="trace-step"><span class="trace-action">params</span>: ${esc(fmtObj(r.trace.params))}</div>`
            : "";
        const initLine = `<div class="trace-step"><span class="trace-action">0. init</span><span class="trace-state">${esc(fmtSnapshot(r.trace.initial))}</span></div>`;
        const stepsHtml = r.trace.steps
          .map((st, idx) => {
            const isLast = idx === r.trace!.steps.length - 1;
            const actorPart = st.actorLabel ? ` <span class="trace-actor">[${esc(st.actorLabel)}]</span>` : "";
            const argsPart = st.args && Object.keys(st.args).length ? `(${esc(fmtObj(st.args))})` : "()";
            const breakTag = isLast ? ` <span class="trace-break">← BREAKS ${esc(r.name)}</span>` : "";
            return `<div class="trace-step"><span class="trace-action">${idx + 1}. ${esc(st.action)}${argsPart}</span>${actorPart}${breakTag}<span class="trace-state">${esc(fmtSnapshot(st.snapshot))}</span></div>`;
          })
          .join("");
        detailHtml = `
          <div class="trace-box">
            ${paramLine}
            ${initLine}
            ${stepsHtml}
          </div>
          <div>
            <button class="secondary view-test-inline" type="button">View Generated Vitest Regression Test →</button>
          </div>
        `;
      } else if (r.status === "not_inductive" && r.repairHint) {
        detailHtml = `<div class="hint">${esc(r.repairHint)}</div>`;
      }

      fragments.push(`
        <div class="card">
          <div class="card-head">
            <span class="card-name">${esc(r.name)}</span>
            <div style="display:flex;align-items:center;gap:8px">
              <span style="font-size:11px;color:var(--muted);font-family:var(--mono)">${esc(methodNote)}</span>
              <span class="badge ${r.status}">${r.status.replace("_", " ")}</span>
            </div>
          </div>
          <div class="card-body">
            <div class="rule-code">${esc(r.source)}</div>
            ${detailHtml}
          </div>
        </div>
      `);
    }

    if (report.reachability.length > 0) {
      const reachTitle =
        dead.length === 0
          ? `Anti-vacuity: all ${report.reachability.length} transitions reachable from init`
          : `Anti-vacuity warning: ${dead.length} unreachable transition(s)`;
      fragments.push(`
        <div class="card">
          <div class="card-head">
            <span class="card-name">${esc(reachTitle)}</span>
          </div>
          <div class="card-body">
            <div class="reach-grid">
              ${report.reachability
                .map(
                  (tr) =>
                    `<span class="reach-pill ${tr.reachable ? "ok" : "dead"}">${tr.reachable ? "✓" : "✗"} ${esc(tr.transition)}${tr.minSteps ? ` (${tr.minSteps} step${tr.minSteps > 1 ? "s" : ""})` : ""}</span>`,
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
      renderResults();
    });
  }
}

async function runVerification() {
  verifyBtn.disabled = true;
  lastError = null;
  timingLabelEl.textContent = "Solving with Z3…";
  try {
    const start = performance.now();
    const kInduction = Number(kSelect.value) || 3;
    const reports = await verifyFlowSourceWithBackend(editor.value, backend, currentExample.fileName, {
      kInduction,
      maxDepth: 8,
      checkReachability: true,
      replay: false,
    });
    const elapsed = Math.round(performance.now() - start);
    lastReports = reports;
    timingLabelEl.textContent = `Verified in ${elapsed} ms`;
    setStatus("ready", "Z3 WASM Ready");
  } catch (err) {
    lastReports = [];
    lastError = err instanceof Error ? err.message : String(err);
    timingLabelEl.textContent = "Error";
  } finally {
    verifyBtn.disabled = false;
    renderResults();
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
  renderResults();
});

tabTestBtn.addEventListener("click", () => {
  activeTab = "test";
  renderResults();
});

shareBtn.addEventListener("click", async () => {
  const isModified = editor.value !== currentExample.code;
  const hash = isModified
    ? `#code=${encodeCodeToHash(editor.value)}`
    : `#ex=${encodeURIComponent(currentExample.id)}`;
  const url = `${window.location.origin}${window.location.pathname}${hash}`;
  history.replaceState(null, "", hash);
  await navigator.clipboard.writeText(url);
  shareBtn.textContent = "Link Copied!";
  setTimeout(() => {
    shareBtn.textContent = "Copy Share Link";
  }, 1600);
});

editor.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
    e.preventDefault();
    void runVerification();
    return;
  }
  if (e.key === "Tab") {
    e.preventDefault();
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    editor.value = `${editor.value.slice(0, start)}  ${editor.value.slice(end)}`;
    editor.selectionStart = editor.selectionEnd = start + 2;
  }
});

async function boot() {
  renderExampleButtons();

  const hash = window.location.hash.slice(1);
  if (hash.startsWith("code=")) {
    const decoded = decodeCodeFromHash(hash.slice(5));
    if (decoded) {
      editor.value = decoded;
      fileLabelEl.textContent = "custom.flow.ts";
    } else {
      selectExample(EXAMPLES[0].id, false);
    }
  } else if (hash.startsWith("ex=")) {
    const id = decodeURIComponent(hash.slice(3));
    selectExample(id, false);
  } else {
    selectExample(EXAMPLES[0].id, false);
  }

  try {
    setStatus("loading", "Loading Z3 WASM…");
    await backend.warmup();
    setStatus("ready", "Z3 WASM Ready");
    await runVerification();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setStatus("error", "WASM Unavailable");
    lastError = msg;
    renderResults();
  }
}

void boot();
