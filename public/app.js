"use strict";
/* AI Coding Assistant — preview-first workspace frontend. Plain JS, loopback API only. */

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
  savedContent: "",
  dirty: false,
  previewState: "idle",
  lastPreviewError: "",
  selectedTemplate: "webapp",
  entryMode: null,
  deleteArmed: false,
  deleteTimer: null,
  promptedNoApp: false,
  lastOpencodeKey: "",
  demoOpen: false,
  demoSize: "desktop",
  previewUrl: "",
  previewProject: "",
  tplSelectedId: "blog",
  tplThemeId: "blue-gold",
  tplPages: ["Home", "Blog", "About", "Contact"],
  tplPromptEdited: false,
};

const EMPTY_CHAT_HTML = `
  <div class="empty-state" id="emptyState">
    <div class="empty-icon">💡</div>
    <h3>Turn your idea into a working app</h3>
    <p>No coding experience needed. Pick a visual website look below, follow the 4-step guide, or describe your idea in plain English.</p>
    <div class="empty-cta-row">
      <button class="btn primary small" type="button" id="emptyTemplatesBtn">🎨 Website Templates</button>
      <button class="btn secondary small" type="button" id="emptyGuideBtn">🧭 Step-by-Step Guide</button>
    </div>
    <div class="starter-ideas">
      <button class="starter-btn" type="button" data-open-template="blog">📰 Start a Blog Website (with visual preview)</button>
      <button class="starter-btn" type="button" data-open-template="business">🏢 Build a Small Business Website</button>
      <button class="starter-btn" type="button" data-open-template="store">🛍️ Create an Online Shop with Cart</button>
      <button class="starter-btn" type="button" data-quick="Review my app files, fix any bugs or broken links, and make sure everything works smoothly.">🧪 Check &amp; fix my current app</button>
    </div>
  </div>`;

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
  setTimeout(() => el.remove(), kind === "error" ? 9000 : 5000);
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

/* ---------------- center tabs: Preview (default) / Code ---------------- */
function switchTab(name) {
  $("codePane").hidden = name !== "code";
  $("previewPane").hidden = name !== "preview";
  $("tabCodeBtn").classList.toggle("active", name === "code");
  $("tabPreviewBtn").classList.toggle("active", name === "preview");
}
$("tabCodeBtn").addEventListener("click", () => switchTab("code"));
$("tabPreviewBtn").addEventListener("click", () => {
  switchTab("preview");
  if (state.status?.settings?.project_dir && (state.previewState === "idle" || state.previewState === "stopped")) {
    startPreviewForProject(false);
  }
});

