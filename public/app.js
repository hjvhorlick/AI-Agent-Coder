"use strict";
/* AI Coding Assistant — friendly workspace frontend. Plain JS, loopback API only. */

const $ = (id) => document.getElementById(id);
const API_KEY = (() => {
  if (window.__AA_KEY__) return window.__AA_KEY__;
  const fromHash = new URLSearchParams(location.hash.replace(/^#/, "")).get("k");
  if (fromHash) sessionStorage.setItem("aa_key", fromHash);
  return fromHash || sessionStorage.getItem("aa_key") || "";
})();

let state = {
  status: null,
  models: [],
  selectedModel: "",
  activitySeq: 0,
  msgSeq: 0,
  running: false,
  wasRunning: false,
  compareBusy: false,
  currentFile: "",
  previewState: "idle",
  installing: false,
  guideDismissed: false,
};

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: { "Content-Type": "application/json", "X-AA-Key": API_KEY },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = {};
  try { data = await res.json(); } catch (_) { /* empty body */ }
  if (res.status === 401 && !sessionStorage.getItem("aa_reloaded")) {
    sessionStorage.setItem("aa_reloaded", "1");
    location.reload();
    return new Promise(() => {});
  }
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  sessionStorage.removeItem("aa_reloaded");
  return data;
}

function toast(message, kind = "") {
  const el = document.createElement("div");
  el.className = "toast" + (kind ? " " + kind : "");
  el.textContent = message;
  $("toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "error" ? 10000 : 6000);
}

const esc = (s) => String(s ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/"/g, "&quot;");

function fmtPrice(v) {
  if (v === null || v === undefined) return "price n/a";
  if (v === 0) return "$0";
  return "$" + (v < 0.1 ? v.toFixed(3) : v.toFixed(2));
}
function fmtCtx(n) {
  if (!n) return "?";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0) + "M";
  if (n >= 1000) return Math.round(n / 1000) + "K";
  return String(n);
}
function fmtCost(usd) {
  if (usd === null || usd === undefined) return "—";
  if (usd === 0) return "$0 (free)";
  if (usd < 0.001) return "<$0.001";
  return "$" + usd.toFixed(4);
}
function fmtTime(ts) {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
function baseName(p) {
  if (!p) return "";
  const parts = String(p).split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : String(p);
}
function shortModel(spec) {
  if (!spec) return "Auto (FREE)";
  if (spec === "auto/free") return "🤖 Auto FREE";
  const bare = spec.includes("/") ? spec.split("/").slice(1).join("/") : spec;
  return bare || spec;
}

/* Tiny safe markdown subset for assistant replies (input HTML-escaped first). */
function renderMd(raw) {
  let html = esc(raw);
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_, _l, code) => `<pre><code>${code}</code></pre>`);
  html = html.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/^#{1,4}\s+(.*)$/gm, "<h4>$1</h4>");
  html = html.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const lines = html.split("\n");
  let out = "", inList = false;
  for (const line of lines) {
    if (/^\s*[-*]\s+/.test(line)) {
      if (!inList) { out += "<ul>"; inList = true; }
      out += "<li>" + line.replace(/^\s*[-*]\s+/, "") + "</li>";
    } else {
      if (inList) { out += "</ul>"; inList = false; }
      out += line + "\n";
    }
  }
  if (inList) out += "</ul>";
  return `<div class="md">${out}</div>`;
}

/* ---------------- drawer (Models / Compare / Settings) ---------------- */
function openDrawer(tab) {
  $("drawer").classList.add("open");
  $("drawerBackdrop").hidden = false;
  document.querySelectorAll("[data-drawer-tab]").forEach((b) =>
    b.classList.toggle("active", b.dataset.drawerTab === tab));
  document.querySelectorAll(".drawer-view").forEach((v) => { v.hidden = v.id !== "view-" + tab; });
}
function closeDrawer() {
  $("drawer").classList.remove("open");
  $("drawerBackdrop").hidden = true;
}
document.querySelectorAll("[data-open-drawer]").forEach((b) =>
  b.addEventListener("click", () => openDrawer(b.dataset.openDrawer)));
document.querySelectorAll("[data-drawer-tab]").forEach((b) =>
  b.addEventListener("click", () => openDrawer(b.dataset.drawerTab)));
$("drawerClose").addEventListener("click", closeDrawer);
$("drawerBackdrop").addEventListener("click", closeDrawer);
$("modelPill").addEventListener("click", () => openDrawer("models"));

/* ---------------- center tabs: Code / Preview ---------------- */
function switchTab(name) {
  $("codePane").hidden = name !== "code";
  $("previewPane").hidden = name !== "preview";
  $("tabCodeBtn").classList.toggle("active", name === "code");
  $("tabPreviewBtn").classList.toggle("active", name === "preview");
}
$("tabCodeBtn").addEventListener("click", () => switchTab("code"));
$("tabPreviewBtn").addEventListener("click", () => switchTab("preview"));

/* ---------------- collapsible + resizable panels ---------------- */
const ws = $("workspace");
let leftW = 250, rightW = 380;
function applyWidths() {
  ws.style.setProperty("--leftw", leftW + "px");
  ws.style.setProperty("--rightw", rightW + "px");
}
function togglePanel(which) {
  if (which === "left") {
    const hidden = leftW === 0;
    leftW = hidden ? 250 : 0;
    $("filesPanel").style.display = hidden ? "" : "none";
    $("handleLeft").style.display = hidden ? "" : "none";
  } else {
    const hidden = rightW === 0;
    rightW = hidden ? 380 : 0;
    $("chatPanel").style.display = hidden ? "" : "none";
    $("handleRight").style.display = hidden ? "" : "none";
  }
  applyWidths();
}
$("toggleFilesBtn").addEventListener("click", () => togglePanel("left"));
$("toggleChatBtn").addEventListener("click", () => togglePanel("right"));

function initResize(handleId, side) {
  const handle = $(handleId);
  handle.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const rect = ws.getBoundingClientRect();
      if (side === "left") {
        leftW = Math.min(440, Math.max(180, ev.clientX - rect.left));
      } else {
        rightW = Math.min(580, Math.max(300, rect.right - ev.clientX));
      }
      applyWidths();
    };
    const up = () => {
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
  });
}
initResize("handleLeft", "left");
initResize("handleRight", "right");
applyWidths();

