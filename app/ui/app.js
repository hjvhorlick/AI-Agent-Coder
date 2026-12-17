"use strict";
/* AI Coding Assistant — frontend. Plain JS, talks to the loopback API. */

const $ = (id) => document.getElementById(id);
const API_KEY = (() => {
  if (window.__AA_KEY__) return window.__AA_KEY__;  // injected by the server into app.js
  const fromHash = new URLSearchParams(location.hash.replace(/^#/, "")).get("k");
  if (fromHash) sessionStorage.setItem("aa_key", fromHash);
  return fromHash || sessionStorage.getItem("aa_key") || "";
})();

let state = {
  status: null,
  models: [],            // raw model dicts from the API (already ranked)
  selectedModel: "",
  activitySeq: 0,
  msgSeq: 0,
  running: false,
  compareBusy: false,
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
    // Stale cached page/key (e.g. preview restarted): reload once to pick
    // up the fresh injected key instead of failing every request.
    sessionStorage.setItem("aa_reloaded", "1");
    location.reload();
    return new Promise(() => {}); // never resolves; navigation takes over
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

/* Tiny safe markdown subset for assistant replies (input is HTML-escaped first). */
function renderMd(raw) {
  let html = esc(raw);
  html = html.replace(/```(\w*)\n([\s\S]*?)```/g, (_, _lang, code) => `<pre><code>${code}</code></pre>`);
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

/* ---------------- navigation ---------------- */
function showView(name) {
  document.querySelectorAll(".nav-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.view === name));
  document.querySelectorAll(".view").forEach((v) => { v.hidden = v.id !== "view-" + name; });
}
document.querySelectorAll(".nav-btn").forEach((b) =>
  b.addEventListener("click", () => showView(b.dataset.view)));
document.querySelectorAll("[data-goto]").forEach((b) =>
  b.addEventListener("click", () => showView(b.dataset.goto)));

/* ---------------- status ---------------- */
function setDot(el, cls) { el.className = "dot" + (cls ? " " + cls : ""); }

function renderStatus(st) {
  state.status = st;
  const ob = st.onboarding;
  setDot($("dotToken"), st.has_token ? "ok" : "bad");
  $("sideToken").textContent = st.has_token ? "Hugging Face token saved" : "No token saved — add in Settings";
  setDot($("dotToken2"), st.has_token ? "ok" : "bad");
  $("tokenStatus").textContent = st.has_token
    ? `Token saved securely (${st.token_storage}).`
    : "No token saved.";
  if ($("dotOrToken")) {
    setDot($("dotOrToken"), st.has_openrouter_token ? "ok" : "");
    $("orTokenStatus").textContent = st.has_openrouter_token
      ? "OpenRouter key saved — its FREE models are unlocked."
      : "No OpenRouter key saved (only needed for OpenRouter :free models).";
  }

  const oc = st.opencode;
  if (oc.pending) { setDot($("dotOpenCode"), "warn"); $("sideOpenCode").textContent = "OpenCode: checking…"; }
  else if (oc.found) { setDot($("dotOpenCode"), "ok"); $("sideOpenCode").textContent = `OpenCode ${oc.version || ""}`.trim(); }
  else { setDot($("dotOpenCode"), "bad"); $("sideOpenCode").textContent = "OpenCode not found"; }
  setDot($("dotOpenCode2"), oc.pending ? "warn" : oc.found ? "ok" : "bad");
  $("opencodeStatus").textContent = oc.pending ? "Checking for OpenCode…"
    : oc.found ? `OpenCode ${oc.version} found at ${oc.path}` : "OpenCode not found on this computer.";
  $("installOpenCodeBtn").disabled = st.opencode_installing;
  $("installOpenCodeBtn").textContent = st.opencode_installing ? "Installing OpenCode…" : "Install OpenCode via npm";
  $("opencodeHint").textContent = st.opencode_installing
    ? "Watch the Activity panel in Chat for progress." : "";
  if (document.activeElement !== $("opencodePathInput")) {
    $("opencodePathInput").value = st.settings.opencode_path || "";
  }

  const mm = st.models_meta;
  if (mm) {
    setDot($("dotModels"), "ok");
    $("sideModels").textContent = `${mm.count} models (${mm.free_count} FREE)`;
  }

  // onboarding
  const allDone = ob.token && ob.model && ob.project;
  $("onboarding").hidden = allDone;
  $("stepToken").classList.toggle("done", ob.token);
  $("stepModel").classList.toggle("done", ob.model);
  $("stepProject").classList.toggle("done", ob.project);

  const s = st.settings;
  if (document.activeElement !== $("projectPath")) $("projectPath").value = s.project_dir || "";
  if (document.activeElement !== $("modelSelect")) $("modelSelect").value = s.hf_model || "";
  if (document.activeElement !== $("agentSelect")) $("agentSelect").value = s.agent || "build";
  if (document.activeElement !== $("billToInput")) $("billToInput").value = s.bill_to_org || "";
  if (document.activeElement !== $("autoApproveInput")) $("autoApproveInput").checked = !!s.auto_approve;
  state.selectedModel = s.hf_model || "";
  updateComposerHint();
}

function updateComposerHint() {
  const st = state.status;
  if (!st) return;
  const s = st.settings;
  const bits = [];
  if (s.hf_model === "auto/free") bits.push("🤖 Auto FREE mode — app picks an available free model each task");
  else bits.push(s.hf_model ? `Model: ${s.hf_model}` : "No model chosen");
  bits.push(s.project_dir ? `Project: ${s.project_dir.split(/[\\/]/).pop()}` : "No project chosen");
  const isHfModel = !s.hf_model || s.hf_model.startsWith("huggingface/");
  const isOrModel = (s.hf_model || "").startsWith("openrouter/");
  if (!st.has_token && isHfModel) bits.push("Add your HF token in Settings (or pick a FREE model)");
  if (!st.has_openrouter_token && isOrModel) bits.push("Add your free OpenRouter key in Settings");
  if (!st.opencode.found && !st.opencode.pending) bits.push("OpenCode not installed");
  $("composerHint").textContent = bits.join(" · ");
}

async function refreshStatus() {
  try { renderStatus(await api("/api/status")); }
  catch (e) { setDot($("dotToken"), "warn"); }
}

/* ---------------- models ---------------- */
function modelOptionLabel(m) {
  const price = m.best_input_price === null && m.best_output_price === null
    ? "price n/a" : `${fmtPrice(m.best_input_price)} in / ${fmtPrice(m.best_output_price)} out per 1M`;
  return `${m.is_free ? "FREE · " : ""}${m.id} — ${price}${m.supports_tools ? "" : " · chat only"}`;
}

function populateModelSelects() {
  const sel = $("modelSelect");
  const current = state.selectedModel || sel.value;
  sel.innerHTML = "";
  const autoOpt = document.createElement("option");
  autoOpt.value = "auto/free";
  autoOpt.textContent = "🤖 Auto (FREE) — app picks an available free model for each task";
  sel.appendChild(autoOpt);
  for (const m of state.models) {
    const o = document.createElement("option");
    o.value = m.opencode_spec || m.id; o.textContent = modelOptionLabel(m);
    sel.appendChild(o);
  }
  sel.value = current || "auto/free";

  // Compare/Test calls provider APIs directly (HF + OpenRouter), so its
  // picker lists those; OpenCode built-in free models run via Chat only.
  const hfModels = state.models.filter((m) => (m.provider || "huggingface") !== "opencode");
  const picker = $("comparePicker");
  const chosen = new Set([...picker.selectedOptions].map((o) => o.value));
  picker.innerHTML = "";
  for (const m of hfModels) {
    const o = document.createElement("option");
    o.value = m.opencode_spec || m.id; o.textContent = modelOptionLabel(m);
    if (chosen.has(o.value)) o.selected = true;
    picker.appendChild(o);
  }
  if (!chosen.size && hfModels.length) {
    // default: current model (if direct-testable) + first FREE alternative
    const curSpec = state.selectedModel || "";
    const first = hfModels.find((m) => m.opencode_spec === curSpec) || hfModels[0];
    const alt = hfModels.find((m) => m.opencode_spec !== first.opencode_spec && m.is_free && m.supports_tools)
      || hfModels.find((m) => m.opencode_spec !== first.opencode_spec);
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
    const badges = [
      m.is_free
        ? '<span class="badge free">FREE</span>'
        : (m.pricing_known
          ? '<span class="badge paid">Paid</span>'
          : '<span class="badge unknown">Offline · price unknown</span>'),
      m.supports_tools ? '<span class="badge tools">✓ Tool use (coding)</span>' : '<span class="badge chatonly">Chat only</span>',
    ].join(" ");
    card.innerHTML = `
      <div class="mc-head"><div class="mc-id">${esc(m.id)}</div><div>${badges}</div></div>
      <div class="mc-price">${esc(price)}</div>
      <div class="mc-meta">${m.context_length ? `<span class="prov">Context ${fmtCtx(m.context_length)}</span>` : ""}
        ${m.throughput ? `<span class="prov">${Math.round(m.throughput)} tok/s</span>` : ""}</div>
      <div class="providers">${providers}</div>
      ${m.note ? `<div class="mc-price">${esc(m.note)}</div>` : ""}
      <div class="mc-actions">
        <button class="btn ${state.selectedModel === (m.opencode_spec || m.id) ? "secondary" : "primary"}" data-use="${esc(m.opencode_spec || m.id)}">
          ${state.selectedModel === (m.opencode_spec || m.id) ? "✓ Selected" : "Use this model"}</button>
        ${(m.provider || "huggingface") !== "opencode" ? `<button class="btn secondary" data-test="${esc(m.opencode_spec || m.id)}">Test</button>` : ""}
      </div>`;
    frag.appendChild(card);
  }
  wrap.appendChild(frag);
  wrap.querySelectorAll("[data-use]").forEach((b) =>
    b.addEventListener("click", () => selectModel(b.dataset.use)));
  wrap.querySelectorAll("[data-test]").forEach((b) =>
    b.addEventListener("click", () => {
      preselectCompare([b.dataset.test]);
      showView("compare");
    }));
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
      FREE badges can't be loaded right now, so no model is marked FREE or Paid here. Connect to the internet
      and click <strong>↻ Refresh list</strong> to load the live catalogue with real FREE models.`;
    return;
  }
  const freeCount = state.models.filter((m) => m.is_free).length;
  $("freeExplainer").innerHTML = freeCount
    ? `Right now <strong>${freeCount}</strong> of ${state.models.length} models are
      <span class="badge free">FREE</span> on at least one live provider. Free badges come and go as providers
      run promotions — check the price before big jobs. Paid models need Hugging Face credits (free accounts
      must buy credits, or use PRO which includes $2/month).`
    : `<strong>0 models are FREE right now</strong> on the live providers — promotions change often, so
      refresh later. The list is sorted cheapest-first after the FREE section; paid models need Hugging Face
      credits (free accounts must buy credits, or use PRO which includes $2/month).`;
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
    toast(`Model set to ${id} — applies to your next message, no restart needed.`, "ok");
  } catch (e) { toast(e.message, "error"); }
}

$("modelSelect").addEventListener("change", (e) => selectModel(e.target.value));
$("refreshModelsBtn").addEventListener("click", () => loadModels(true));
$("refreshModelsBtn2").addEventListener("click", () => loadModels(true));
$("modelSearch").addEventListener("input", renderModelCards);
$("modelFilter").addEventListener("change", renderModelCards);

/* ---------------- project ---------------- */
async function pickProject() {
  try {
    const data = await api("/api/project/pick", { method: "POST", body: {} });
    if (data.ok) {
      toast(`Project folder: ${data.project_dir}`, "ok");
      await refreshStatus();
    }
  } catch (e) { toast(e.message, "error"); }
}
$("browseProjectBtn").addEventListener("click", pickProject);
$("onboardBrowseBtn").addEventListener("click", pickProject);
$("projectPath").addEventListener("change", async (e) => {
  const value = e.target.value.trim();
  if (!value) return;
  try {
    const data = await api("/api/project", { method: "POST", body: { path: value } });
    toast(`Project folder: ${data.project_dir}`, "ok");
    await refreshStatus();
  } catch (err) {
    toast(err.message, "error");
    await refreshStatus();
  }
});

/* ---------------- chat & activity ---------------- */
function appendMessage(msg) {
  const empty = $("emptyState");
  if (empty) empty.remove();
  const el = document.createElement("div");
  el.className = "msg " + msg.role + (msg.error ? " error" : "");
  el.innerHTML = msg.role === "assistant"
    ? renderMd(msg.text)
    : `<div>${esc(msg.text)}</div>`;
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
  const span = document.createElement("span");
  span.innerHTML = `<span class="icon">${icon}</span><span>${esc(entry.text)}</span>`;
  el.appendChild(span);
  list.appendChild(el);
  list.scrollTop = list.scrollHeight;
}

function setRunning(running) {
  state.running = running;
  $("sendBtn").hidden = running;
  $("stopBtn").hidden = !running;
  $("runSpinner").hidden = !running;
  $("promptInput").disabled = running;
}

async function pollOnce() {
  try {
    const q = `activity_since=${state.activitySeq}&msg_since=${state.msgSeq}`;
    const data = await api("/api/poll?" + q);
    for (const m of data.messages || []) appendMessage(m);
    if ((data.messages || []).length) state.msgSeq = data.messages_seq;
    for (const a of data.activity || []) appendActivity(a);
    if ((data.activity || []).length) state.activitySeq = data.activity_seq;
    setRunning(!!data.running);
  } catch (_) { /* transient; next tick retries */ }
}
setInterval(pollOnce, 1200);

async function sendTask() {
  const prompt = $("promptInput").value.trim();
  if (!prompt || state.running) return;
  try {
    await api("/api/task", { method: "POST", body: { prompt, agent: $("agentSelect").value } });
    $("promptInput").value = "";
    setRunning(true);
    await pollOnce();
  } catch (e) { toast(e.message, "error"); }
}
$("sendBtn").addEventListener("click", sendTask);
$("promptInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendTask(); }
});
$("stopBtn").addEventListener("click", async () => {
  try { await api("/api/task/stop", { method: "POST", body: {} }); toast("Stop requested…"); }
  catch (e) { toast(e.message, "error"); }
});
$("agentSelect").addEventListener("change", async (e) => {
  try { await api("/api/settings", { method: "POST", body: { agent: e.target.value } }); }
  catch (_) { /* non-critical */ }
});
$("clearActivityBtn").addEventListener("click", () => {
  $("activityList").innerHTML = '<p class="muted small">Cleared. New activity will appear here.</p>';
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

/* ---------------- settings ---------------- */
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
  if (!confirm("Remove the saved Hugging Face token from this app (and from OpenCode's credential file)?"))
    return;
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
  if (!confirm("Remove the saved OpenRouter key from this app (and from OpenCode)?"))
    return;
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
    toast(info.found ? `OpenCode ${info.version} detected.` : (info.error || "OpenCode not found."), info.found ? "ok" : "error");
    await refreshStatus();
  } catch (e) { toast(e.message, "error"); }
  finally { $("detectOpenCodeBtn").disabled = false; }
});
$("installOpenCodeBtn").addEventListener("click", async () => {
  try {
    await api("/api/opencode/install", { method: "POST", body: {} });
    toast("Installing OpenCode in the background — watch the Activity panel in Chat.", "ok");
    showView("chat");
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

/* ---------------- boot ---------------- */
(async function boot() {
  await refreshStatus();
  await loadModels(false);
  await pollOnce();
  // Refresh status occasionally so OpenCode detection/install progress shows.
  setInterval(refreshStatus, 8000);
})();