/* ---------------- collapsible + resizable panels ---------------- */
const ws = $("workspace");
let leftW = 230, rightW = 370; // Files panel open by default for coding
function applyWidths() {
  ws.style.setProperty("--leftw", leftW + "px");
  ws.style.setProperty("--rightw", rightW + "px");
  const collapsed = leftW === 0;
  ws.classList.toggle("files-collapsed", collapsed);
  $("filesPanel").style.display = collapsed ? "none" : "";
  $("handleLeft").style.display = collapsed ? "none" : "";
}
function togglePanel(which) {
  if (which === "left") {
    leftW = leftW === 0 ? 230 : 0;
  } else {
    const hidden = rightW === 0;
    rightW = hidden ? 370 : 0;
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
        leftW = Math.min(420, Math.max(170, ev.clientX - rect.left));
      } else {
        rightW = Math.min(560, Math.max(280, rect.right - ev.clientX));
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

/* ---------------- status ---------------- */
function setDot(el, cls) { if (el) el.className = "dot" + (cls ? " " + cls : ""); }

function updateUndoUi(canUndo, undoLabel, running) {
  const btn = $("undoBtn");
  if (!btn) return;
  btn.hidden = !canUndo;
  btn.disabled = !!running;
  btn.title = undoLabel
    ? `Restore your app to before: "${undoLabel}"`
    : "Restore your app to before the last AI change";
}

function renderStatus(st) {
  state.status = st;
  const s = st.settings;
  setDot($("dotToken2"), st.has_token ? "ok" : "bad");
  $("tokenStatus").textContent = st.has_token
    ? `Token saved (${st.token_storage}).` : "No HF token saved.";
  if ($("tokenStorageNote") && st.token_storage) {
    const isEncrypted = /\bencrypted\b/i.test(st.token_storage) && !/not encrypted/i.test(st.token_storage);
    $("tokenStorageNote").textContent = isEncrypted
      ? `🔒 Stored ${st.token_storage}, never shown again.`
      : `🔐 Stored in ${st.token_storage}, never shown again.`;
  }
  if ($("dotOrToken")) {
    setDot($("dotOrToken"), st.has_openrouter_token ? "ok" : "");
    $("orTokenStatus").textContent = st.has_openrouter_token
      ? "OpenRouter key saved — its FREE models are unlocked."
      : "No OpenRouter key saved (only needed for OpenRouter :free models).";
  }
  if ($("dotGhToken")) {
    setDot($("dotGhToken"), st.has_github_token ? "ok" : "");
    $("ghTokenStatus").textContent = st.has_github_token
      ? `✓ GitHub token saved & active (${st.token_storage}) — reused automatically for private imports.`
      : "No GitHub token saved (only needed for private repositories).";
  }
  syncGithubCloneTokenUI();
  const oc = st.opencode;
  const ocKey = `${oc.found ? 1 : 0}:${oc.pending ? 1 : 0}`;
  if (state.lastOpencodeKey !== ocKey) {
    state.lastOpencodeKey = ocKey;
    if (state.models.length) {
      populateModelSelects();
      renderModelCards();
    }
  }
  setDot($("dotOpenCode"), oc.pending ? "warn" : oc.found ? "ok" : "bad");
  $("sideOpenCode").textContent = oc.pending ? "OpenCode: checking…"
    : oc.found ? `OpenCode ${oc.version || ""}`.trim() : "Built-in AI builder active";
  setDot($("dotOpenCode2"), oc.pending ? "warn" : oc.found ? "ok" : "warn");
  $("opencodeStatus").textContent = oc.pending ? "Checking for OpenCode…"
    : oc.found ? `OpenCode ${oc.version} found at ${oc.path}` : "OpenCode not installed (using built-in AI builder when a key is saved).";
  if ($("installOpenCodeBtn")) {
    $("installOpenCodeBtn").disabled = st.opencode_installing;
    $("installOpenCodeBtn").textContent = st.opencode_installing ? "Installing OpenCode…" : "Install OpenCode via npm";
  }
  $("opencodeHint").textContent = st.opencode_installing ? "Watch Activity below for progress." : "";
  if (document.activeElement !== $("opencodePathInput")) {
    $("opencodePathInput").value = s.opencode_path || "";
  }
  const mm = st.models_meta;
  if (mm) {
    setDot($("dotModels"), "ok");
    $("sideModels").textContent = `${mm.count} models (${mm.free_count} FREE)`;
  }
  const switcher = $("appSwitcher");
  if (switcher && s.project_dir && [...switcher.options].some((o) => o.value === s.project_dir)) {
    switcher.value = s.project_dir;
  }
  if (document.activeElement !== $("modelSelect")) $("modelSelect").value = s.hf_model || "";
  if (document.activeElement !== $("agentSelect")) $("agentSelect").value = s.agent || "build";
  if (document.activeElement !== $("billToInput")) $("billToInput").value = s.bill_to_org || "";
  if (document.activeElement !== $("autoApproveInput")) $("autoApproveInput").checked = !!s.auto_approve;
  state.selectedModel = s.hf_model || "";

  updateUndoUi(!!st.can_undo, st.undo_label || "", !!st.running);

  // Slim setup chip — prompt for app name or AI key when needed.
  const chip = $("setupChip");
  if (!s.project_dir) {
    chip.hidden = false; chip.textContent = "✨ Name your new app";
  } else if (!oc.found && !oc.pending && !st.has_token && !st.has_openrouter_token) {
    chip.hidden = false; chip.textContent = "🔑 Add free AI key";
  } else {
    chip.hidden = true;
  }
  updateComposerHint();
}
$("setupChip").addEventListener("click", () => {
  const st = state.status;
  if (st && !st.settings.project_dir) openNewAppModal();
  else openDrawer("settings");
});

function updateComposerHint() {
  const st = state.status;
  if (!st) return;
  const s = st.settings;
  const bits = [];
  if (s.hf_model === "auto/free") bits.push("🤖 Auto FREE");
  else bits.push(s.hf_model ? `Model: ${s.hf_model.split("/").slice(1).join("/") || s.hf_model}` : "Auto (FREE)");
  bits.push(s.project_dir ? s.project_dir.split(/[\\/]/).pop() : "No app chosen");
  const isHfModel = !s.hf_model || s.hf_model.startsWith("huggingface/");
  const isOrModel = (s.hf_model || "").startsWith("openrouter/");
  if (!st.has_token && isHfModel) bits.push("HF token in ⚙");
  if (!st.has_openrouter_token && isOrModel) bits.push("OpenRouter key in ⚙");
  if (!st.opencode.found && !st.opencode.pending) {
    bits.push(st.has_token || st.has_openrouter_token ? "Built-in AI ready" : "Add free OpenRouter key in ⚙");
  }
  $("composerHint").textContent = bits.join(" · ");
}

async function refreshStatus() {
  try { renderStatus(await api("/api/status")); }
  catch (e) { setDot($("dotToken2"), "warn"); }
}

/* ---------------- models ---------------- */
function modelOptionLabel(m) {
  const price = m.best_input_price === null && m.best_output_price === null
    ? "price n/a" : `${fmtPrice(m.best_input_price)} in / ${fmtPrice(m.best_output_price)} out per 1M`;
  const oc = state.status?.opencode;
  const needsOc = oc && !oc.found && !oc.pending && m.provider === "opencode" ? " · requires OpenCode" : "";
  return `${m.is_free ? "FREE · " : ""}${m.id} — ${price}${m.supports_tools ? "" : " · chat only"}${needsOc}`;
}

function populateModelSelects() {
  const sel = $("modelSelect");
  const current = state.selectedModel || sel.value;
  sel.innerHTML = "";
  const autoOpt = document.createElement("option");
  autoOpt.value = "auto/free";
  autoOpt.textContent = "🤖 Auto (FREE) — app picks an available free model";
  sel.appendChild(autoOpt);
  const oc = state.status?.opencode;
  const ocMissing = !!(oc && !oc.found && !oc.pending);
  const ordered = ocMissing
    ? [...state.models].sort((a, b) => {
        const rank = (m) => (m.provider === "opencode" ? 2 : m.is_free ? 0 : 1);
        return rank(a) - rank(b);
      })
    : state.models;
  for (const m of ordered) {
    const o = document.createElement("option");
    o.value = m.opencode_spec || m.id; o.textContent = modelOptionLabel(m);
    sel.appendChild(o);
  }
  sel.value = current && [...sel.options].some((o) => o.value === current) ? current : "auto/free";

  // Compare/Test calls provider APIs directly (HF + OpenRouter).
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
  const oc = state.status?.opencode;
  const ocMissing = !!(oc && !oc.found && !oc.pending);
  const ordered = ocMissing
    ? [...list].sort((a, b) => {
        const rank = (m) => (m.provider === "opencode" ? 2 : m.is_free ? 0 : 1);
        return rank(a) - rank(b);
      })
    : list;
  const frag = document.createDocumentFragment();
  for (const m of ordered) {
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
    const isOcUnavailable = ocMissing && m.provider === "opencode";
    const badges = [
      m.is_free
        ? '<span class="badge free">FREE</span>'
        : (m.pricing_known ? '<span class="badge paid">Paid</span>'
                           : '<span class="badge unknown">Offline · price unknown</span>'),
      m.supports_tools ? '<span class="badge tools">✓ Tool use (coding)</span>' : '<span class="badge chatonly">Chat only</span>',
      isOcUnavailable ? '<span class="badge chatonly">Needs OpenCode</span>' : "",
    ].filter(Boolean).join(" ");
    const noteText = isOcUnavailable
      ? "Requires OpenCode CLI (not installed on this server). Use an OpenRouter :free model instead — works directly here with a free key."
      : (m.note || "");
    card.innerHTML = `
      <div class="mc-head"><div class="mc-id">${esc(m.id)}</div><div>${badges}</div></div>
      <div class="mc-price">${esc(price)}</div>
      <div class="mc-meta">${m.context_length ? `<span class="prov">Context ${fmtCtx(m.context_length)}</span>` : ""}
        ${m.throughput ? `<span class="prov">${Math.round(m.throughput)} tok/s</span>` : ""}</div>
      <div class="providers">${providers}</div>
      ${noteText ? `<div class="mc-price">${esc(noteText)}</div>` : ""}
      <div class="mc-actions">
        <button class="btn ${state.selectedModel === spec ? "secondary" : "primary"} small" data-use="${esc(spec)}">
          ${state.selectedModel === spec ? "✓ Selected" : (isOcUnavailable ? "Select (needs OpenCode)" : "Use this model")}</button>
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
  const hfFree = state.models.filter((m) => (m.provider || "huggingface") === "huggingface" && m.is_free).length;
  const orFree = state.models.filter((m) => m.provider === "openrouter" && m.is_free).length;
  const ocFree = state.models.filter((m) => m.provider === "opencode" && m.is_free).length;
  const oc = state.status?.opencode;
  const ocMissing = !!(oc && !oc.found && !oc.pending);
  const parts = [];
  if (orFree) parts.push(`<strong>${orFree} FREE on OpenRouter</strong> (works here with a free key, no card needed)`);
  if (hfFree) parts.push(`<strong>${hfFree} FREE on Hugging Face</strong>`);
  else parts.push(`<strong>0 FREE on Hugging Face right now</strong> (all HF Inference Providers models currently require paid credits)`);
  if (ocFree) {
    parts.push(ocMissing
      ? `${ocFree} OpenCode-only (not installed on this server)`
      : `${ocFree} FREE in OpenCode (no key needed)`);
  }
  $("freeExplainer").innerHTML = parts.join(" · ");
  if (orFree && !state.status?.has_openrouter_token) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn primary small";
    btn.style.marginLeft = "8px";
    btn.textContent = "🔑 Add free OpenRouter key";
    btn.addEventListener("click", () => {
      openDrawer("settings");
      setTimeout(() => $("orTokenInput")?.focus(), 80);
    });
    $("freeExplainer").appendChild(btn);
  }
}

async function loadModels(refresh = false) {
  const btns = [$("refreshModelsBtn"), $("refreshModelsBtn2")];
  btns.forEach((b) => { b.disabled = true; });
  try {
    const data = await api("/api/models" + (refresh ? "?refresh=1" : ""));
    state.models = data.models || [];
    populateModelSelects();
    renderModelCards();
    renderModelsMeta(data);
    await refreshStatus();
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btns.forEach((b) => { b.disabled = false; });
  }
}

async function selectModel(id) {
  try {
    await api("/api/model", { method: "POST", body: { model: id } });
    state.selectedModel = id;
    $("modelSelect").value = id;
    renderModelCards();
    await refreshStatus();
    toast(id === "auto/free" ? "Auto (FREE) mode on — the app picks a free model per task." : `Model set to ${id}.`, "ok");
  } catch (e) { toast(e.message, "error"); }
}

$("modelSelect").addEventListener("change", (e) => selectModel(e.target.value));
$("refreshModelsBtn").addEventListener("click", () => loadModels(true));
$("refreshModelsBtn2").addEventListener("click", () => loadModels(true));
$("modelSearch").addEventListener("input", renderModelCards);
$("modelFilter").addEventListener("change", renderModelCards);

/* ---------------- projects + New App modal + file explorer ---------------- */
function toAppSlug(raw) {
  return (raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "my-new-app";
}

function updateNewAppFolderPreview() {
  const el = $("newAppFolderPreview");
  if (!el) return;
  const slug = toAppSlug($("newAppName")?.value || "");
  el.innerHTML = `Folder created automatically: <code>workspace/${esc(slug)}/</code>`;
}

async function loadWorkspaceProjects() {
  try {
    const data = await api("/api/projects");
    const projects = data.projects || [];
    const curDir = state.status?.settings?.project_dir || "";
    const switcher = $("appSwitcher");
    if (switcher) {
      switcher.innerHTML = "";
      if (!projects.length) {
        const emptyOpt = document.createElement("option");
        emptyOpt.value = "";
        emptyOpt.textContent = "No app yet — click + New App";
        switcher.appendChild(emptyOpt);
      } else {
        if (!curDir) {
          const promptOpt = document.createElement("option");
          promptOpt.value = "";
          promptOpt.textContent = "Choose an app…";
          switcher.appendChild(promptOpt);
        }
        for (const p of projects) {
          const opt = document.createElement("option");
          opt.value = p.path;
          opt.textContent = p.name;
          switcher.appendChild(opt);
        }
      }
      const newOpt = document.createElement("option");
      newOpt.value = "__new__";
      newOpt.textContent = "+ Create new app…";
      switcher.appendChild(newOpt);
      if (curDir && [...switcher.options].some((o) => o.value === curDir)) {
        switcher.value = curDir;
      } else if (!curDir) {
        switcher.value = "";
      }
    }
    const listWrap = $("existingProjectsList");
    const wrap = $("existingProjectsWrap");
    if (listWrap && wrap) {
      listWrap.innerHTML = "";
      wrap.hidden = !projects.length;
      for (const p of projects) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "btn secondary small";
        btn.textContent = p.name;
        btn.addEventListener("click", async () => {
          closeNewAppModal();
          await switchProjectPath(p.path);
        });
        listWrap.appendChild(btn);
      }
    }
  } catch (_) { /* non-critical */ }
}

async function openStarterFileFromTree() {
  try {
    const tree = await api("/api/project/tree");
    const files = (tree.children || []).filter((n) => n.type === "file");
    const pick =
      files.find((f) => f.name === "index.html") ||
      files.find((f) => f.name === "app.js" || f.name === "main.js" || f.name === "main.ts") ||
      files[0];
    if (pick) {
      await openFile(pick.path, null, true);
    } else {
      clearEditor();
    }
  } catch (_) {
    clearEditor();
  }
}

async function switchProjectPath(projectPath) {
  const data = await api("/api/project", { method: "POST", body: { path: projectPath } });
  const appName = data.app_name || data.project_dir.split(/[\\/]/).pop();
  toast(`Opened app: ${appName}`, "ok");
  clearEditor();
  await refreshStatus();
  await loadWorkspaceProjects();
  await loadTree();
  await openStarterFileFromTree();
  if (leftW === 0) {
    leftW = 230;
    applyWidths();
  }
  switchTab("code");
  // Start preview quietly in the background so Live Preview tab is ready instantly
  startPreviewQuietly(true);
}

$("appSwitcher")?.addEventListener("change", async (e) => {
  const value = e.target.value;
  if (value === "__new__") {
    e.target.value = state.status?.settings?.project_dir || "";
    openNewAppModal("template");
    return;
  }
  if (!value) return;
  try {
    await switchProjectPath(value);
  } catch (err) {
    toast(err.message, "error");
    await refreshStatus();
  }
});

function switchNewAppPane(pane) {
  const isGh = pane === "github";
  $("modalTabTemplate").classList.toggle("active", !isGh);
  $("modalTabGithub").classList.toggle("active", isGh);
  $("modalPaneTemplate").hidden = isGh;
  $("modalPaneGithub").hidden = !isGh;
}
$("modalTabTemplate").addEventListener("click", () => switchNewAppPane("template"));
$("modalTabGithub").addEventListener("click", () => switchNewAppPane("github"));

function openNewAppModal(defaultPane = "template") {
  $("newAppName").value = "";
  updateNewAppFolderPreview();
  $("cloneUrlInput").value = "";
  $("cloneTokenInput").value = "";
  if ($("saveCloneTokenWrap")) $("saveCloneTokenWrap").hidden = true;
  if ($("saveCloneTokenCheck")) $("saveCloneTokenCheck").checked = true;
  syncGithubCloneTokenUI(false);
  if ($("cloneStatusMsg")) { $("cloneStatusMsg").hidden = true; $("cloneStatusMsg").textContent = ""; }
  if ($("cloneErrorMsg")) { $("cloneErrorMsg").hidden = true; $("cloneErrorMsg").textContent = ""; }
  switchNewAppPane(defaultPane);
  updateWebsiteTemplateHelper();
  $("newAppBackdrop").hidden = false;
  $("newAppModal").hidden = false;
  loadWorkspaceProjects();
  setTimeout(() => (defaultPane === "github" ? $("cloneUrlInput") : $("newAppName")).focus(), 20);
}
function closeNewAppModal() {
  $("newAppBackdrop").hidden = true;
  $("newAppModal").hidden = true;
}
$("newAppBtn").addEventListener("click", () => openNewAppModal("template"));
$("placeholderNewAppBtn").addEventListener("click", () => openNewAppModal("template"));
$("codeNewAppBtn")?.addEventListener("click", () => openNewAppModal("template"));
$("newAppClose").addEventListener("click", closeNewAppModal);
$("newAppCancelBtn").addEventListener("click", closeNewAppModal);
$("cloneCancelBtn").addEventListener("click", closeNewAppModal);
$("newAppBackdrop").addEventListener("click", closeNewAppModal);
$("newAppName")?.addEventListener("input", updateNewAppFolderPreview);

document.querySelectorAll(".tpl-card").forEach((card) => {
  card.addEventListener("click", () => {
    document.querySelectorAll(".tpl-card").forEach((c) => c.classList.remove("selected"));
    card.classList.add("selected");
    state.selectedTemplate = card.dataset.tpl || "webapp";
    updateWebsiteTemplateHelper();
  });
});

async function createNewApp() {
  const rawName = $("newAppName").value.trim();
  if (!rawName) {
    toast("Type a name for your app first.", "error");
    $("newAppName").focus();
    return;
  }
  const btn = $("createNewAppBtn");
  btn.disabled = true;
  try {
    const data = await api("/api/project/new", {
      method: "POST",
      body: { name: rawName, template: state.selectedTemplate },
    });
    closeNewAppModal();
    clearEditor();
    toast(`Created "${rawName}" folder automatically!`, "ok");
    await refreshStatus();
    await loadWorkspaceProjects();
    await loadTree();
    if (leftW === 0) {
      leftW = 230;
      applyWidths();
    }
    await openStarterFileFromTree();
    switchTab("code");
    startPreviewQuietly(true);
    if (state.selectedTemplate === "website" && typeof window.AA_BUILD_TEMPLATE_PROMPT === "function") {
      const tpl = getSelectedTemplateObj();
      const starterPrompt = window.AA_BUILD_TEMPLATE_PROMPT({
        templateId: tpl.id,
        themeId: state.tplThemeId,
        siteName: rawName,
        pages: tpl.defaultPages,
        extraIdea: "",
      });
      $("promptInput").value = starterPrompt;
      setTimeout(() => $("promptInput").focus(), 40);
      toast(`Starter "${tpl.name}" prompt is ready — review it and click Run ➤ to build it!`, "ok");
    }
    return data;
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
  }
}
$("createNewAppBtn").addEventListener("click", createNewApp);
$("newAppName").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); createNewApp(); }
});

function syncGithubCloneTokenUI(forceOverrideInput) {
  const hasSaved = !!state.status?.has_github_token;
  const savedCard = $("githubCloneSavedCard");
  const fieldWrap = $("cloneTokenFieldWrap");
  const changeBtn = $("changeCloneTokenBtn");
  if (!savedCard || !fieldWrap) return;
  const typing = ($("cloneTokenInput")?.value || "").trim().length > 0;
  const showOverride = forceOverrideInput !== undefined ? forceOverrideInput : typing;
  if (hasSaved) {
    savedCard.hidden = false;
    fieldWrap.hidden = !showOverride;
    if (changeBtn) changeBtn.textContent = showOverride ? "Use saved token" : "Use different token";
  } else {
    savedCard.hidden = true;
    fieldWrap.hidden = false;
  }
}
$("changeCloneTokenBtn")?.addEventListener("click", () => {
  const fieldWrap = $("cloneTokenFieldWrap");
  const currentlyHidden = !!fieldWrap?.hidden;
  if (!currentlyHidden && $("cloneTokenInput")) {
    $("cloneTokenInput").value = "";
    if ($("saveCloneTokenWrap")) $("saveCloneTokenWrap").hidden = true;
  }
  syncGithubCloneTokenUI(currentlyHidden);
  if (currentlyHidden) setTimeout(() => $("cloneTokenInput")?.focus(), 20);
});
$("cloneTokenInput")?.addEventListener("input", () => {
  const hasTyped = $("cloneTokenInput").value.trim().length > 0;
  if ($("saveCloneTokenWrap")) $("saveCloneTokenWrap").hidden = !hasTyped;
});

async function cloneGithubProject() {
  const url = $("cloneUrlInput").value.trim();
  const token = $("cloneTokenInput").value.trim();
  const shouldRemember = !!token && !!$("saveCloneTokenCheck")?.checked;
  const statusEl = $("cloneStatusMsg");
  const errEl = $("cloneErrorMsg");
  if (errEl) { errEl.hidden = true; errEl.textContent = ""; }
  if (!url) { toast("Paste a GitHub repository URL or owner/repo first.", "error"); return; }
  const btn = $("cloneRepoBtn");
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = "Importing…";
  if (statusEl) {
    statusEl.hidden = false;
    statusEl.textContent = "⏳ Downloading repository from GitHub and installing packages… this usually takes 15–60 seconds.";
  }

  let savedTokenMsg = "";
  if (shouldRemember) {
    try {
      const tokRes = await api("/api/github-token", { method: "POST", body: { token } });
      savedTokenMsg = tokRes.warning
        ? ` (${tokRes.warning})`
        : " · GitHub token saved to Settings!";
      await refreshStatus();
    } catch (tokErr) {
      if (errEl) {
        errEl.hidden = false;
        errEl.textContent = `Could not save GitHub token: ${tokErr.message}`;
      }
      toast(`Could not save GitHub token: ${tokErr.message}`, "error");
      if (statusEl) statusEl.hidden = true;
      btn.disabled = false;
      btn.textContent = orig;
      return;
    }
  }

  try {
    const data = await api("/api/project/clone", {
      method: "POST",
      body: { url, token },
    });
    $("cloneTokenInput").value = "";
    if ($("saveCloneTokenWrap")) $("saveCloneTokenWrap").hidden = true;
    if (statusEl) statusEl.hidden = true;
    closeNewAppModal();
    toast(`Imported "${data.project_dir.split(/[\\/]/).pop()}"${savedTokenMsg}`, "ok");
    clearEditor();
    await refreshStatus();
    await loadWorkspaceProjects();
    await loadTree();
    if (leftW === 0) {
      leftW = 230;
      applyWidths();
    }
    await openStarterFileFromTree();
    switchTab("preview");
    startPreviewQuietly(true);
  } catch (e) {
    if (statusEl) statusEl.hidden = true;
    if (errEl) {
      errEl.hidden = false;
      errEl.textContent = e.message;
    }
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
}
$("cloneRepoBtn").addEventListener("click", cloneGithubProject);
$("cloneUrlInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); cloneGithubProject(); }
});

/* ---------------- App API Keys (.env) modal ---------------- */
function renderAppKeys(vars) {
  const list = $("appKeysList");
  list.innerHTML = "";
  if (!vars || !vars.length) {
    const empty = document.createElement("p");
    empty.className = "muted small";
    empty.textContent = "No API keys saved for this app yet.";
    list.appendChild(empty);
    return;
  }
  for (const item of vars) {
    const row = document.createElement("div");
    row.className = "app-key-row";
    const left = document.createElement("div");
    const nameEl = document.createElement("div");
    nameEl.className = "app-key-name";
    nameEl.textContent = item.key;
    const maskEl = document.createElement("div");
    maskEl.className = "app-key-mask";
    maskEl.textContent = item.is_set ? `Saved (${item.masked})` : "Empty";
    left.appendChild(nameEl);
    left.appendChild(maskEl);
    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn danger-ghost small";
    delBtn.textContent = "Remove";
    delBtn.addEventListener("click", () => removeAppKey(item.key));
    row.appendChild(left);
    row.appendChild(delBtn);
    list.appendChild(row);
  }
}

function syncSavedEnvButtons(vars) {
  const list = vars || [];
  const useHfBtn = $("useSavedHfInAppBtn");
  if (useHfBtn) {
    const hasHfEnv = list.some((v) => v.key === "HF_TOKEN" && v.is_set);
    useHfBtn.hidden = !(state.status?.has_token && !hasHfEnv);
  }
  const useGhBtn = $("useSavedGithubInAppBtn");
  if (useGhBtn) {
    const hasGhEnv = list.some((v) => v.key === "GITHUB_TOKEN" && v.is_set);
    useGhBtn.hidden = !(state.status?.has_github_token && !hasGhEnv);
  }
}

async function loadAppKeys() {
  try {
    const res = await api("/api/project/env");
    renderAppKeys(res.vars || []);
    syncSavedEnvButtons(res.vars || []);
  } catch (e) {
    toast(e.message, "error");
  }
}

function openAppKeysModal() {
  if (!state.status?.settings?.project_dir) {
    toast("Give your app a name first so we can create its folder automatically.");
    openNewAppModal("template");
    return;
  }
  $("appKeyNameInput").value = "";
  $("appKeyValueInput").value = "";
  $("appKeysBackdrop").hidden = false;
  $("appKeysModal").hidden = false;
  loadAppKeys();
  setTimeout(() => $("appKeyNameInput").focus(), 20);
}
function closeAppKeysModal() {
  $("appKeysBackdrop").hidden = true;
  $("appKeysModal").hidden = true;
}

async function saveAppKey() {
  const key = $("appKeyNameInput").value.trim();
  const value = $("appKeyValueInput").value.trim();
  if (!key || !value) {
    toast("Enter both a key name and value.", "error");
    return;
  }
  const btn = $("saveAppKeyBtn");
  btn.disabled = true;
  try {
    const res = await api("/api/project/env", {
      method: "POST",
      body: { vars: [{ key, value }] },
    });
    $("appKeyNameInput").value = "";
    $("appKeyValueInput").value = "";
    renderAppKeys(res.vars || []);
    syncSavedEnvButtons(res.vars || []);
    toast(`Saved ${key} to this app's .env.`, "ok");
    if (state.previewState === "running") {
      await startPreviewForProject(true);
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
  }
}

async function removeAppKey(key) {
  try {
    const res = await api("/api/project/env", {
      method: "POST",
      body: { removeKeys: [key] },
    });
    renderAppKeys(res.vars || []);
    syncSavedEnvButtons(res.vars || []);
    toast(`Removed ${key}.`);
    if (state.previewState === "running") {
      await startPreviewForProject(true);
    }
  } catch (e) {
    toast(e.message, "error");
  }
}

$("appKeysBtn").addEventListener("click", openAppKeysModal);
$("appKeysClose").addEventListener("click", closeAppKeysModal);
$("appKeysDoneBtn").addEventListener("click", closeAppKeysModal);
$("appKeysBackdrop").addEventListener("click", closeAppKeysModal);
$("saveAppKeyBtn").addEventListener("click", saveAppKey);
$("useSavedHfInAppBtn")?.addEventListener("click", async () => {
  const btn = $("useSavedHfInAppBtn");
  btn.disabled = true;
  try {
    const res = await api("/api/project/env/use-hf-token", { method: "POST", body: {} });
    renderAppKeys(res.vars || []);
    syncSavedEnvButtons(res.vars || []);
    toast("Added HF_TOKEN to this app's .env.", "ok");
    if (state.previewState === "running") {
      await startPreviewForProject(true);
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
  }
});
$("useSavedGithubInAppBtn")?.addEventListener("click", async () => {
  const btn = $("useSavedGithubInAppBtn");
  btn.disabled = true;
  try {
    const res = await api("/api/project/env/use-github-token", { method: "POST", body: {} });
    renderAppKeys(res.vars || []);
    syncSavedEnvButtons(res.vars || []);
    toast("Added GITHUB_TOKEN to this app's .env.", "ok");
    if (state.previewState === "running") {
      await startPreviewForProject(true);
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
  }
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
      row.dataset.path = node.path;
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
    el.innerHTML = '<p class="muted small pad">Create an app with <strong>+ New App</strong> to see and edit its files here.</p>';
    return;
  }
  try {
    const tree = await api("/api/project/tree");
    el.innerHTML = "";
    const children = tree.children || [];
    if (!children.length) {
      el.innerHTML = '<p class="muted small pad">No files yet. Click <strong>+ File</strong> above to create one.</p>';
      return;
    }
    el.appendChild(renderTree(children));
    if (state.currentFile) {
      el.querySelectorAll(".tree-row").forEach((btn) => {
        btn.classList.toggle("selected", btn.dataset.path === state.currentFile);
      });
    }
  } catch (e) {
    el.innerHTML = `<p class="muted small pad">${esc(e.message)}</p>`;
  }
}
$("refreshTreeBtn").addEventListener("click", loadTree);

function detectLanguageLabel(filePath) {
  const ext = (filePath.split(".").pop() || "").toLowerCase();
  const map = {
    html: "HTML", htm: "HTML", css: "CSS", scss: "SCSS",
    js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", jsx: "JSX",
    ts: "TypeScript", tsx: "TypeScript", json: "JSON", md: "Markdown",
    py: "Python", sh: "Shell", bat: "Batch", yml: "YAML", yaml: "YAML",
    svg: "SVG", xml: "XML", txt: "Text",
  };
  return map[ext] || "Text";
}

function updateEditorGutterAndStats() {
  const editor = $("codeEditor");
  const gutter = $("editorLines");
  if (!editor || !gutter) return;
  const val = editor.value;
  const lineCount = val.split("\n").length;
  let nums = "";
  for (let i = 1; i <= lineCount; i++) nums += i + (i < lineCount ? "\n" : "");
  gutter.textContent = nums || "1";
  gutter.scrollTop = editor.scrollTop;
  if ($("editorStats")) {
    $("editorStats").textContent = `${lineCount} line${lineCount === 1 ? "" : "s"} · ${val.length} chars`;
  }
}

function setEditorDirty(isDirty) {
  state.dirty = !!isDirty;
  if ($("dirtyDot")) $("dirtyDot").hidden = !state.dirty;
  if ($("editorDirtyLabel")) $("editorDirtyLabel").hidden = !state.dirty;
  if ($("revertFileBtn")) $("revertFileBtn").hidden = !state.dirty;
}

function resetDeleteArm() {
  state.deleteArmed = false;
  if (state.deleteTimer) {
    clearTimeout(state.deleteTimer);
    state.deleteTimer = null;
  }
  if ($("deleteFileBtn")) $("deleteFileBtn").textContent = "Delete";
}

function clearEditor() {
  state.currentFile = "";
  state.savedContent = "";
  setEditorDirty(false);
  resetDeleteArm();
  if ($("codeTitle")) $("codeTitle").textContent = "";
  if ($("editorWrap")) $("editorWrap").hidden = true;
  if ($("codePlaceholder")) $("codePlaceholder").hidden = false;
}

async function openFile(filePath, rowEl, keepTab = false) {
  if (rowEl) {
    document.querySelectorAll(".tree-row.selected").forEach((r) => r.classList.remove("selected"));
    rowEl.classList.add("selected");
  }
  try {
    const data = await api("/api/project/file?path=" + encodeURIComponent(filePath));
    state.currentFile = data.path;
    state.savedContent = data.content;
    resetDeleteArm();
    $("codeTitle").textContent = data.path;
    $("editorFileBadge").textContent = data.path;
    $("editorLang").textContent = detectLanguageLabel(data.path);
    $("codeEditor").value = data.content;
    updateEditorGutterAndStats();
    setEditorDirty(false);
    $("editorWrap").hidden = false;
    $("codePlaceholder").hidden = true;
    if (!keepTab) switchTab("code");
  } catch (e) {
    toast(e.message, "error");
  }
}

async function saveCurrentFile(alsoPreview = false) {
  if (!state.currentFile) return false;
  const content = $("codeEditor").value;
  const btn = $("saveFileBtn");
  btn.disabled = true;
  try {
    await api("/api/project/file", {
      method: "POST",
      body: { path: state.currentFile, content },
    });
    state.savedContent = content;
    setEditorDirty(false);
    toast(`Saved ${state.currentFile}`, "ok");
    if (alsoPreview) {
      if (state.previewState === "running") {
        reloadPreviewFrame(true);
        switchTab("preview");
      } else {
        await startPreviewForProject(false);
      }
    }
    return true;
  } catch (e) {
    toast(e.message, "error");
    return false;
  } finally {
    btn.disabled = false;
  }
}

$("codeEditor")?.addEventListener("input", () => {
  updateEditorGutterAndStats();
  setEditorDirty($("codeEditor").value !== state.savedContent);
});
$("codeEditor")?.addEventListener("scroll", () => {
  $("editorLines").scrollTop = $("codeEditor").scrollTop;
});
$("codeEditor")?.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
    e.preventDefault();
    saveCurrentFile(false);
    return;
  }
  if (e.key === "Tab") {
    e.preventDefault();
    const el = e.target;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    el.value = el.value.slice(0, start) + "  " + el.value.slice(end);
    el.selectionStart = el.selectionEnd = start + 2;
    updateEditorGutterAndStats();
    setEditorDirty(el.value !== state.savedContent);
  }
});
$("saveFileBtn")?.addEventListener("click", () => saveCurrentFile(false));
$("saveAndPreviewBtn")?.addEventListener("click", () => saveCurrentFile(true));
$("revertFileBtn")?.addEventListener("click", () => {
  if (!state.currentFile) return;
  $("codeEditor").value = state.savedContent;
  updateEditorGutterAndStats();
  setEditorDirty(false);
  toast("Reverted unsaved changes.");
});
$("deleteFileBtn")?.addEventListener("click", async () => {
  if (!state.currentFile) return;
  if (!state.deleteArmed) {
    state.deleteArmed = true;
    $("deleteFileBtn").textContent = "Confirm delete?";
    state.deleteTimer = setTimeout(resetDeleteArm, 4000);
    return;
  }
  const target = state.currentFile;
  resetDeleteArm();
  try {
    await api("/api/project/file/delete", { method: "POST", body: { path: target } });
    toast(`Deleted ${target}.`);
    clearEditor();
    await loadTree();
  } catch (e) {
    toast(e.message, "error");
  }
});

/* ---------------- Entry modal: New File / New Folder / Rename ---------------- */
function openEntryModal(mode) {
  if (!state.status?.settings?.project_dir) {
    openNewAppModal("template");
    return;
  }
  state.entryMode = mode;
  const cfg = {
    file: {
      title: "New file",
      help: "Creates a new editable file inside your active app folder.",
      label: "File name",
      placeholder: "e.g. script.js or components/card.js",
      confirm: "Create file",
      value: "",
    },
    folder: {
      title: "New folder",
      help: "Creates a new folder inside your active app folder.",
      label: "Folder name",
      placeholder: "e.g. assets or components",
      confirm: "Create folder",
      value: "",
    },
    rename: {
      title: "Rename file",
      help: `Renaming "${state.currentFile}" inside your app folder.`,
      label: "New file name",
      placeholder: state.currentFile,
      confirm: "Rename",
      value: state.currentFile,
    },
  }[mode];
  $("entryModalTitle").textContent = cfg.title;
  $("entryModalHelp").textContent = cfg.help;
  $("entryModalLabel").textContent = cfg.label;
  $("entryNameInput").placeholder = cfg.placeholder;
  $("entryNameInput").value = cfg.value;
  $("entryConfirmBtn").textContent = cfg.confirm;
  $("entryBackdrop").hidden = false;
  $("entryModal").hidden = false;
  setTimeout(() => {
    $("entryNameInput").focus();
    $("entryNameInput").select();
  }, 20);
}
function closeEntryModal() {
  state.entryMode = null;
  $("entryBackdrop").hidden = true;
  $("entryModal").hidden = true;
}
async function confirmEntryModal() {
  const mode = state.entryMode;
  const name = $("entryNameInput").value.trim();
  if (!name) { toast("Enter a name first.", "error"); return; }
  const btn = $("entryConfirmBtn");
  btn.disabled = true;
  try {
    if (mode === "file") {
      const res = await api("/api/project/file", { method: "POST", body: { path: name, content: "" } });
      closeEntryModal();
      await loadTree();
      await openFile(res.path);
      $("codeEditor").focus();
      toast(`Created ${res.path}`, "ok");
    } else if (mode === "folder") {
      const res = await api("/api/project/folder", { method: "POST", body: { path: name } });
      closeEntryModal();
      await loadTree();
      toast(`Created folder ${res.path}`, "ok");
    } else if (mode === "rename" && state.currentFile) {
      const res = await api("/api/project/file/rename", {
        method: "POST",
        body: { oldPath: state.currentFile, newPath: name },
      });
      closeEntryModal();
      await loadTree();
      await openFile(res.path);
      toast(`Renamed to ${res.path}`, "ok");
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
  }
}
$("newFileBtn")?.addEventListener("click", () => openEntryModal("file"));
$("codeNewFileBtn")?.addEventListener("click", () => openEntryModal("file"));
$("newFolderBtn")?.addEventListener("click", () => openEntryModal("folder"));
$("renameFileBtn")?.addEventListener("click", () => {
  if (state.currentFile) openEntryModal("rename");
});
$("entryConfirmBtn")?.addEventListener("click", confirmEntryModal);
$("entryCancelBtn")?.addEventListener("click", closeEntryModal);
$("entryClose")?.addEventListener("click", closeEntryModal);
$("entryBackdrop")?.addEventListener("click", closeEntryModal);
$("entryNameInput")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); confirmEntryModal(); }
});