/* Activity strip collapse */
let activityOpen = true;
$("activityToggle").addEventListener("click", (e) => {
  if (e.target.id === "clearActivityBtn") return;
  activityOpen = !activityOpen;
  $("activityList").style.display = activityOpen ? "" : "none";
  $("activityChevron").textContent = activityOpen ? "▾" : "▸";
});
$("clearActivityBtn").addEventListener("click", (e) => {
  e.stopPropagation();
  $("activityList").innerHTML = '<p class="muted small">Cleared.</p>';
});

/* ---------------- status + setup guide ---------------- */
function setDot(el, cls) { if (el) el.className = "dot" + (cls ? " " + cls : ""); }

function essentialDone(st) {
  const s = st.settings;
  return Boolean(s.project_dir) && Boolean(st.opencode.found);
}

function renderGuide(st) {
  const guide = $("setupGuide");
  const s = st.settings;
  const oc = st.opencode;
  const step1Done = Boolean(s.project_dir);
  const step2Done = Boolean(oc.found);
  const show = !(step1Done && step2Done) && !state.guideDismissed;
  guide.hidden = !show;
  if (!show) return;

  const nextStep = !step1Done ? 1 : !step2Done ? 2 : 0;
  const stepRow = (num, done, title, sub, buttonHtml) => `
    <div class="guide-step ${done ? "done" : ""} ${nextStep === num ? "next" : ""}">
      <span class="step-num">${done ? "✓" : num}</span>
      <span class="step-text"><strong>${title}</strong><br><span class="muted">${sub}</span></span>
      ${buttonHtml || ""}
    </div>`;

  $("guideSteps").innerHTML =
    stepRow(1, step1Done, "Choose your project folder",
      step1Done ? esc(s.project_dir) : "The folder on your PC where your app or code lives.",
      step1Done ? "" : '<button class="btn primary small" type="button" data-guide="pick">📁 Choose folder…</button>') +
    stepRow(2, step2Done, "Install the AI engine",
      oc.pending ? "Checking…" : step2Done ? `OpenCode ${esc(oc.version || "")} is ready.` : "One-click install — no terminal needed.",
      step2Done || oc.pending ? "" : '<button class="btn primary small" type="button" data-guide="install">⬇ Install for me</button>') +
    `<div class="guide-step">
      <span class="step-num">3</span>
      <span class="step-text"><strong>Optional: more free models</strong><br><span class="muted">Auto mode already uses free models. A free key just unlocks more of them.</span></span>
      <button class="btn secondary small" type="button" data-guide="settings">Add in Settings</button>
    </div>`;

  $("guideSteps").querySelectorAll("[data-guide]").forEach((b) => {
    b.addEventListener("click", () => {
      if (b.dataset.guide === "pick") pickProject();
      else if (b.dataset.guide === "install") installOpencode();
      else if (b.dataset.guide === "settings") openDrawer("settings");
    });
  });
}
$("guideDismiss").addEventListener("click", () => {
  state.guideDismissed = true;
  $("setupGuide").hidden = true;
});