async function startPreviewQuietly(restart = false) {
  try {
    if (restart && (state.previewState === "running" || state.previewState === "starting")) {
      await api("/api/preview/stop", { method: "POST", body: {} });
      $("previewFrame").src = "about:blank";
    }
    const mode = $("previewModeSelect")?.value || "auto";
    const st = await api("/api/preview/start", { method: "POST", body: { mode } });
    renderPreview(st);
    if (st.state === "starting") pollPreview();
  } catch (_) { /* silent background start */ }
}

/* ---------------- preview + runtime error capture + health check ---------------- */
function showPreviewError(message) {
  const clean = String(message || "").trim();
  if (!clean) return;
  state.lastPreviewError = clean;
  $("previewErrorText").textContent = clean;
  $("previewErrorBanner").hidden = false;
  if ($("demoErrorText") && $("demoErrorBanner")) {
    $("demoErrorText").textContent = clean;
    $("demoErrorBanner").hidden = false;
  }
}
function hidePreviewError() {
  state.lastPreviewError = "";
  $("previewErrorText").textContent = "";
  $("previewErrorBanner").hidden = true;
  if ($("demoErrorText") && $("demoErrorBanner")) {
    $("demoErrorText").textContent = "";
    $("demoErrorBanner").hidden = true;
  }
}

window.addEventListener("message", (event) => {
  if (event.origin !== location.origin) return;
  if (event.data && event.data.type === "aa-preview-error") {
    showPreviewError(String(event.data.message || "Runtime error inside your app"));
  }
});

$("dismissPreviewErrorBtn").addEventListener("click", hidePreviewError);
$("demoDismissErrorBtn")?.addEventListener("click", hidePreviewError);
async function fixLastPreviewError() {
  const err = state.lastPreviewError;
  if (!err || state.running) return;
  closeDemoPreview();
  $("agentSelect").value = "build";
  hidePreviewError();
  await sendTask(
    `Fix this error in my app and verify everything works cleanly:\n\n${err}`,
    "build"
  );
}
$("fixPreviewErrorBtn").addEventListener("click", fixLastPreviewError);
$("demoFixErrorBtn")?.addEventListener("click", fixLastPreviewError);

function rewritePreviewUrl(url) {
  try {
    const u = new URL(url, location.href);
    if (u.pathname === "/preview") u.pathname = "/preview/";
    const m = location.hostname.match(/^(\d+)-(.+)$/);
    if (m && location.hostname.includes("e2b.app") && u.port) {
      u.hostname = `${u.port}-${m[2]}`;
      u.protocol = location.protocol;
    }
    return u.toString();
  } catch (_) { return url; }
}