function flashGuide(stepNum) {
  state.guideDismissed = false;
  if (state.status) renderGuide(state.status);
  const guide = $("setupGuide");
  guide.hidden = false;
  guide.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function updateComposerHint() {
  const st = state.status;
  if (!st) return;
  const s = st.settings;
  const bits = [];
  bits.push(s.project_dir ? `📁 ${baseName(s.project_dir)}` : "Step 1: choose a folder");
  if (st.opencode.pending) bits.push("⏳ checking AI engine…");
  else bits.push(st.opencode.found ? "✅ AI engine ready" : "Step 2: install the AI engine");
  bits.push(s.hf_model === "auto/free" || !s.hf_model ? "🤖 Auto FREE" : `Model: ${shortModel(s.hf_model)}`);
  if (state.running) bits.push("⏳ AI is working — watch “What the AI is doing” below");
  $("composerHint").textContent = bits.join(" · ");
}

function renderStatus(st) {
  state.status = st;
  state.installing = Boolean(st.opencode_installing);
  const s = st.settings;
  setDot($("dotToken2"), st.has_token ? "ok" : "bad");
  $("tokenStatus").textContent = st.has_token
    ? "Hugging Face token saved." : "No Hugging Face token saved (only needed for HF models).";
  $("tokenStorageNote").textContent = `🔒 ${st.token_storage || "Saved on this computer"} — never shown again.`;
  setDot($("dotOrToken"), st.has_openrouter_token ? "ok" : "");
  $("orTokenStatus").textContent = st.has_openrouter_token
    ? "OpenRouter key saved — its FREE models are unlocked."
    : "No OpenRouter key saved (optional — Auto mode works without it).";
  $("orStorageNote").textContent = `🔒 ${st.token_storage || "Saved on this computer"} — never shown again.`;
  const oc = st.opencode;
  setDot($("dotOpenCode"), oc.pending ? "warn" : oc.found ? "ok" : "bad");
  $("sideOpenCode").textContent = oc.pending ? "AI engine: checking…"
    : oc.found ? `AI engine ready (OpenCode ${oc.version || ""})`.trim() : "AI engine: not installed yet";
  setDot($("dotOpenCode2"), oc.pending ? "warn" : oc.found ? "ok" : "bad");
  $("opencodeStatus").textContent = oc.pending ? "Checking for the AI engine…"
    : oc.found ? `OpenCode ${oc.version} is installed and ready.` : "The AI engine isn't installed yet — install it with the button below.";
  if ($("installOpenCodeBtn")) {
    $("installOpenCodeBtn").disabled = st.opencode_installing;
    $("installOpenCodeBtn").textContent = st.opencode_installing ? "Installing… (watch “What the AI is doing” below)" : "Install the AI engine for me";
    $("installOpenCodeBtn").hidden = oc.found && !st.opencode_installing;
  }
  $("opencodeHint").textContent = st.opencode_installing ? "This can take a minute." : "";
  if (document.activeElement !== $("opencodePathInput")) {
    $("opencodePathInput").value = s.opencode_path || "";
  }
  const mm = st.models_meta;
  if (mm) {
    setDot($("dotModels"), "ok");
    $("sideModels").textContent = `${mm.count} models available (${mm.free_count} FREE)`;
  }
  // Folder box in the top bar
  const folderNameEl = $("folderName");
  folderNameEl.textContent = s.project_dir ? baseName(s.project_dir) : "No folder chosen yet";
  folderNameEl.title = s.project_dir || "Choose a project folder to get started";
  $("modelPill").textContent = shortModel(s.hf_model);
  $("modelPill").title = s.hf_model === "auto/free" || !s.hf_model
    ? "Auto (FREE): the app picks a free model for each task. Click to change."
    : `Model: ${s.hf_model}. Click to change.`;
  if (document.activeElement !== $("agentSelect")) $("agentSelect").value = s.agent || "build";
  if (document.activeElement !== $("billToInput")) $("billToInput").value = s.bill_to_org || "";
  if (document.activeElement !== $("autoApproveInput")) $("autoApproveInput").checked = !!s.auto_approve;
  state.selectedModel = s.hf_model || "";

  renderGuide(st);

  // Slim "next step" chip in the top bar
  const chip = $("setupChip");
  if (!essentialDone(st)) {
    chip.hidden = false;
    chip.textContent = !s.project_dir ? "📁 Next: choose a folder" : "⚙ Next: install the AI engine";
  } else {
    chip.hidden = true;
  }
  updateComposerHint();
}
$("setupChip").addEventListener("click", () => {
  state.guideDismissed = false;
  if (state.status) renderGuide(state.status);
  const btn = document.querySelector("#setupGuide [data-guide]");
  if (btn) btn.focus();
});

async function refreshStatus() {
  try { renderStatus(await api("/api/status")); }
  catch (e) { setDot($("dotToken2"), "warn"); }
}

/* ---------------- models ---------------- */
function modelOptionLabel(m) {
  const price = m.best_input_price === null && m.best_output_price === null
    ? "price n/a" : `${fmtPrice(m.best_input_price)} in / ${fmtPrice(m.best_output_price)} out per 1M`;
  return `${m.is_free ? "FREE · " : ""}${m.id} — ${price}${m.supports_tools ? "" : " · chat only"}`;
}

function populateComparePicker() {
  const direct = state.models.filter((m) => (m.provider || "huggingface") !== "opencode");
  const picker = $("comparePicker");
  const chosen = new Set([...picker.selectedOptions].map((o) => o.value));
  picker.innerHTML = "";
  for (const m of direct) {
    const o = document.createElement("option");
    o.value = m.opencode_spec || m.id; o.textContent = modelOptionLabel(m);
    if (chosen.has(o.value)) o.selected = true;
    picker.appendChild(o);
  }
  if (!chosen.size && direct.length) {
    const curSpec = state.selectedModel || "";
    const first = direct.find((m) => m.opencode_spec === curSpec) || direct[0];
    const alt = direct.find((m) => m.opencode_spec !== first.opencode_spec && m.is_free && m.supports_tools)
      || direct.find((m) => m.opencode_spec !== first.opencode_spec);
    [first, alt].filter(Boolean).forEach((m) => {
      const o = picker.querySelector(`option[value="${CSS.escape(m.opencode_spec || m.id)}"]`);
      if (o) o.selected = true;
    });
  }
}

function filteredModels() {
  const q = $("modelSearch").value.trim().toLowerCase();
  const f = $("modelFilter").value;
  return state.models.filter((m) => {
    if (f === "free" && !m.is_free) return false;
    if (f === "tools" && !m.supports_tools) return false;
    if (f === "free-tools" && !(m.is_free && m.supports_tools)) return false;
    if (q && !m.id.toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderModelCards() {
  const wrap = $("modelCards");
  const list = filteredModels();
  wrap.innerHTML = "";
  if (!list.length) {
    wrap.innerHTML = '<p class="muted">No models match. Try a different filter, or refresh the list.</p>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const m of list) {
    const card = document.createElement("div");
    card.className = "model-card";
    const price = m.best_input_price === null && m.best_output_price === null
      ? "Pricing unavailable" : `${fmtPrice(m.best_input_price)} input · ${fmtPrice(m.best_output_price)} output per 1M tokens`;
    const providers = (m.providers || []).slice(0, 6).map((p) => {
      const live = p.status === "live";
      const free = p.is_free || (p.input_price === 0 && p.output_price === 0);
      return `<span class="prov ${live ? "live" : "dead"}"><span class="pdot"></span>${esc(p.provider)} · ${free ? "FREE" : fmtPrice(p.output_price) + " out"}${live ? "" : " · down"}</span>`;
    }).join("");
    const spec = m.opencode_spec || m.id;
    const badges = [
      m.is_free
        ? '<span class="badge free">FREE</span>'
        : (m.pricing_known ? '<span class="badge paid">Paid</span>'
                           : '<span class="badge unknown">Offline · price unknown</span>'),
      m.supports_tools ? '<span class="badge tools">✓ Coding-ready</span>' : '<span class="badge chatonly">Chat only</span>',
    ].join(" ");
    card.innerHTML = `
      <div class="mc-head"><div class="mc-id">${esc(m.id)}</div><div>${badges}</div></div>
      <div class="mc-price">${esc(price)}</div>
      <div class="mc-meta">${m.context_length ? `<span class="prov">Context ${fmtCtx(m.context_length)}</span>` : ""}
        ${m.throughput ? `<span class="prov">${Math.round(m.throughput)} tok/s</span>` : ""}</div>
      <div class="providers">${providers}</div>
      ${m.note ? `<div class="mc-price">${esc(m.note)}</div>` : ""}
      <div class="mc-actions">
        <button class="btn ${state.selectedModel === spec ? "secondary" : "primary"} small" data-use="${esc(spec)}">
          ${state.selectedModel === spec ? "✓ Selected" : "Use this model"}</button>
        ${(m.provider || "huggingface") !== "opencode" ? `<button class="btn secondary small" data-test="${esc(spec)}">Test</button>` : ""}
      </div>`;
    frag.appendChild(card);
  }
  wrap.appendChild(frag);
  wrap.querySelectorAll("[data-use]").forEach((b) =>
    b.addEventListener("click", () => selectModel(b.dataset.use)));
  wrap.querySelectorAll("[data-test]").forEach((b) =>
    b.addEventListener("click", () => { preselectCompare([b.dataset.test]); openDrawer("compare"); }));
}

function renderModelsMeta(data) {
  const when = data.fetched_at ? new Date(data.fetched_at * 1000).toLocaleString() : "";
  $("modelsMeta").textContent = data.source === "live"
    ? `Live list · updated ${when}`
    : "Offline list (built-in) — refresh when online for live prices";
  const err = $("modelsError");
  if (data.error) { err.hidden = false; err.textContent = data.error; } else err.hidden = true;
  if (data.source === "fallback") {
    $("freeExplainer").innerHTML = `You're seeing the built-in <strong>offline list</strong> — live prices and
      FREE badges can't be loaded right now. Connect to the internet and click <strong>↻ Refresh list</strong>
      to load the live catalogue with real FREE models. (Built-in <code>opencode/…</code> FREE models work regardless.)`;
    return;
  }
  const freeCount = state.models.filter((m) => m.is_free).length;
  $("freeExplainer").innerHTML = freeCount
    ? `<strong>${freeCount} FREE</strong> models right now. In <strong>Auto mode</strong> the app picks one for you per task — no need to browse this list unless you want a specific model.`
    : `<strong>0 models are FREE on Hugging Face right now</strong> — but OpenCode built-in FREE models are still available (top of this list, no key needed).`;
}

async function loadModels(refresh = false) {
  const btn = $("refreshModelsBtn2");
  btn.disabled = true;
  try {
    const data = await api("/api/models" + (refresh ? "?refresh=1" : ""));
    state.models = data.models || [];
    populateComparePicker();
    renderModelCards();
    renderModelsMeta(data);
    await refreshStatus();
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function selectModel(id) {
  try {
    await api("/api/model", { method: "POST", body: { model: id } });
    state.selectedModel = id;
    renderModelCards();
    await refreshStatus();
    toast(id === "auto/free" ? "Auto (FREE) mode on — the app picks a free model per task." : `Model set to ${id}.`, "ok");
  } catch (e) { toast(e.message, "error"); }
}

$("useAutoBtn").addEventListener("click", () => selectModel("auto/free"));
$("refreshModelsBtn2").addEventListener("click", () => loadModels(true));
$("modelSearch").addEventListener("input", renderModelCards);
$("modelFilter").addEventListener("change", renderModelCards);

/* ---------------- project + file explorer ---------------- */
async function pickProject() {
  const btn = $("browseProjectBtn");
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Waiting for you to pick a folder…";
  try {
    const data = await api("/api/project/pick", { method: "POST", body: {} });
    if (data.ok) {
      toast(`Project folder: ${data.project_dir}`, "ok");
      await refreshStatus();
      await loadTree();
      $("promptInput").focus();
    } else if (data.cancelled) {
      /* user closed the dialog — nothing to do */
    } else if (data.needs_path || data.error) {
      const foot = document.querySelector(".files-foot");
      foot.classList.add("flash");
      setTimeout(() => foot.classList.remove("flash"), 2600);
      $("toggleFilesBtn").click();
      $("pathPasteInput").focus();
      toast(data.error || "Paste your project folder path in the box at the bottom of the Files panel, then click Use.", "error");
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = original;
  }
}
$("browseProjectBtn").addEventListener("click", pickProject);

async function applyPastedPath() {
  const value = $("pathPasteInput").value.trim();
  if (!value) { toast("Paste a folder path first (e.g. C:\\Users\\you\\my-app).", "error"); return; }
  try {
    const data = await api("/api/project", { method: "POST", body: { path: value } });
    $("pathPasteInput").value = "";
    toast(`Project folder: ${data.project_dir}`, "ok");
    await refreshStatus();
    await loadTree();
    $("promptInput").focus();
  } catch (err) {
    toast(err.message, "error");
  }
}
$("applyPathBtn").addEventListener("click", applyPastedPath);
$("pathPasteInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); applyPastedPath(); }
});

function renderTree(nodes) {
  const ul = document.createElement("ul");
  ul.className = "tree-list";
  for (const node of nodes) {
    const li = document.createElement("li");
    const row = document.createElement("button");
    row.type = "button";
    row.className = "tree-row";
    if (node.type === "dir") {
      row.innerHTML = `<span class="tree-arrow">▾</span><span class="tree-icon">📁</span><span>${esc(node.name)}</span>`;
      row.addEventListener("click", () => {
        const open = li.classList.toggle("closed");
        row.querySelector(".tree-arrow").textContent = open ? "▸" : "▾";
      });
    } else {
      row.innerHTML = `<span class="tree-arrow"></span><span class="tree-icon">${fileIcon(node.name)}</span><span>${esc(node.name)}</span>`;
      row.addEventListener("click", () => openFile(node.path, row));
    }
    li.appendChild(row);
    if (node.type === "dir" && node.children) {
      const childWrap = document.createElement("div");
      childWrap.className = "tree-children";
      childWrap.appendChild(renderTree(node.children));
      li.appendChild(childWrap);
      li.classList.add("dir");
    }
    ul.appendChild(li);
  }
  return ul;
}
function fileIcon(name) {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (name === "index.html" || ext === "html") return "🌐";
  if (["js", "ts", "jsx", "tsx"].includes(ext)) return "📜";
  if (["py"].includes(ext)) return "🐍";
  if (["css", "scss"].includes(ext)) return "🎨";
  if (["json"].includes(ext)) return "🧾";
  if (["md"].includes(ext)) return "📝";
  if (["png", "jpg", "jpeg", "svg", "gif", "webp"].includes(ext)) return "🖼️";
  return "📄";
}

async function loadTree() {
  const el = $("fileTree");
  const st = state.status;
  if (!st || !st.settings.project_dir) {
    el.innerHTML = `<p class="muted small pad">No folder chosen yet.</p>
      <div class="pad"><button class="btn primary small" type="button" id="chooseFolderBtn2">📁 Choose a folder…</button></div>`;
    const b = $("chooseFolderBtn2");
    if (b) b.addEventListener("click", pickProject);
    return;
  }
  try {
    const tree = await api("/api/project/tree");
    el.innerHTML = "";
    el.appendChild(renderTree(tree.children || []));
  } catch (e) {
    el.innerHTML = `<p class="muted small pad">${esc(e.message)}</p>`;
  }
}
$("refreshTreeBtn").addEventListener("click", loadTree);

async function openFile(path, rowEl) {
  document.querySelectorAll(".tree-row.selected").forEach((r) => r.classList.remove("selected"));
  if (rowEl) rowEl.classList.add("selected");
  try {
    const data = await api("/api/project/file?path=" + encodeURIComponent(path));
    state.currentFile = data.path;
    $("codeTitle").textContent = data.path;
    const lines = data.content.split("\n").slice(0, 3000);
    const view = $("codeContent");
    view.innerHTML = lines.map((line, i) =>
      `<div class="code-line"><span class="ln">${i + 1}</span><span class="lc">${esc(line) || " "}</span></div>`
    ).join("");
    view.hidden = false;
    $("codePlaceholder").hidden = true;
    switchTab("code");
  } catch (e) {
    toast(e.message, "error");
  }
}

/* ---------------- preview ---------------- */
function renderPreview(st) {
  state.previewState = st.state;
  const running = st.state === "running" && st.url;
  setDot($("previewDot"), running ? "ok" : st.state === "error" ? "bad" : st.state === "starting" ? "warn" : "");
  $("previewDot").hidden = !(running || st.state === "starting" || st.state === "error");
  const label = { idle: "Not running yet", starting: "Starting your app…", running: "Running ✓ — your app is live below", error: "Couldn't start — see details below", stopped: "Stopped" }[st.state] || st.state;
  $("previewState").textContent = st.error && st.state === "error" ? st.error : label;
  $("startStopPreviewBtn").textContent = running || st.state === "starting" ? "■ Stop preview" : "▶ Run my app";
  $("topPreviewBtn").textContent = running ? "■ Preview" : "▶ Run my app";
  const frame = $("previewFrame");
  if (running) {
    // Same-origin proxy URL ("/preview/…") is used as-is; absolute loopback
    // URLs (older servers) are retargeted for proxied preview environments.
    let src = st.url;
    if (!src.startsWith("/")) {
      try {
        const u = new URL(src);
        const m = location.hostname.match(/^(\d+)-(.+)$/);
        if (m && location.hostname.includes("e2b.app") && u.port) {
          u.hostname = `${u.port}-${m[2]}`;
          u.protocol = location.protocol;
        }
        src = u.toString();
      } catch (_) { /* keep original */ }
    }
    if (frame.src !== new URL(src, location.href).href) frame.src = src;
    frame.hidden = false;
    $("previewPlaceholder").hidden = true;
  } else {
    frame.hidden = true;
    $("previewPlaceholder").hidden = false;
  }
  const log = $("previewLog");
  const logs = (st.logs || []).slice(-8);
  log.hidden = !(logs.length && (running || st.state === "error"));
  if (!log.hidden) log.textContent = logs.join("\n");
}

let previewTimer = null;
function pollPreview() {
  clearInterval(previewTimer);
  previewTimer = setInterval(async () => {
    try {
      const st = await api("/api/preview/status");
      renderPreview(st);
      if (st.state !== "starting") clearInterval(previewTimer);
    } catch (_) { /* keep polling */ }
  }, 1500);
}

async function togglePreview() {
  const st0 = state.status;
  if (st0 && !st0.settings.project_dir) {
    toast("First choose your project folder (Step 1 in the guide above the chat).", "error");
    flashGuide(1);
    return;
  }
  switchTab("preview");
  try {
    if (state.previewState === "running" || state.previewState === "starting") {
      const st = await api("/api/preview/stop", { method: "POST", body: {} });
      renderPreview(st);
      $("previewFrame").src = "about:blank";
    } else {
      const st = await api("/api/preview/start", { method: "POST", body: {} });
      renderPreview(st);
      if (st.state === "starting") pollPreview();
    }
  } catch (e) { toast(e.message, "error"); }
}
$("startStopPreviewBtn").addEventListener("click", togglePreview);
$("previewStartBtn2").addEventListener("click", togglePreview);
$("topPreviewBtn").addEventListener("click", togglePreview);
$("refreshPreviewBtn").addEventListener("click", () => {
  const f = $("previewFrame");
  if (!f.hidden && f.src) f.src = f.src;
});

/* ---------------- chat & activity ---------------- */
function appendMessage(msg) {
  const empty = $("emptyState");
  if (empty) empty.remove();
  const el = document.createElement("div");
  el.className = "msg " + msg.role + (msg.error ? " error" : "");
  el.innerHTML = msg.role === "assistant" ? renderMd(msg.text) : `<div>${esc(msg.text)}</div>`;
  const meta = document.createElement("div");
  meta.className = "msg-meta";
  meta.textContent = fmtTime(msg.ts);
  el.appendChild(meta);
  $("messages").appendChild(el);
  $("messages").scrollTop = $("messages").scrollHeight;
}

const TOOL_ICONS = {
  read: "📖", edit: "✏️", write: "📝", patch: "🩹", bash: "💻", grep: "🔍",
  glob: "🗂️", list: "📁", ls: "📁", task: "🤖", webfetch: "🌐", todowrite: "✅",
};
function appendActivity(entry) {
  const list = $("activityList");
  const placeholder = list.querySelector("p.muted");
  if (placeholder) placeholder.remove();
  const el = document.createElement("div");
  el.className = "act " + entry.kind;
  const icon = entry.kind === "error" ? "⚠️"
    : entry.kind === "tool" ? (TOOL_ICONS[entry.tool] || "🔧")
    : entry.kind === "step" ? "⟳" : "ℹ️";
  el.innerHTML = `<span class="icon">${icon}</span><span>${esc(entry.text)}</span>`;
  list.appendChild(el);
  while (list.children.length > 300) list.firstChild.remove();
  if (activityOpen) list.scrollTop = list.scrollHeight;
}

function setRunning(running) {
  state.running = running;
  $("sendBtn").hidden = running;
  $("stopBtn").hidden = !running;
  $("runSpinner").hidden = !running;
  $("promptInput").disabled = running;
  updateComposerHint();
}

let pollFailures = 0;
async function pollOnce() {
  try {
    const q = `activity_since=${state.activitySeq}&msg_since=${state.msgSeq}`;
    const data = await api("/api/poll?" + q);
    pollFailures = 0;
    for (const m of data.messages || []) appendMessage(m);
    if ((data.messages || []).length) state.msgSeq = data.messages_seq;
    for (const a of data.activity || []) appendActivity(a);
    if ((data.activity || []).length) state.activitySeq = data.activity_seq;
    if (Boolean(data.opencode_installing) !== state.installing) await refreshStatus();
    const was = state.wasRunning;
    setRunning(!!data.running);
    state.wasRunning = !!data.running;
    if (was && !data.running) {
      // Task finished: refresh files/preview so changes are visible.
      loadTree();
      if (state.currentFile) openFile(state.currentFile);
      try { renderPreview(await api("/api/preview/status")); } catch (_) {}
      $("promptInput").focus();
    }
  } catch (_) {
    pollFailures += 1;
    // Failsafe: never leave the chat box stuck disabled.
    if (state.running && pollFailures >= 5) {
      pollFailures = 0;
      setRunning(false);
      state.wasRunning = false;
      toast("The app lost connection while the AI was working. Your files are safe on disk — if the AI seems stuck, reopen this app window.", "error");
    }
  }
}
setInterval(pollOnce, 1200);

async function sendTask(text) {
  const prompt = (typeof text === "string" ? text : $("promptInput").value).trim();
  if (!prompt || state.running) return;
  const st = state.status;
  if (st) {
    if (!st.settings.project_dir) {
      toast("First, choose your project folder — see Step 1 in the guide above the chat.", "error");
      flashGuide(1);
      const b = document.querySelector('#setupGuide [data-guide="pick"]') || $("browseProjectBtn");
      if (b) b.focus();
      return;
    }
    if (!st.opencode.found && !st.opencode.pending) {
      toast("The AI engine isn't installed yet — click “Install for me” in Step 2 of the guide above the chat.", "error");
      flashGuide(2);
      const b = document.querySelector('#setupGuide [data-guide="install"]');
      if (b) b.focus();
      return;
    }
  }
  try {
    await api("/api/task", { method: "POST", body: { prompt, agent: $("agentSelect").value } });
    if (typeof text !== "string") {
      $("promptInput").value = "";
      $("promptInput").style.height = "";
    }
    setRunning(true);
    await pollOnce();
  } catch (e) {
    const msg = e.message || "";
    if (/opencode|AI engine/i.test(msg)) {
      toast("The AI engine isn't installed yet — install it in Step 2 of the guide above the chat, then send again.", "error");
      flashGuide(2);
    } else if (/project folder/i.test(msg)) {
      toast("First, choose your project folder — see Step 1 in the guide above the chat.", "error");
      flashGuide(1);
    } else {
      toast(msg, "error");
    }
  }
}
$("sendBtn").addEventListener("click", () => sendTask());
$("promptInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendTask(); }
});
$("promptInput").addEventListener("input", (e) => {
  const el = e.target;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, 170) + "px";
});
document.querySelectorAll("[data-quick]").forEach((b) =>
  b.addEventListener("click", () => sendTask(b.dataset.quick)));
$("stopBtn").addEventListener("click", async () => {
  try { await api("/api/task/stop", { method: "POST", body: {} }); toast("Stop requested…"); }
  catch (e) { toast(e.message, "error"); }
});
$("agentSelect").addEventListener("change", async (e) => {
  try { await api("/api/settings", { method: "POST", body: { agent: e.target.value } }); }
  catch (_) { /* non-critical */ }
});

/* ---------------- compare ---------------- */
function preselectCompare(ids) {
  const picker = $("comparePicker");
  [...picker.options].forEach((o) => { o.selected = ids.includes(o.value); });
}
$("comparePicker").addEventListener("change", (e) => {
  const selected = [...e.target.selectedOptions];
  if (selected.length > 3) {
    selected.slice(3).forEach((o) => { o.selected = false; });
    toast("You can compare up to 3 models at once.", "error");
  }
});

async function runCompare() {
  if (state.compareBusy) return;
  const models = [...$("comparePicker").selectedOptions].map((o) => o.value).slice(0, 3);
  const prompt = $("comparePrompt").value.trim();
  if (!models.length) { toast("Pick at least one model above.", "error"); return; }
  if (!prompt) { toast("Type a test prompt first.", "error"); return; }
  state.compareBusy = true;
  $("runCompareBtn").disabled = true;
  $("runCompareBtn").textContent = "Testing…";
  $("compareResults").innerHTML = "";
  try {
    const data = await api("/api/compare", { method: "POST", body: { models, prompt } });
    const grid = $("compareResults");
    for (const r of data.results || []) {
      const card = document.createElement("div");
      card.className = "card cmp-card";
      const metaBits = [];
      if (r.ok) {
        if (r.latency_ms !== null && r.latency_ms !== undefined) metaBits.push(`⏱ ${r.latency_ms} ms`);
        metaBits.push(`💲 ≈ ${fmtCost(r.approx_cost_usd)}`);
        if (r.prompt_tokens !== null && r.prompt_tokens !== undefined)
          metaBits.push(`🔢 ${r.prompt_tokens} → ${r.completion_tokens} tokens`);
        if (r.is_free) metaBits.push("🆓 FREE provider");
      }
      card.innerHTML = `
        <div class="cmp-head"><div class="mc-id">${esc(r.model)}</div>
          ${r.is_free ? '<span class="badge free">FREE</span>' : ""}</div>
        <div class="cmp-meta">${metaBits.join(" · ")}</div>
        <div class="cmp-body ${r.ok ? "" : "error"}">${esc(r.ok ? r.text : "⚠ " + (r.error || "Failed"))}</div>`;
      grid.appendChild(card);
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    state.compareBusy = false;
    $("runCompareBtn").disabled = false;
    $("runCompareBtn").textContent = "Run comparison";
  }
}
$("runCompareBtn").addEventListener("click", runCompare);

/* ---------------- settings handlers ---------------- */
$("saveTokenBtn").addEventListener("click", async () => {
  const token = $("tokenInput").value;
  if (!token.trim()) { toast("Paste your Hugging Face token first.", "error"); return; }
  $("saveTokenBtn").disabled = true;
  try {
    const data = await api("/api/token", { method: "POST", body: { token } });
    $("tokenInput").value = "";
    await refreshStatus();
    toast(data.warning || `Token saved — connected as ${data.user || "your account"}.`, data.warning ? "" : "ok");
  } catch (e) { toast(e.message, "error"); }
  finally { $("saveTokenBtn").disabled = false; }
});
$("validateTokenBtn").addEventListener("click", async () => {
  try {
    const data = await api("/api/token/validate", { method: "POST", body: {} });
    toast(`Token works — connected as ${data.user}.`, "ok");
  } catch (e) { toast(e.message, "error"); }
});
$("removeTokenBtn").addEventListener("click", async () => {
  if (!confirm("Remove the saved Hugging Face token from this app (and from OpenCode)?")) return;
  try {
    await api("/api/token/remove", { method: "POST", body: {} });
    toast("Token removed.");
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
});
$("saveOrTokenBtn").addEventListener("click", async () => {
  const token = $("orTokenInput").value;
  if (!token.trim()) { toast("Paste your OpenRouter API key first.", "error"); return; }
  $("saveOrTokenBtn").disabled = true;
  try {
    const data = await api("/api/openrouter-token", { method: "POST", body: { token } });
    $("orTokenInput").value = "";
    await refreshStatus();
    toast(data.warning || "OpenRouter key saved — FREE models unlocked.", data.warning ? "" : "ok");
  } catch (e) { toast(e.message, "error"); }
  finally { $("saveOrTokenBtn").disabled = false; }
});
$("validateOrTokenBtn").addEventListener("click", async () => {
  try {
    const data = await api("/api/openrouter-token/validate", { method: "POST", body: {} });
    toast(`OpenRouter key works (${data.label}).`, "ok");
  } catch (e) { toast(e.message, "error"); }
});
$("removeOrTokenBtn").addEventListener("click", async () => {
  if (!confirm("Remove the saved OpenRouter key from this app (and from OpenCode)?")) return;
  try {
    await api("/api/openrouter-token/remove", { method: "POST", body: {} });
    toast("OpenRouter key removed.");
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
});
$("detectOpenCodeBtn").addEventListener("click", async () => {
  $("detectOpenCodeBtn").disabled = true;
  try {
    const info = await api("/api/opencode/detect", {
      method: "POST", body: { path: $("opencodePathInput").value.trim() },
    });
    toast(info.found ? `AI engine found (OpenCode ${info.version}).` : (info.error || "AI engine not found."), info.found ? "ok" : "error");
    await refreshStatus();
    if (state.status) renderGuide(state.status);
  } catch (e) { toast(e.message, "error"); }
  finally { $("detectOpenCodeBtn").disabled = false; }
});

async function installOpencode() {
  try {
    await api("/api/opencode/install", { method: "POST", body: {} });
    state.guideDismissed = false;
    toast("Installing the AI engine… watch “What the AI is doing” at the bottom. This can take a minute.", "ok");
    closeDrawer();
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
}
$("installOpenCodeBtn").addEventListener("click", installOpencode);

$("savePrefsBtn").addEventListener("click", async () => {
  try {
    await api("/api/settings", {
      method: "POST",
      body: {
        bill_to_org: $("billToInput").value.trim(),
        auto_approve: $("autoApproveInput").checked,
        agent: $("agentSelect").value,
      },
    });
    toast("Preferences saved.", "ok");
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
});

/* ---------------- self-test ("Check that everything works") ---------------- */
async function runSelfTest(closeDrawerFirst) {
  const box = $("selfTestResults");
  box.hidden = false;
  box.innerHTML = '<p class="muted small">🧪 Checking everything…</p>';
  if (closeDrawerFirst) closeDrawer();
  if (rightW === 0) togglePanel("right");
  try {
    const data = await api("/api/selftest", { method: "POST", body: {} });
    const icons = { pass: "✅", fail: "⚠️", info: "ℹ️" };
    box.innerHTML =
      '<div class="selftest-head"><strong>🧪 Check-up results</strong>' +
      '<button class="btn ghost small" type="button" id="selfTestClose">✕</button></div>' +
      (data.checks || []).map((c) =>
        `<div class="selftest-row ${esc(c.status)}"><span class="st-icon">${icons[c.status] || "•"}</span>` +
        `<span><strong>${esc(c.label)}</strong><br><span class="muted small">${esc(c.detail)}</span></span></div>`
      ).join("") +
      `<p class="selftest-summary">${esc(data.summary || "")}</p>`;
    $("selfTestClose").addEventListener("click", () => { box.hidden = true; });
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    await refreshStatus();
  } catch (e) {
    box.innerHTML = `<p class="small">⚠️ The check-up couldn't finish: ${esc(e.message)}</p>`;
  }
}
$("selfTestBtn").addEventListener("click", () => runSelfTest(false));
$("selfTestBtn2").addEventListener("click", () => runSelfTest(true));

/* ---------------- boot ---------------- */
(async function boot() {
  await refreshStatus();
  await loadModels(false);
  await loadTree();
  await pollOnce();
  try { renderPreview(await api("/api/preview/status")); } catch (_) {}
  setInterval(refreshStatus, 8000);
  // Put the cursor where the user should act first.
  const st = state.status;
  if (st && essentialDone(st)) {
    $("promptInput").focus();
  } else {
    const btn = document.querySelector("#setupGuide [data-guide]");
    if (btn) btn.focus();
  }
})();