function freshPreviewSrc(baseUrl) {
  try {
    const u = new URL(baseUrl, location.href);
    if (u.pathname === "/preview") u.pathname = "/preview/";
    u.searchParams.set("_v", String(Date.now()));
    return u.toString();
  } catch (_) { return baseUrl; }
}

function activeAppLabel() {
  const dir = state.status?.settings?.project_dir || "";
  if (!dir) return "App Preview";
  const parts = dir.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || "App Preview";
}

function reloadPreviewFrame(forceCacheBust = false) {
  hidePreviewError();
  const base = state.previewUrl || "/preview/";
  const f = $("previewFrame");
  if (f && state.previewState === "running") {
    if (forceCacheBust || !f.src || f.src === "about:blank") {
      f.src = freshPreviewSrc(base);
    } else {
      try { f.contentWindow.location.reload(); }
      catch (_) { f.src = freshPreviewSrc(base); }
    }
  }
  const df = $("demoFrame");
  if (df && state.demoOpen && state.previewState === "running") {
    if (forceCacheBust || !df.src || df.src === "about:blank") {
      df.src = freshPreviewSrc(base);
    } else {
      try { df.contentWindow.location.reload(); }
      catch (_) { df.src = freshPreviewSrc(base); }
    }
  }
}

function syncDemoOverlay(st) {
  const overlay = $("demoOverlay");
  if (!overlay) return;
  if ($("demoAppName")) $("demoAppName").textContent = activeAppLabel();
  const running = st.state === "running" && !!st.url;
  const src = running ? rewritePreviewUrl(st.url) : "";
  if ($("demoUrlPill")) $("demoUrlPill").textContent = src || "/preview/";
  if ($("demoOpenTabLink")) {
    $("demoOpenTabLink").href = src || "/preview/";
    $("demoOpenTabLink").hidden = !running;
  }
  if (!state.demoOpen) return;

  const frameWrap = $("demoFrameWrap");
  const demoFrame = $("demoFrame");
  const ph = $("demoPlaceholder");
  const phTitle = $("demoPlaceholderTitle");
  const phMsg = $("demoPlaceholderMsg");
  const retryBtn = $("demoRetryBtn");

  if (running) {
    ph.hidden = true;
    frameWrap.hidden = false;
    let sameTarget = false;
    try {
      if (demoFrame.src && demoFrame.src !== "about:blank") {
        sameTarget = new URL(demoFrame.src, location.href).pathname === new URL(src, location.href).pathname;
      }
    } catch (_) { /* reload below */ }
    if (!sameTarget) {
      demoFrame.src = freshPreviewSrc(src);
    }
  } else {
    frameWrap.hidden = true;
    ph.hidden = false;
    if (st.state === "starting") {
      phTitle.textContent = "Starting your live demo…";
      phMsg.textContent = "Preparing your app server so you can test the exact working preview.";
      if (retryBtn) retryBtn.hidden = true;
    } else if (st.state === "error") {
      phTitle.textContent = "Preview needs attention";
      phMsg.textContent = st.error || "Check your app files and try starting the preview again.";
      if (retryBtn) retryBtn.hidden = false;
    } else {
      phTitle.textContent = "Ready to preview";
      phMsg.textContent = "Click Start preview to launch your exact app or website in this window.";
      if (retryBtn) retryBtn.hidden = false;
    }
  }
}

function renderPreview(st) {
  const prevState = state.previewState;
  const prevProject = state.previewProject;
  state.previewState = st.state;
  state.previewProject = st.project || "";
  const running = st.state === "running" && st.url;
  state.previewUrl = running ? rewritePreviewUrl(st.url) : "";
  setDot($("previewDot"), running ? "ok" : st.state === "error" ? "bad" : st.state === "starting" ? "warn" : "");
  $("previewDot").hidden = !(running || st.state === "starting" || st.state === "error");
  const label = { idle: "Not running", starting: "Starting…", running: `Running (${st.mode})`, error: "Needs attention", stopped: "Stopped" }[st.state] || st.state;
  $("previewState").textContent = st.error && st.state === "error" ? st.error : label;
  $("startStopPreviewBtn").textContent = running || st.state === "starting" ? "■ Stop" : "▶ Start preview";
  $("topPreviewBtn").textContent = running ? "⛶ Demo Preview" : "▶ Preview";
  const frame = $("previewFrame");
  const fullTabBtn = $("openPreviewTabBtn");
  const fullWinBtn = $("demoFullscreenBtn");
  if (running) {
    const src = state.previewUrl;
    const needsLoad = prevState !== "running" || prevProject !== state.previewProject || !frame.src || frame.src === "about:blank";
    if (needsLoad) {
      hidePreviewError();
      frame.src = freshPreviewSrc(src);
    }
    frame.hidden = false;
    $("previewPlaceholder").hidden = true;
    if (fullTabBtn) {
      fullTabBtn.href = src;
      fullTabBtn.hidden = false;
    }
    if (fullWinBtn) fullWinBtn.hidden = false;
  } else {
    frame.hidden = true;
    $("previewPlaceholder").hidden = false;
    if (fullTabBtn) fullTabBtn.hidden = true;
    if (fullWinBtn) fullWinBtn.hidden = true;
    if (st.state === "error" && st.error && !/No preview found/i.test(st.error)) {
      showPreviewError(st.error);
    }
  }
  const log = $("previewLog");
  const logs = (st.logs || []).slice(-8);
  if (logs.length) {
    log.hidden = false;
    log.textContent = logs.join("\n");
  } else {
    log.hidden = true;
  }
  syncDemoOverlay(st);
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
  }, 1200);
}

async function startPreviewForProject(restart = false, keepTab = false) {
  if (!keepTab) switchTab("preview");
  hidePreviewError();
  try {
    if (restart && (state.previewState === "running" || state.previewState === "starting")) {
      await api("/api/preview/stop", { method: "POST", body: {} });
      $("previewFrame").src = "about:blank";
      if ($("demoFrame")) $("demoFrame").src = "about:blank";
    }
    const mode = $("previewModeSelect")?.value || "auto";
    const st = await api("/api/preview/start", { method: "POST", body: { mode } });
    renderPreview(st);
    if (st.state === "starting") pollPreview();
    return st;
  } catch (e) {
    toast(e.message, "error");
    return null;
  }
}

async function openDemoPreview() {
  if (!state.status?.settings?.project_dir) {
    toast("Create an app first to open its live demo preview.");
    openNewAppModal("template");
    return;
  }
  if (state.dirty && state.currentFile) {
    await saveCurrentFile(false);
  }
  state.demoOpen = true;
  $("demoOverlay").hidden = false;
  setDemoSize(state.demoSize || "desktop");
  if (state.previewState === "running" && state.previewUrl) {
    const df = $("demoFrame");
    $("demoPlaceholder").hidden = true;
    $("demoFrameWrap").hidden = false;
    df.src = freshPreviewSrc(state.previewUrl);
    if ($("demoOpenTabLink")) {
      $("demoOpenTabLink").href = state.previewUrl;
      $("demoOpenTabLink").hidden = false;
    }
    if ($("demoAppName")) $("demoAppName").textContent = activeAppLabel();
    if ($("demoUrlPill")) $("demoUrlPill").textContent = state.previewUrl;
  } else {
    syncDemoOverlay({ state: state.previewState === "starting" ? "starting" : "idle", url: "" });
    if (state.previewState !== "starting") {
      await startPreviewForProject(false, true);
    } else {
      pollPreview();
    }
  }
}

function closeDemoPreview() {
  if (!state.demoOpen) return;
  state.demoOpen = false;
  $("demoOverlay").hidden = true;
  if ($("demoFrame")) $("demoFrame").src = "about:blank";
}

function setDemoSize(size) {
  state.demoSize = size;
  const stage = $("demoStage");
  if (stage) {
    stage.classList.remove("size-desktop", "size-tablet", "size-phone");
    stage.classList.add(`size-${size}`);
  }
  document.querySelectorAll("[data-demo-size]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.demoSize === size);
  });
}

async function togglePreview() {
  switchTab("preview");
  try {
    if (state.previewState === "running" || state.previewState === "starting") {
      const st = await api("/api/preview/stop", { method: "POST", body: {} });
      renderPreview(st);
      $("previewFrame").src = "about:blank";
      if ($("demoFrame")) $("demoFrame").src = "about:blank";
      hidePreviewError();
    } else {
      await startPreviewForProject(false);
    }
  } catch (e) { toast(e.message, "error"); }
}

$("startStopPreviewBtn").addEventListener("click", togglePreview);
$("previewStartBtn2").addEventListener("click", () => startPreviewForProject(false));
$("topPreviewBtn").addEventListener("click", openDemoPreview);
$("demoFullscreenBtn")?.addEventListener("click", openDemoPreview);
$("demoCloseBtn")?.addEventListener("click", closeDemoPreview);
$("demoBackBtn")?.addEventListener("click", closeDemoPreview);
$("demoReloadBtn")?.addEventListener("click", () => reloadPreviewFrame(true));
$("demoRetryBtn")?.addEventListener("click", () => startPreviewForProject(true, true));
document.querySelectorAll("[data-demo-size]").forEach((btn) => {
  btn.addEventListener("click", () => setDemoSize(btn.dataset.demoSize));
});
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (state.demoOpen) {
    e.preventDefault();
    closeDemoPreview();
  } else if ($("templatesModal") && !$("templatesModal").hidden) {
    e.preventDefault();
    closeTemplatesModal();
  } else if ($("guideModal") && !$("guideModal").hidden) {
    e.preventDefault();
    closeGuideModal();
  }
});
$("refreshPreviewBtn").addEventListener("click", () => reloadPreviewFrame(true));
$("previewModeSelect").addEventListener("change", () => {
  if (state.previewState === "running" || state.previewState === "starting") {
    startPreviewForProject(true);
  }
});

$("testAppBtn").addEventListener("click", async () => {
  const btn = $("testAppBtn");
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = "Testing…";
  try {
    const res = await api("/api/project/check", { method: "POST", body: {} });
    if (res.ok) {
      hidePreviewError();
      toast(res.summary, "ok");
    } else {
      switchTab("preview");
      showPreviewError((res.errors || []).join(" | ") || res.summary);
      toast(res.summary, "error");
    }
  } catch (e) {
    toast(e.message, "error");
  } finally {
    btn.disabled = false;
    btn.textContent = orig;
  }
});

/* ---------------- chat, undo, reset & activity ---------------- */
function appendMessage(msg) {
  const empty = $("emptyState");
  if (empty) empty.remove();
  const el = document.createElement("div");
  el.className = "msg " + msg.role + (msg.error ? " error" : "");
  el.innerHTML = msg.role === "assistant" ? renderMd(msg.text) : `<div>${esc(msg.text)}</div>`;
  if (msg.error && /402|no paid inference credits|openrouter|hugging face free account/i.test(msg.text || "")) {
    const ctaWrap = document.createElement("div");
    ctaWrap.style.marginTop = "8px";
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn primary small";
    btn.textContent = "🔑 Add free OpenRouter key in Settings";
    btn.addEventListener("click", () => {
      openDrawer("settings");
      setTimeout(() => $("orTokenInput")?.focus(), 80);
    });
    ctaWrap.appendChild(btn);
    el.appendChild(ctaWrap);
  }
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
  list_files: "📁", read_file: "📖", write_file: "📝", delete_file: "🗑️",
  fetch_url: "🌐", run_command: "💻",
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
  if ($("newChatBtn")) $("newChatBtn").disabled = running;
  if ($("undoBtn")) $("undoBtn").disabled = running;
}

async function pollOnce() {
  try {
    const q = `activity_since=${state.activitySeq}&msg_since=${state.msgSeq}`;
    const data = await api("/api/poll?" + q);
    for (const m of data.messages || []) appendMessage(m);
    if ((data.messages || []).length) state.msgSeq = data.messages_seq;
    for (const a of data.activity || []) appendActivity(a);
    if ((data.activity || []).length) state.activitySeq = data.activity_seq;
    const was = state.wasRunning;
    setRunning(!!data.running);
    updateUndoUi(!!data.can_undo, data.undo_label || "", !!data.running);
    state.wasRunning = !!data.running;
    if (was && !data.running) {
      // Task finished: refresh files, reload current editor buffer if clean, and auto-update live preview.
      loadTree();
      if (state.currentFile && !state.dirty) openFile(state.currentFile, null, true);
      try {
        const pst = await api("/api/preview/status");
        renderPreview(pst);
        if (pst.state === "running") {
          reloadPreviewFrame(true);
          if (!state.demoOpen) switchTab("preview");
        } else if (state.status?.settings?.project_dir && (pst.state === "idle" || pst.state === "stopped")) {
          const started = await api("/api/preview/start", {
            method: "POST",
            body: { mode: $("previewModeSelect")?.value || "auto" },
          });
          renderPreview(started);
          if (started.state === "starting") pollPreview();
          if (!state.demoOpen) switchTab("preview");
        }
      } catch (_) {}
    }
  } catch (_) { /* transient; next tick retries */ }
}
setInterval(pollOnce, 1200);

async function sendTask(text, agentOverride) {
  const prompt = (typeof text === "string" ? text : $("promptInput").value).trim();
  if (!prompt || state.running) return;
  if (!state.status?.settings?.project_dir) {
    toast("Give your app a name first so we can create its folder automatically.");
    openNewAppModal("template");
    return;
  }
  const agent = agentOverride || $("agentSelect").value;
  try {
    if (agent === "build") hidePreviewError();
    await api("/api/task", { method: "POST", body: { prompt, agent } });
    if (typeof text !== "string") $("promptInput").value = "";
    setRunning(true);
    await pollOnce();
  } catch (e) {
    toast(e.message, "error");
    if (/settings|openrouter|hugging face|opencode isn't installed|0 free/i.test(e.message)) {
      openDrawer("settings");
      if (/openrouter/i.test(e.message)) {
        setTimeout(() => $("orTokenInput")?.focus(), 80);
      }
    }
  }
}
$("sendBtn").addEventListener("click", () => sendTask());
$("promptInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendTask(); }
});
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-quick]");
  if (btn && btn.dataset.quick) sendTask(btn.dataset.quick);
});
$("stopBtn").addEventListener("click", async () => {
  try { await api("/api/task/stop", { method: "POST", body: {} }); toast("Stop requested…"); }
  catch (e) { toast(e.message, "error"); }
});
$("agentSelect").addEventListener("change", async (e) => {
  try { await api("/api/settings", { method: "POST", body: { agent: e.target.value } }); }
  catch (_) { /* non-critical */ }
});

$("undoBtn").addEventListener("click", async () => {
  if (state.running) return;
  $("undoBtn").disabled = true;
  try {
    const res = await api("/api/project/undo", { method: "POST", body: {} });
    toast(`Undid last change (${res.restored_label})`, "ok");
    await refreshStatus();
    await loadTree();
    if (state.currentFile) openFile(state.currentFile);
    reloadPreviewFrame();
    await pollOnce();
  } catch (e) {
    toast(e.message, "error");
  } finally {
    $("undoBtn").disabled = state.running;
  }
});

$("newChatBtn").addEventListener("click", async () => {
  if (state.running) return;
  try {
    const res = await api("/api/chat/reset", { method: "POST", body: {} });
    state.msgSeq = res.messages_seq || 0;
    $("messages").innerHTML = EMPTY_CHAT_HTML;
    toast("Started a fresh chat.", "ok");
  } catch (e) {
    toast(e.message, "error");
  }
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
$("saveGhTokenBtn")?.addEventListener("click", async () => {
  const token = $("ghTokenInput").value;
  if (!token.trim()) { toast("Paste your GitHub token first.", "error"); return; }
  $("saveGhTokenBtn").disabled = true;
  try {
    const data = await api("/api/github-token", { method: "POST", body: { token } });
    $("ghTokenInput").value = "";
    await refreshStatus();
    toast(
      data.warning || `✓ GitHub token saved & active (connected as @${data.user || "your account"}). Input cleared for security.`,
      data.warning ? "" : "ok"
    );
  } catch (e) { toast(e.message, "error"); }
  finally { $("saveGhTokenBtn").disabled = false; }
});
$("validateGhTokenBtn")?.addEventListener("click", async () => {
  try {
    const data = await api("/api/github-token/validate", { method: "POST", body: {} });
    toast(`GitHub token works — connected as @${data.user}.`, "ok");
  } catch (e) { toast(e.message, "error"); }
});
$("removeGhTokenBtn")?.addEventListener("click", async () => {
  if (!confirm("Remove the saved GitHub token from this app?")) return;
  try {
    await api("/api/github-token/remove", { method: "POST", body: {} });
    toast("GitHub token removed.");
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
});
$("detectOpenCodeBtn").addEventListener("click", async () => {
  $("detectOpenCodeBtn").disabled = true;
  try {
    const info = await api("/api/opencode/detect", {
      method: "POST", body: { path: $("opencodePathInput").value.trim() },
    });
    toast(info.found ? `OpenCode ${info.version} detected.` : (info.error || "OpenCode not found."), info.found ? "ok" : "error");
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
  finally { $("detectOpenCodeBtn").disabled = false; }
});
$("installOpenCodeBtn").addEventListener("click", async () => {
  try {
    await api("/api/opencode/install", { method: "POST", body: {} });
    toast("Installing OpenCode in the background — watch Activity below.", "ok");
    closeDrawer();
  } catch (e) { toast(e.message, "error"); }
});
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

/* ---------------- visual website templates & beginner guide ---------------- */
function getTemplatesList() {
  return Array.isArray(window.AA_WEBSITE_TEMPLATES) ? window.AA_WEBSITE_TEMPLATES : [];
}
function getThemesList() {
  return Array.isArray(window.AA_WEBSITE_THEMES) ? window.AA_WEBSITE_THEMES : [];
}
function getSelectedTemplateObj() {
  const list = getTemplatesList();
  return list.find((t) => t.id === state.tplSelectedId) || list[0] || null;
}
function getSelectedThemeObj() {
  const list = getThemesList();
  return list.find((t) => t.id === state.tplThemeId) || list[0] || null;
}

function updateWebsiteTemplateHelper() {
  const helper = $("websiteTemplateHelper");
  const grid = $("miniWebsiteTemplates");
  if (!helper || !grid) return;
  const show = state.selectedTemplate === "website";
  helper.hidden = !show;
  if (!show) return;
  const theme = getSelectedThemeObj();
  const list = getTemplatesList();
  if (!list.length || !theme) return;
  grid.innerHTML = list
    .map((t) => {
      const sel = t.id === state.tplSelectedId ? " selected" : "";
      const mockup =
        typeof window.AA_RENDER_WEBSITE_MOCKUP === "function"
          ? window.AA_RENDER_WEBSITE_MOCKUP(t.id, theme)
          : "";
      return `<button type="button" class="mini-tpl-card${sel}" data-mini-tpl="${esc(t.id)}">
        ${mockup}
        <span>${esc(t.icon)} ${esc(t.name)}</span>
      </button>`;
    })
    .join("");
  grid.querySelectorAll("[data-mini-tpl]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tplSelectedId = btn.dataset.miniTpl;
      const tpl = getSelectedTemplateObj();
      if (tpl) state.tplPages = [...tpl.defaultPages];
      state.tplPromptEdited = false;
      updateWebsiteTemplateHelper();
    });
  });
}

function renderVisualTemplates() {
  const grid = $("visualTemplateGrid");
  const theme = getSelectedThemeObj();
  const list = getTemplatesList();
  if (!grid || !theme || !list.length) return;
  grid.innerHTML = list
    .map((t) => {
      const sel = t.id === state.tplSelectedId ? " selected" : "";
      const mockup =
        typeof window.AA_RENDER_WEBSITE_MOCKUP === "function"
          ? window.AA_RENDER_WEBSITE_MOCKUP(t.id, theme)
          : "";
      return `<button type="button" class="vtpl-card${sel}" data-vtpl="${esc(t.id)}">
        ${mockup}
        <span class="vtpl-title">${esc(t.icon)} ${esc(t.name)}</span>
        <span class="vtpl-desc">${esc(t.tagline)}</span>
      </button>`;
    })
    .join("");
  grid.querySelectorAll("[data-vtpl]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tplSelectedId = btn.dataset.vtpl;
      const tpl = getSelectedTemplateObj();
      if (tpl) state.tplPages = [...tpl.defaultPages];
      state.tplPromptEdited = false;
      renderVisualTemplates();
      renderTemplateCustomizer();
      updateTemplatePromptPreview(true);
    });
  });
}

function renderTemplateCustomizer() {
  const tpl = getSelectedTemplateObj();
  const theme = getSelectedThemeObj();
  if (!tpl || !theme) return;
  if ($("tplLiveMockup") && typeof window.AA_RENDER_WEBSITE_MOCKUP === "function") {
    $("tplLiveMockup").innerHTML = window.AA_RENDER_WEBSITE_MOCKUP(tpl.id, theme);
  }
  if ($("tplSelectedTitle")) $("tplSelectedTitle").textContent = `${tpl.icon} ${tpl.name}`;
  if ($("tplSelectedBestFor")) $("tplSelectedBestFor").textContent = `Best for: ${tpl.bestFor}`;
  if ($("tplExtraIdea")) $("tplExtraIdea").placeholder = tpl.extraPlaceholder || "Tell us any extra features or details…";

  const swatchWrap = $("tplThemeSwatches");
  if (swatchWrap) {
    swatchWrap.innerHTML = getThemesList()
      .map((th) => {
        const sel = th.id === state.tplThemeId ? " selected" : "";
        return `<button type="button" class="theme-swatch${sel}" data-theme-id="${esc(th.id)}">
          <span class="swatch-dots"><i style="background:${esc(th.primary)}"></i><i style="background:${esc(th.accent)}"></i></span>
          <span>${esc(th.name)}</span>
        </button>`;
      })
      .join("");
    swatchWrap.querySelectorAll("[data-theme-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tplThemeId = btn.dataset.themeId;
        state.tplPromptEdited = false;
        renderVisualTemplates();
        renderTemplateCustomizer();
        updateTemplatePromptPreview(true);
        updateWebsiteTemplateHelper();
      });
    });
  }

  const pageWrap = $("tplPageChecks");
  const allPages = Array.isArray(window.AA_ALL_PAGES) ? window.AA_ALL_PAGES : [];
  if (pageWrap) {
    pageWrap.innerHTML = allPages
      .map((p) => {
        const checked = state.tplPages.includes(p.id) ? " checked" : "";
        return `<label class="page-check-pill">
          <input type="checkbox" value="${esc(p.id)}"${checked}>
          <span>${esc(p.label)}</span>
        </label>`;
      })
      .join("");
    pageWrap.querySelectorAll("input[type=checkbox]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const picked = [...pageWrap.querySelectorAll("input[type=checkbox]:checked")].map((el) => el.value);
        state.tplPages = picked.length ? picked : ["Home"];
        if (!picked.length) cb.checked = true;
        state.tplPromptEdited = false;
        updateTemplatePromptPreview(true);
      });
    });
  }
}

function updateTemplatePromptPreview(force = false) {
  const box = $("tplPromptPreview");
  if (!box || typeof window.AA_BUILD_TEMPLATE_PROMPT !== "function") return;
  if (!force && state.tplPromptEdited) return;
  const tpl = getSelectedTemplateObj();
  if (!tpl) return;
  const activeName = state.status?.settings?.project_dir
    ? state.status.settings.project_dir.split(/[\\/]/).pop()
    : "";
  const siteName = ($("tplSiteName")?.value || "").trim() || activeName || "My Website";
  const extraIdea = ($("tplExtraIdea")?.value || "").trim();
  box.value = window.AA_BUILD_TEMPLATE_PROMPT({
    templateId: tpl.id,
    themeId: state.tplThemeId,
    siteName,
    pages: state.tplPages,
    extraIdea,
  });
}

function openTemplatesModal(preselectId) {
  if (preselectId && getTemplatesList().some((t) => t.id === preselectId)) {
    state.tplSelectedId = preselectId;
    const tpl = getSelectedTemplateObj();
    if (tpl) state.tplPages = [...tpl.defaultPages];
  } else if (!state.tplPages.length) {
    const tpl = getSelectedTemplateObj();
    if (tpl) state.tplPages = [...tpl.defaultPages];
  }
  const siteInput = $("tplSiteName");
  if (siteInput && !siteInput.value.trim()) {
    const activeName = state.status?.settings?.project_dir
      ? state.status.settings.project_dir.split(/[\\/]/).pop()
      : "";
    if (activeName) siteInput.value = activeName;
  }
  state.tplPromptEdited = false;
  renderVisualTemplates();
  renderTemplateCustomizer();
  updateTemplatePromptPreview(true);
  $("templatesBackdrop").hidden = false;
  $("templatesModal").hidden = false;
}
function closeTemplatesModal() {
  $("templatesBackdrop").hidden = true;
  $("templatesModal").hidden = true;
}

async function buildFromTemplate() {
  const prompt = ($("tplPromptPreview")?.value || "").trim();
  if (!prompt) {
    toast("Pick a template or describe your website first.", "error");
    return;
  }
  const btn = $("tplBuildNowBtn");
  if (btn) btn.disabled = true;
  try {
    if (!state.status?.settings?.project_dir) {
      const siteName = ($("tplSiteName")?.value || "").trim() || "My Website";
      await api("/api/project/new", {
        method: "POST",
        body: { name: siteName, template: "website" },
      });
      clearEditor();
      toast(`Created "${siteName}" website folder automatically!`, "ok");
      await refreshStatus();
      await loadWorkspaceProjects();
      await loadTree();
      if (leftW === 0) {
        leftW = 230;
        applyWidths();
      }
      await openStarterFileFromTree();
      startPreviewQuietly(true);
    }
    closeTemplatesModal();
    await sendTask(prompt, "build");
  } catch (e) {
    toast(e.message, "error");
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderGuideModal() {
  const st = state.status;
  const hasApp = !!st?.settings?.project_dir;
  const hasAi = !!(st?.has_openrouter_token || st?.has_token || st?.opencode?.found);
  const hasPrompted = state.msgSeq > 0 || !!st?.can_undo;
  const isLive = state.previewState === "running";

  const steps = [
    {
      num: "Step 1",
      done: hasApp,
      title: "Name your app",
      desc: "Type a simple name and we create the folder and starter files automatically.",
      actionLabel: hasApp ? "✓ Ready (+ New App)" : "+ New App",
      action: () => { closeGuideModal(); openNewAppModal("template"); },
    },
    {
      num: "Step 2",
      done: hasAi,
      title: "Connect a free AI key",
      desc: "Paste a free OpenRouter key once in Settings so the AI can build your ideas for $0.",
      actionLabel: hasAi ? "✓ Connected" : "⚙ Open Settings",
      action: () => { closeGuideModal(); openDrawer("settings"); setTimeout(() => $("orTokenInput")?.focus(), 80); },
    },
    {
      num: "Step 3",
      done: hasPrompted,
      title: "Pick a look or describe your idea",
      desc: "Choose a visual website template or write what you want in everyday English.",
      actionLabel: "🎨 Open Templates",
      action: () => { closeGuideModal(); openTemplatesModal(); },
    },
    {
      num: "Step 4",
      done: isLive,
      title: "Test it in live demo preview",
      desc: "Click every button, link, and form in a full-window preview — ask the AI to tweak anything.",
      actionLabel: "⛶ Demo Preview",
      action: () => { closeGuideModal(); openDemoPreview(); },
    },
  ];

  const stepsEl = $("guideStepsList");
  if (stepsEl) {
    stepsEl.innerHTML = steps
      .map(
        (s, idx) => `<div class="guide-step${s.done ? " done" : ""}">
          <span class="guide-step-num">${s.done ? "✓ " : ""}${esc(s.num)}</span>
          <strong>${esc(s.title)}</strong>
          <span class="muted small">${esc(s.desc)}</span>
          <span class="spacer"></span>
          <button type="button" class="btn secondary small" data-guide-step="${idx}">${esc(s.actionLabel)}</button>
        </div>`
      )
      .join("");
    stepsEl.querySelectorAll("[data-guide-step]").forEach((btn) => {
      const idx = Number(btn.dataset.guideStep);
      btn.addEventListener("click", () => steps[idx]?.action());
    });
  }

  const examples = Array.isArray(window.AA_GUIDE_EXAMPLES) ? window.AA_GUIDE_EXAMPLES : [];
  const exEl = $("guideExamplesList");
  if (exEl) {
    exEl.innerHTML = examples
      .map(
        (ex, idx) => `<div class="guide-ex-card">
          <div class="guide-vague"><strong>Instead of:</strong> "${esc(ex.vague)}"</div>
          <div class="guide-better"><strong>Try saying:</strong> "${esc(ex.better)}"</div>
          <div class="row">
            <button type="button" class="btn primary small" data-guide-try="${idx}">Try this</button>
          </div>
        </div>`
      )
      .join("");
    exEl.querySelectorAll("[data-guide-try]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const ex = examples[Number(btn.dataset.guideTry)];
        if (!ex) return;
        $("promptInput").value = ex.better;
        closeGuideModal();
        setTimeout(() => $("promptInput").focus(), 40);
        toast("Example placed in the box — customize it and click Run ➤!", "ok");
      });
    });
  }

  const glossary = Array.isArray(window.AA_FILE_GLOSSARY) ? window.AA_FILE_GLOSSARY : [];
  const glEl = $("guideGlossaryList");
  if (glEl) {
    glEl.innerHTML = glossary
      .map(
        (g) => `<div class="glossary-card">
          <div><span class="glossary-file">${esc(g.icon)} ${esc(g.file)}</span></div>
          <strong>${esc(g.role)}</strong>
          <span class="muted">${esc(g.desc)}</span>
        </div>`
      )
      .join("");
  }
}

function openGuideModal() {
  renderGuideModal();
  $("guideBackdrop").hidden = false;
  $("guideModal").hidden = false;
}
function closeGuideModal() {
  $("guideBackdrop").hidden = true;
  $("guideModal").hidden = true;
}

$("openTemplatesBtn")?.addEventListener("click", () => openTemplatesModal());
$("chipTemplatesBtn")?.addEventListener("click", () => openTemplatesModal());
$("templatesClose")?.addEventListener("click", closeTemplatesModal);
$("templatesBackdrop")?.addEventListener("click", closeTemplatesModal);
$("openGuideBtn")?.addEventListener("click", openGuideModal);
$("chipGuideBtn")?.addEventListener("click", openGuideModal);
$("guideClose")?.addEventListener("click", closeGuideModal);
$("guideCloseBtn")?.addEventListener("click", closeGuideModal);
$("guideBackdrop")?.addEventListener("click", closeGuideModal);
$("guideOpenTemplatesBtn")?.addEventListener("click", () => {
  closeGuideModal();
  openTemplatesModal();
});
$("wthOpenGalleryBtn")?.addEventListener("click", () => {
  const typedName = ($("newAppName")?.value || "").trim();
  if (typedName && $("tplSiteName")) $("tplSiteName").value = typedName;
  closeNewAppModal();
  openTemplatesModal();
});
$("tplSiteName")?.addEventListener("input", () => {
  state.tplPromptEdited = false;
  updateTemplatePromptPreview(true);
});
$("tplExtraIdea")?.addEventListener("input", () => {
  state.tplPromptEdited = false;
  updateTemplatePromptPreview(true);
});
$("tplPromptPreview")?.addEventListener("input", () => {
  state.tplPromptEdited = true;
});
$("tplFillPromptBtn")?.addEventListener("click", () => {
  const prompt = ($("tplPromptPreview")?.value || "").trim();
  if (!prompt) return;
  $("promptInput").value = prompt;
  closeTemplatesModal();
  setTimeout(() => $("promptInput").focus(), 40);
  toast("Prompt ready — tweak anything you like and click Run ➤.", "ok");
});
$("tplBuildNowBtn")?.addEventListener("click", buildFromTemplate);

document.addEventListener("click", (e) => {
  if (e.target.closest("#emptyTemplatesBtn")) {
    openTemplatesModal();
    return;
  }
  if (e.target.closest("#emptyGuideBtn")) {
    openGuideModal();
    return;
  }
  const tplBtn = e.target.closest("[data-open-template]");
  if (tplBtn && tplBtn.dataset.openTemplate) {
    openTemplatesModal(tplBtn.dataset.openTemplate);
  }
});

/* ---------------- boot ---------------- */
(async function boot() {
  switchTab("code");
  await refreshStatus();
  await loadModels(false);
  await loadWorkspaceProjects();
  await loadTree();
  await pollOnce();
  if (state.status?.settings?.project_dir) {
    await openStarterFileFromTree();
    try {
      const pst = await api("/api/preview/status");
      renderPreview(pst);
      if (pst.state === "idle" || pst.state === "stopped") {
        startPreviewQuietly(false);
      }
    } catch (_) {}
  } else if (!state.promptedNoApp) {
    state.promptedNoApp = true;
    openNewAppModal("template");
  }
  setInterval(refreshStatus, 8000);
})();
