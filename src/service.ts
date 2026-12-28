import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBuiltinAgent } from "./builtinAgent.js";
import { CheckpointManager } from "./checkpoint.js";
import * as fallbackModels from "./fallbackModels.js";
import { GitHubClient } from "./githubClient.js";
import { HFClient, HFError, ModelInfo, normalizeTokenInput } from "./hfClient.js";
import { findOpencode, OpenCodeInfo, OpenCodeRunner, whichExecutable } from "./opencodeRunner.js";
import { OpenRouterClient } from "./openrouterClient.js";
import { PreviewModePreference, PreviewRunner, PreviewStatus } from "./previewRunner.js";
import { AppCheckResult, runProjectHealthCheck } from "./projectCheck.js";
import { getMaskedProjectEnv, loadProjectEnv, updateProjectEnv } from "./projectEnv.js";
import { redact } from "./redact.js";
import { GITHUB_KEY, OPENROUTER_KEY, SecretStore } from "./secretStore.js";
import { SettingsStore } from "./settings.js";

export const MODEL_CACHE_TTL_MS = 600_000;
const MAX_ACTIVITY = 500;
const TEST_SYSTEM_PROMPT = "You are a helpful coding assistant. Answer concisely and practically.";
const KNOWN_PROVIDERS = new Set(["huggingface", "opencode", "openrouter", "auto"]);
const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  ".cache",
  "target",
]);

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServiceError";
  }
}

export interface ActivityEntry {
  seq: number;
  ts: number;
  kind: string;
  text: string;
  tool: string;
}

export interface ChatMessage {
  seq: number;
  id: number;
  role: "user" | "assistant";
  text: string;
  ts: number;
  error: boolean;
}

interface ModelCache {
  models: ModelInfo[];
  source: "live" | "fallback";
  error: string | null;
  fetched_at_ts: number;
}

interface TreeNode {
  name: string;
  path: string;
  type: "dir" | "file";
  children?: TreeNode[];
}

export class AppService {
  static readonly AUTO_FREE_SPEC = "auto/free";

  private settingsStore: SettingsStore;
  private secrets: SecretStore;
  private hf: HFClient;
  private or: OpenRouterClient;
  private gh: GitHubClient;
  private runner: OpenCodeRunner;
  readonly preview: PreviewRunner;

  private activity: ActivityEntry[] = [];
  private activitySeq = 0;
  private messages: ChatMessage[] = [];
  private msgSeq = 0;
  private running = false;
  private runId = 0;
  private handle: ReturnType<OpenCodeRunner["start"]> | null = null;
  private builtinAbort: AbortController | null = null;
  private lastRun: Record<string, unknown> | null = null;
  private sessionId = "";
  private sessionKey: string | null = null;
  private lastAutoSpec: string | null = null;
  private installing = false;
  private readonly checkpoints = new CheckpointManager();

  private modelCache: ModelCache | null = null;
  private token: string | null = null;
  private orToken: string | null = null;
  private ghToken: string | null = null;
  private hfOutOfCredit = false;

  private opencodeExe: string;
  private opencodeInfo: OpenCodeInfo;
  private opencodeDetected = false;
  private detectGen = 0;

  constructor(
    settingsStore: SettingsStore,
    secretStore: SecretStore,
    options: {
      hfClient?: HFClient;
      openrouterClient?: OpenRouterClient;
      githubClient?: GitHubClient;
      runner?: OpenCodeRunner;
      previewRunner?: PreviewRunner;
    } = {}
  ) {
    this.settingsStore = settingsStore;
    this.secrets = secretStore;
    this.hf = options.hfClient ?? new HFClient();
    this.or = options.openrouterClient ?? new OpenRouterClient();
    this.gh = options.githubClient ?? new GitHubClient();
    this.runner = options.runner ?? new OpenCodeRunner();
    this.preview = options.previewRunner ?? new PreviewRunner();

    try {
      this.token = secretStore.get() || (process.env.HF_TOKEN?.trim() || null);
    } catch {
      this.token = process.env.HF_TOKEN?.trim() || null;
    }
    try {
      this.orToken = secretStore.get(OPENROUTER_KEY) || (process.env.OPENROUTER_API_KEY?.trim() || null);
    } catch {
      this.orToken = process.env.OPENROUTER_API_KEY?.trim() || null;
    }
    try {
      const savedGh = secretStore.get(GITHUB_KEY) || process.env.GITHUB_TOKEN?.trim() || "";
      this.ghToken = normalizeTokenInput(savedGh) || null;
    } catch {
      this.ghToken = normalizeTokenInput(process.env.GITHUB_TOKEN || "") || null;
    }

    const settings = settingsStore.get();
    this.opencodeExe = findOpencode(settings.opencode_path) || "";
    this.opencodeInfo = new OpenCodeInfo({
      found: false,
      path: this.opencodeExe,
      error: this.opencodeExe ? "" : "OpenCode executable not found.",
    });

    setImmediate(() => {
      this.detectBackground();
    });
  }

  private detectBackground(): void {
    const gen = this.detectGen;
    const exe = this.opencodeExe;
    const info = exe ? this.runner.detect(exe) : this.opencodeInfo;
    if (gen !== this.detectGen) return;
    this.opencodeInfo = info;
    this.opencodeDetected = true;
    if (info.found) {
      if (this.token) {
        try {
          this.runner.ensureAuth(info, this.token, "huggingface");
        } catch {
          // ignore
        }
      }
      if (this.orToken) {
        try {
          this.runner.ensureAuth(info, this.orToken, "openrouter");
        } catch {
          // ignore
        }
      }
    }
  }

  private allSecrets(): string[] {
    const out: string[] = [];
    if (this.token) out.push(this.token);
    if (this.orToken) out.push(this.orToken);
    if (this.ghToken) out.push(this.ghToken);
    const proj = this.settingsStore.get().project_dir;
    if (proj && fs.existsSync(proj)) {
      for (const v of Object.values(loadProjectEnv(proj))) {
        if (v && v.length >= 6) out.push(v);
      }
    }
    return out;
  }

  private appendActivity(kind: string, text: string, tool = ""): ActivityEntry {
    this.activitySeq += 1;
    const entry: ActivityEntry = {
      seq: this.activitySeq,
      ts: Date.now() / 1000,
      kind,
      text: redact(text, this.allSecrets()),
      tool,
    };
    this.activity.push(entry);
    if (this.activity.length > MAX_ACTIVITY) {
      this.activity = this.activity.slice(-MAX_ACTIVITY);
    }
    return entry;
  }

  private appendMessage(role: "user" | "assistant", text: string, error = false): ChatMessage {
    this.msgSeq += 1;
    const msg: ChatMessage = {
      seq: this.msgSeq,
      id: this.msgSeq,
      role,
      text: redact(text, this.allSecrets()),
      ts: Date.now() / 1000,
      error,
    };
    this.messages.push(msg);
    return msg;
  }

  static modelKey(value: string): string {
    const v = (value || "").trim();
    if (!v) return "";
    const head = v.split("/", 1)[0];
    return KNOWN_PROVIDERS.has(head) ? v : `huggingface/${v}`;
  }

  static providerOf(value: string): string {
    const key = AppService.modelKey(value);
    return key.includes("/") ? key.split("/", 1)[0] : "huggingface";
  }

  async resolveAutoModel(
    exclude: Set<string> = new Set(),
    allowOpencodeProvider = true,
    allowPaidHfFallback = true
  ): Promise<ModelInfo | null> {
    if (!this.modelCache) {
      await this.listModels();
    }
    const cache = this.modelCache;
    if (!cache) return null;

    const rank: Record<string, number> = { opencode: 0, openrouter: 1, huggingface: 2 };
    const candidates: ModelInfo[] = [];
    for (const m of cache.models) {
      if (!m.is_free || !m.supports_tools) continue;
      if (exclude.has(m.opencode_spec)) continue;
      if (!allowOpencodeProvider && m.provider === "opencode") continue;
      if (m.provider === "openrouter" && !this.orToken) continue;
      if (m.provider === "huggingface" && !this.token) continue;
      candidates.push(m);
    }

    if (candidates.length) {
      candidates.sort((a, b) => (rank[a.provider] ?? 3) - (rank[b.provider] ?? 3));
      if (this.lastAutoSpec) {
        const idx = candidates.findIndex((m) => m.opencode_spec === this.lastAutoSpec);
        if (idx > 0) {
          const [picked] = candidates.splice(idx, 1);
          candidates.unshift(picked);
        }
      }
      return candidates[0];
    }

    // If no $0-badged model is available (e.g. HF Inference Providers lists 0 free models)
    // and the user explicitly saved a Hugging Face token (that hasn't hit 402), pick the best low-cost HF coding model.
    if (allowPaidHfFallback && this.token && !this.hfOutOfCredit) {
      const preferredIds = [
        "Qwen/Qwen2.5-Coder-32B-Instruct",
        "Qwen/Qwen3-Coder-30B-A3B-Instruct",
        "openai/gpt-oss-120b",
        "deepseek-ai/DeepSeek-V3.1",
        "meta-llama/Llama-3.3-70B-Instruct",
      ];
      const hfCandidates = cache.models.filter(
        (m) =>
          m.provider === "huggingface" &&
          m.supports_tools &&
          !exclude.has(m.opencode_spec)
      );
      if (hfCandidates.length) {
        hfCandidates.sort((a, b) => {
          const ai = preferredIds.indexOf(a.id);
          const bi = preferredIds.indexOf(b.id);
          if (ai !== -1 || bi !== -1) {
            if (ai === -1) return 1;
            if (bi === -1) return -1;
            return ai - bi;
          }
          const ap = a.best_output_price ?? Number.POSITIVE_INFINITY;
          const bp = b.best_output_price ?? Number.POSITIVE_INFINITY;
          return ap - bp;
        });
        if (this.lastAutoSpec) {
          const idx = hfCandidates.findIndex((m) => m.opencode_spec === this.lastAutoSpec);
          if (idx > 0) {
            const [picked] = hfCandidates.splice(idx, 1);
            hfCandidates.unshift(picked);
          }
        }
        return hfCandidates[0];
      }
    }

    return null;
  }

  private requireOpenCode(): OpenCodeInfo {
    let info = this.opencodeInfo;
    if (!info.found) {
      if (info.path) {
        this.detectOpencode(null, true);
        info = this.opencodeInfo;
      }
      if (!info.found) {
        throw new ServiceError(
          "OpenCode isn't installed here. Add a free OpenRouter key or Hugging Face token in ⚙ Settings to use the built-in AI builder right away (or install OpenCode under Settings → OpenCode)."
        );
      }
    }
    return info;
  }

  getStatus() {
    const settings = this.settingsStore.get();
    const settingsDict = {
      ...settings,
      hf_model: settings.hf_model ? AppService.modelKey(settings.hf_model) : settings.hf_model,
    };
    const modelsMeta = this.modelCache
      ? {
          source: this.modelCache.source,
          fetched_at: this.modelCache.fetched_at_ts / 1000,
          error: this.modelCache.error,
          count: this.modelCache.models.length,
          free_count: this.modelCache.models.filter((m) => m.is_free).length,
        }
      : null;
    const prov = AppService.providerOf(settingsDict.hf_model || "");
    const projDir = settings.project_dir || "";
    const latestCp = projDir ? this.checkpoints.latestFor(projDir) : null;
    return {
      has_token: this.token !== null,
      has_openrouter_token: this.orToken !== null,
      has_github_token: this.ghToken !== null,
      token_storage: this.secrets.description,
      settings: settingsDict,
      opencode: { ...this.opencodeInfo.toDict(), pending: !this.opencodeDetected },
      opencode_installing: this.installing,
      running: this.running,
      can_undo: latestCp !== null,
      undo_label: latestCp?.label || "",
      checkpoint_count: projDir ? this.checkpoints.countFor(projDir) : 0,
      models_meta: modelsMeta,
      onboarding: {
        token: this.token !== null || this.orToken !== null || prov === "auto" || prov === "opencode",
        model: Boolean(settings.hf_model),
        project: Boolean(settings.project_dir),
        opencode: this.opencodeInfo.found,
      },
    };
  }

  detectOpencode(overridePath: string | null = null, refresh = true) {
    this.detectGen += 1;
    if (overridePath !== null) {
      this.settingsStore.update({ opencode_path: overridePath });
      this.opencodeExe = findOpencode(overridePath) || "";
    }
    const exe = this.opencodeExe;
    const info = !exe
      ? new OpenCodeInfo({ found: false, error: "OpenCode executable not found." })
      : this.runner.detect(exe, refresh);
    this.opencodeInfo = info;
    this.opencodeDetected = true;
    if (info.found && this.token) {
      this.runner.ensureAuth(info, this.token);
    }
    return { ...info.toDict(), pending: false };
  }

  // -- tokens ---------------------------------------------------------------
  async saveToken(rawToken: string) {
    const token = normalizeTokenInput(rawToken);
    if (!token) throw new ServiceError("Paste your Hugging Face token first.");
    let verified = false;
    let user: string | null = null;
    let warning: string | null = null;
    try {
      const res = await this.hf.validateToken(token);
      user = res.name;
      if (res.warning) warning = res.warning;
      verified = !res.warning;
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        throw new ServiceError(err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      warning = `Saved, but we couldn't verify it right now (${msg}) You can check it again later in Settings.`;
    }
    this.secrets.set(token);
    this.token = token;
    this.hfOutOfCredit = false;
    this.appendActivity("info", `Hugging Face token saved (${this.secrets.description}).`);
    if (this.opencodeInfo.found) {
      for (const w of this.runner.ensureAuth(this.opencodeInfo, token)) {
        this.appendActivity("info", w);
      }
    }
    return {
      ok: true,
      verified,
      user,
      warning,
      has_token: true,
      token_storage: this.secrets.description,
    };
  }

  removeToken() {
    this.secrets.delete();
    this.token = null;
    this.hfOutOfCredit = false;
    if (this.opencodeInfo.found) {
      try {
        this.runner.removeAuth(this.opencodeInfo);
      } catch {
        // ignore
      }
    }
    this.appendActivity("info", "Hugging Face token removed from this app and from OpenCode.");
    return { ok: true, has_token: false };
  }

  async validateSavedToken() {
    if (!this.token) throw new ServiceError("No token saved yet.");
    try {
      const res = await this.hf.validateToken(this.token);
      if (res.warning) {
        throw new ServiceError(res.warning);
      }
      return { ok: true, user: res.name };
    } catch (err) {
      if (err instanceof ServiceError) throw err;
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  async saveOpenRouterToken(rawToken: string) {
    const token = normalizeTokenInput(rawToken);
    if (!token) throw new ServiceError("Paste your OpenRouter API key first.");
    let verified = false;
    let label: string | null = null;
    let warning: string | null = null;
    try {
      label = (await this.or.validateKey(token)).label;
      verified = true;
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        const msg = err.message.includes("OpenRouter")
          ? err.message
          : "OpenRouter rejected that key (401). Create a free API key at openrouter.ai/settings/keys (not a Provisioning key) and copy the full sk-or-... value.";
        throw new ServiceError(msg);
      }
      const msg = err instanceof Error ? err.message : String(err);
      warning = `Saved, but we couldn't verify it right now (${msg}) You can check it again later in Settings.`;
    }
    this.secrets.set(token, OPENROUTER_KEY);
    this.orToken = token;
    this.appendActivity("info", "OpenRouter key saved for its free models.");
    if (this.opencodeInfo.found) {
      for (const w of this.runner.ensureAuth(this.opencodeInfo, token, "openrouter")) {
        this.appendActivity("info", w);
      }
    }
    return {
      ok: true,
      verified,
      label,
      warning,
      has_openrouter_token: true,
    };
  }

  removeOpenRouterToken() {
    this.secrets.delete(OPENROUTER_KEY);
    this.orToken = null;
    if (this.opencodeInfo.found) {
      try {
        this.runner.removeAuth(this.opencodeInfo, "openrouter");
      } catch {
        // ignore
      }
    }
    this.appendActivity("info", "OpenRouter key removed from this app and from OpenCode.");
    return { ok: true, has_openrouter_token: false };
  }

  async validateSavedOpenRouterToken() {
    if (!this.orToken) throw new ServiceError("No OpenRouter key saved yet.");
    try {
      const res = await this.or.validateKey(this.orToken);
      return { ok: true, label: res.label };
    } catch (err) {
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  async saveGithubToken(rawToken: string) {
    const token = normalizeTokenInput(rawToken);
    if (!token) throw new ServiceError("Paste your GitHub token first.");
    let verified = false;
    let user: string | null = null;
    let warning: string | null = null;
    try {
      const res = await this.gh.validateToken(token);
      user = res.login;
      if (res.warning) warning = res.warning;
      verified = !res.warning;
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        throw new ServiceError(err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      warning = `Saved, but we couldn't verify it right now (${msg}) You can check it again later in Settings.`;
    }
    this.secrets.set(token, GITHUB_KEY);
    this.ghToken = token;
    this.appendActivity("info", `GitHub token saved (${this.secrets.description}).`);
    return {
      ok: true,
      verified,
      user,
      warning,
      has_github_token: true,
    };
  }

  removeGithubToken() {
    this.secrets.delete(GITHUB_KEY);
    this.ghToken = null;
    this.appendActivity("info", "GitHub token removed from this app.");
    return { ok: true, has_github_token: false };
  }

  async validateSavedGithubToken() {
    if (!this.ghToken) throw new ServiceError("No GitHub token saved yet.");
    try {
      const res = await this.gh.validateToken(this.ghToken);
      if (res.warning) {
        throw new ServiceError(res.warning);
      }
      return { ok: true, user: res.login, name: res.name };
    } catch (err) {
      if (err instanceof ServiceError) throw err;
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  // -- models ---------------------------------------------------------------
  async listModels(refresh = false) {
    const cache = this.modelCache;
    const fresh = cache && Date.now() - cache.fetched_at_ts < MODEL_CACHE_TTL_MS;
    if (fresh && !refresh) {
      return this.modelsPayload(cache);
    }

    let baseModels: ModelInfo[];
    let source: "live" | "fallback" = "live";
    let error: string | null = null;

    try {
      baseModels = await this.hf.listModels();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (cache) {
        return this.modelsPayload({
          ...cache,
          error: `Refresh failed (${msg}) Showing the previous list.`,
        });
      }
      baseModels = fallbackModels.fallbackModelIds().map((id) => new ModelInfo({ id }));
      source = "fallback";
      error = `Couldn't fetch the live model list (${msg}) Showing a built-in offline list.`;
    }

    let orModels: ModelInfo[];
    try {
      orModels = await this.or.listModels();
      if (!orModels.length) throw new HFError("OpenRouter returned no free models right now");
    } catch {
      orModels = fallbackModels.buildOpenRouterFreeModels();
    }

    const merged: ModelInfo[] = [];
    const seen = new Set<string>();
    for (const m of [
      ...fallbackModels.buildOpencodeFreeModels(),
      ...orModels,
      ...baseModels,
    ]) {
      if (!seen.has(m.opencode_spec)) {
        seen.add(m.opencode_spec);
        merged.push(m);
      }
    }

    const nextCache: ModelCache = {
      models: merged,
      source,
      error,
      fetched_at_ts: Date.now(),
    };
    this.modelCache = nextCache;

    const selected = AppService.modelKey(this.settingsStore.get().hf_model);
    const specs = new Set(merged.map((m) => m.opencode_spec));
    if (selected !== AppService.AUTO_FREE_SPEC && !specs.has(selected)) {
      this.applyModel(AppService.AUTO_FREE_SPEC, false);
    }
    return this.modelsPayload(nextCache);
  }

  private modelsPayload(cache: ModelCache) {
    return {
      source: cache.source,
      error: cache.error,
      fetched_at: cache.fetched_at_ts / 1000,
      models: cache.models.map((m) => m.toDict()),
    };
  }

  private applyModel(modelId: string, configure = true): void {
    const spec = AppService.modelKey(modelId);
    this.settingsStore.update({ hf_model: spec });
    const key = `${this.settingsStore.get().project_dir}::${spec}`;
    if (this.sessionKey !== key) {
      this.sessionKey = key;
      if (configure) this.sessionId = "";
    }
    if (configure && this.opencodeInfo.found && spec && AppService.providerOf(spec) === "huggingface") {
      const bareId = spec.split("/").slice(1).join("/");
      try {
        for (const w of this.runner.ensureModelConfig(
          this.opencodeInfo,
          bareId,
          this.settingsStore.get().bill_to_org
        )) {
          this.appendActivity("info", w);
        }
      } catch {
        // ignore
      }
    }
  }

  selectModel(modelId: string) {
    const spec = AppService.modelKey(modelId);
    if (!spec) throw new ServiceError("Choose a model first.");
    if (this.modelCache && spec !== AppService.AUTO_FREE_SPEC) {
      const known = new Set([
        ...this.modelCache.models.map((m) => m.opencode_spec),
        ...this.modelCache.models.map((m) => m.id),
      ]);
      if (!known.has(spec) && !known.has((modelId || "").trim())) {
        throw new ServiceError(`Unknown model '${modelId}'. Refresh the model list and try again.`);
      }
    }
    this.applyModel(spec, true);
    this.appendActivity("info", `Model set to ${spec} (applies to the next message).`);
    return { ok: true, model: spec };
  }

  // -- settings -------------------------------------------------------------
  updateSettings(body: Record<string, unknown>) {
    const changes: Partial<ReturnType<SettingsStore["get"]>> = {};
    if ("bill_to_org" in body) {
      changes.bill_to_org = String(body.bill_to_org ?? "").trim();
    }
    if ("auto_approve" in body) {
      changes.auto_approve = Boolean(body.auto_approve);
    }
    if ("agent" in body && (body.agent === "build" || body.agent === "plan")) {
      changes.agent = body.agent;
    }
    if (Object.keys(changes).length) {
      this.settingsStore.update(changes);
    }
    return { ok: true, settings: this.getStatus().settings };
  }

  // -- project --------------------------------------------------------------
  selectProject(projectPath: string) {
    const raw = (projectPath || "").trim();
    if (!raw) {
      throw new ServiceError("Enter an app name first so we can create your app folder automatically.");
    }
    const resolved = path.resolve(raw);
    let isDir = false;
    try {
      isDir = fs.statSync(resolved).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new ServiceError(`'${projectPath}' does not exist. Type an app name to create a new app folder automatically.`);
    }
    this.settingsStore.update({ project_dir: resolved });
    const key = `${resolved}::${AppService.modelKey(this.settingsStore.get().hf_model)}`;
    if (this.sessionKey !== key) {
      this.sessionKey = key;
      this.sessionId = "";
    }
    this.appendActivity("info", `Opened app: ${path.basename(resolved)}`);
    return { ok: true, project_dir: resolved, app_name: path.basename(resolved) };
  }

  pickSandboxWorkspace() {
    const wsDir = path.resolve(process.cwd(), "workspace");
    if (!fs.existsSync(wsDir)) {
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, "index.html"),
        `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>My App Preview</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 40px auto; max-width: 640px; padding: 0 20px; color: #17202b; background: #f8fafc; }
    .card { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 28px; box-shadow: 0 4px 16px rgba(15, 23, 42, .05); }
    h1 { color: #4f46e5; margin-top: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Your App Workspace Is Ready</h1>
    <p>Describe what you want to build in the Chat on the right, and watch your app appear right here.</p>
  </div>
</body>
</html>
`,
        "utf-8"
      );
    }
    return this.selectProject(wsDir);
  }

  listWorkspaceProjects() {
    const wsRoot = path.resolve(process.cwd(), "workspace");
    const projects: Array<{ name: string; path: string }> = [];
    if (fs.existsSync(wsRoot)) {
      if (
        fs.existsSync(path.join(wsRoot, "index.html")) ||
        fs.existsSync(path.join(wsRoot, "package.json"))
      ) {
        projects.push({ name: "workspace (Default)", path: wsRoot });
      }
      try {
        for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
          if (entry.isDirectory() && !entry.name.startsWith(".")) {
            projects.push({ name: entry.name, path: path.join(wsRoot, entry.name) });
          }
        }
      } catch {
        // ignore
      }
    }
    const cur = this.settingsStore.get().project_dir;
    if (cur && fs.existsSync(cur) && !projects.some((p) => path.resolve(p.path) === path.resolve(cur))) {
      projects.unshift({ name: path.basename(cur), path: path.resolve(cur) });
    }
    return { projects };
  }

  createNewProject(rawName: string, template = "website") {
    const cleanName = (rawName || "").trim() || "my-new-app";
    const slug =
      cleanName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "") || "my-new-app";
    const wsRoot = path.resolve(process.cwd(), "workspace");
    let targetDir = path.join(wsRoot, slug);
    let suffix = 2;
    while (fs.existsSync(targetDir)) {
      targetDir = path.join(wsRoot, `${slug}-${suffix}`);
      suffix += 1;
    }
    fs.mkdirSync(targetDir, { recursive: true });

    const title = cleanName.replace(/[<>&"]/g, "");
    if (template === "blank") {
      fs.writeFileSync(
        path.join(targetDir, "index.html"),
        `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <h1>${title}</h1>
  <p>Edit <code>index.html</code>, <code>style.css</code>, and <code>app.js</code> to build your app.</p>
  <script src="app.js"></script>
</body>
</html>
`,
        "utf-8"
      );
      fs.writeFileSync(
        path.join(targetDir, "style.css"),
        `body {\n  font-family: system-ui, sans-serif;\n  margin: 32px;\n  color: #0f172a;\n  background: #f8fafc;\n}\n`,
        "utf-8"
      );
      fs.writeFileSync(
        path.join(targetDir, "app.js"),
        `console.log("${title} ready");\n`,
        "utf-8"
      );
    } else if (template === "webapp") {
      fs.writeFileSync(
        path.join(targetDir, "index.html"),
        `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <main class="container">
    <h1>${title}</h1>
    <p class="subtitle">Track items below — edit code directly or ask AI Coder to add features.</p>
    <form id="itemForm" class="row">
      <input id="itemInput" type="text" placeholder="Add a new item…" required>
      <button type="submit">Add</button>
    </form>
    <ul id="itemList" class="list"></ul>
  </main>
  <script src="app.js"></script>
</body>
</html>
`,
        "utf-8"
      );
      fs.writeFileSync(
        path.join(targetDir, "style.css"),
        `body { font-family: system-ui, sans-serif; background: #f1f5f9; color: #0f172a; margin: 0; padding: 32px 16px; }
.container { max-width: 520px; margin: 0 auto; background: #fff; padding: 24px; border-radius: 14px; box-shadow: 0 4px 20px rgba(15, 23, 42, .08); }
h1 { margin: 0 0 6px; font-size: 24px; color: #4f46e5; }
.subtitle { margin: 0 0 18px; color: #64748b; font-size: 14px; }
.row { display: flex; gap: 8px; }
input { flex: 1; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 14px; }
button { background: #4f46e5; color: #fff; border: 0; border-radius: 8px; padding: 10px 16px; font-weight: 600; cursor: pointer; }
.list { list-style: none; padding: 0; margin: 18px 0 0; display: flex; flex-direction: column; gap: 8px; }
.list li { display: flex; justify-content: space-between; align-items: center; background: #f8fafc; padding: 10px 12px; border-radius: 8px; border: 1px solid #e2e8f0; }
`,
        "utf-8"
      );
      fs.writeFileSync(
        path.join(targetDir, "app.js"),
        `const form = document.getElementById("itemForm");
const input = document.getElementById("itemInput");
const list = document.getElementById("itemList");
const items = JSON.parse(localStorage.getItem("starter_items") || "[]");
function render() {
  list.innerHTML = items.map((t, i) => \`<li><span>\${t}</span><button onclick="removeItem(\${i})">Done</button></li>\`).join("");
  localStorage.setItem("starter_items", JSON.stringify(items));
}
window.removeItem = (i) => { items.splice(i, 1); render(); };
form.addEventListener("submit", (e) => { e.preventDefault(); if (input.value.trim()) { items.push(input.value.trim()); input.value = ""; render(); } });
render();
`,
        "utf-8"
      );
    } else if (template === "game") {
      fs.writeFileSync(
        path.join(targetDir, "index.html"),
        `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; text-align: center; padding: 32px 16px; }
    h1 { color: #38bdf8; }
    .board { display: grid; grid-template-columns: repeat(4, 72px); gap: 10px; justify-content: center; margin: 24px auto; }
    .card { width: 72px; height: 72px; border-radius: 12px; border: 2px solid #334155; background: #1e293b; font-size: 28px; cursor: pointer; display: grid; place-items: center; }
    .card.open { background: #4f46e5; border-color: #818cf8; }
  </style>
</head>
<body>
  <h1>${title}</h1>
  <p id="status">Tap any two cards to find matching pairs!</p>
  <div class="board" id="board"></div>
  <script>
    const icons = ["🚀","🎨","🌟","🎮","🚀","🎨","🌟","🎮"].sort(() => Math.random() - 0.5);
    const board = document.getElementById("board");
    let open = [], matched = 0;
    icons.forEach((icon, i) => {
      const btn = document.createElement("button");
      btn.className = "card";
      btn.textContent = "?";
      btn.onclick = () => {
        if (btn.classList.contains("open") || open.length === 2) return;
        btn.classList.add("open"); btn.textContent = icon;
        open.push({ btn, icon });
        if (open.length === 2) {
          const [a, b] = open;
          if (a.icon === b.icon) { matched += 2; open = []; if (matched === icons.length) document.getElementById("status").textContent = "You won! Edit the code or ask AI Coder to add levels."; }
          else setTimeout(() => { a.btn.classList.remove("open"); b.btn.classList.remove("open"); a.btn.textContent = "?"; b.btn.textContent = "?"; open = []; }, 700);
        }
      };
      board.appendChild(btn);
    });
  </script>
</body>
</html>
`,
        "utf-8"
      );
    } else {
      fs.writeFileSync(
        path.join(targetDir, "index.html"),
        `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>
  <section class="hero">
    <h1>${title}</h1>
    <p>Your app folder was created automatically. Edit <code>index.html</code>, <code>style.css</code>, or <code>app.js</code> to start coding.</p>
  </section>
  <script src="app.js"></script>
</body>
</html>
`,
        "utf-8"
      );
      fs.writeFileSync(
        path.join(targetDir, "style.css"),
        `body { font-family: system-ui, sans-serif; margin: 0; background: #f8fafc; color: #0f172a; }
.hero { max-width: 720px; margin: 48px auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; padding: 36px; box-shadow: 0 8px 24px rgba(15, 23, 42, .06); }
h1 { margin-top: 0; color: #4f46e5; font-size: 32px; }
p { line-height: 1.6; color: #475569; }
`,
        "utf-8"
      );
      fs.writeFileSync(
        path.join(targetDir, "app.js"),
        `// Add your JavaScript for ${title} here\nconsole.log("${title} loaded");\n`,
        "utf-8"
      );
    }

    this.appendActivity("info", `Created new ${template} app "${cleanName}" in workspace/${path.basename(targetDir)}`);
    const selected = this.selectProject(targetDir);
    return { ...selected, app_name: cleanName };
  }

  undoLastChange() {
    if (this.running) {
      throw new ServiceError("Wait for the AI to finish before undoing changes.");
    }
    const root = this.projectRoot();
    const restored = this.checkpoints.restoreLatest(root);
    if (!restored) {
      throw new ServiceError("No earlier checkpoint is available to undo yet.");
    }
    this.sessionId = "";
    const msg = `Restored your project to before: "${restored.label}"`;
    this.appendActivity("info", msg);
    this.appendMessage("assistant", `↶ ${msg}`);
    const nextCp = this.checkpoints.latestFor(root);
    return {
      ok: true,
      restored_label: restored.label,
      can_undo: nextCp !== null,
      undo_label: nextCp?.label || "",
      checkpoint_count: this.checkpoints.countFor(root),
    };
  }

  checkProject(): AppCheckResult {
    const root = this.projectRoot();
    const result = runProjectHealthCheck(root);
    const prev = this.preview.status();
    if (prev.state === "error" && prev.error) {
      result.ok = false;
      result.errors.push(`Preview failed to start: ${prev.error}`);
      result.checks.push({ name: "Live preview", ok: false, detail: prev.error });
      result.summary = `Found ${result.errors.length} problem(s) in your app. Click "Fix it for me" to let the AI repair it.`;
    }
    this.appendActivity(result.ok ? "info" : "error", result.summary);
    return result;
  }

  resetChat() {
    if (this.running) {
      throw new ServiceError("Stop the current task before starting a new chat.");
    }
    this.messages = [];
    this.sessionId = "";
    this.appendActivity("info", "Started a fresh chat session.");
    return { ok: true, messages_seq: this.msgSeq };
  }

  getProjectEnv() {
    const root = this.projectRoot();
    return { ok: true, vars: getMaskedProjectEnv(root) };
  }

  saveProjectEnv(
    updates: Array<{ key: string; value?: string }> = [],
    removeKeys: string[] = []
  ) {
    const root = this.projectRoot();
    try {
      const vars = updateProjectEnv(root, updates, removeKeys);
      this.appendActivity("info", "Updated app API keys & environment settings (.env).");
      return { ok: true, vars };
    } catch (err) {
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  applySavedHfTokenToProjectEnv() {
    if (!this.token) {
      throw new ServiceError("Save your Hugging Face token in ⚙ Settings first.");
    }
    const root = this.projectRoot();
    try {
      const vars = updateProjectEnv(root, [{ key: "HF_TOKEN", value: this.token }]);
      this.appendActivity("info", "Added your saved Hugging Face token to this app's .env as HF_TOKEN.");
      return { ok: true, vars };
    } catch (err) {
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  applySavedGithubTokenToProjectEnv() {
    if (!this.ghToken) {
      throw new ServiceError("Save your GitHub token in ⚙ Settings first.");
    }
    const root = this.projectRoot();
    try {
      const vars = updateProjectEnv(root, [{ key: "GITHUB_TOKEN", value: this.ghToken }]);
      this.appendActivity("info", "Added your saved GitHub token to this app's .env as GITHUB_TOKEN.");
      return { ok: true, vars };
    } catch (err) {
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  private static normalizeGitCloneUrl(rawInput: string): { cloneUrl: string; slug: string; host: string } {
    const trimmed = (rawInput || "").trim();
    if (!trimmed || /\s/.test(trimmed) || trimmed.startsWith("-")) {
      throw new ServiceError("Enter a valid GitHub repository URL (for example: https://github.com/owner/repo).");
    }
    const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
    let url: URL;
    if (shorthand) {
      url = new URL(`https://github.com/${shorthand[1]}/${shorthand[2]}.git`);
    } else {
      try {
        url = new URL(trimmed);
      } catch {
        throw new ServiceError("Enter a valid https:// GitHub repository URL.");
      }
      if (url.protocol !== "https:") {
        throw new ServiceError("Only https:// repository URLs are supported.");
      }
      if (url.username || url.password) {
        throw new ServiceError("Put any GitHub access token in the Token box rather than inside the URL.");
      }
    }
    const segs = url.pathname.replace(/\.git$/, "").split("/").filter(Boolean);
    const rawName = segs[segs.length - 1] || "github-app";
    const slug =
      rawName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "github-app";
    return { cloneUrl: url.toString(), slug, host: url.hostname.toLowerCase() };
  }

  private runChildAsync(
    cmd: string,
    args: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv; secrets?: string[]; timeoutMs?: number } = {}
  ): Promise<{ code: number | null; output: string }> {
    return new Promise((resolve, reject) => {
      const proc = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const chunks: string[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (opts.timeoutMs) {
        timer = setTimeout(() => {
          try {
            proc.kill("SIGTERM");
          } catch {
            // ignore
          }
        }, opts.timeoutMs);
      }
      const onData = (b: Buffer) => chunks.push(b.toString("utf-8"));
      proc.stdout?.on("data", onData);
      proc.stderr?.on("data", onData);
      proc.on("error", (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      proc.on("close", (code) => {
        if (timer) clearTimeout(timer);
        resolve({ code, output: redact(chunks.join(""), opts.secrets ?? []) });
      });
    });
  }

  async cloneGithubRepo(rawUrl: string, rawToken = "") {
    const git = whichExecutable("git");
    if (!git) {
      throw new ServiceError("Git is not installed on this computer. Install Git from git-scm.com first.");
    }
    const { cloneUrl, slug, host } = AppService.normalizeGitCloneUrl(rawUrl);
    const enteredToken = normalizeTokenInput(rawToken);
    if (enteredToken && /^https?:\/\//i.test(enteredToken)) {
      throw new ServiceError(
        "The GitHub token box has a URL in it. Leave it blank for public repos, or paste a ghp_... / github_pat_... token."
      );
    }
    const isGithubHost = host === "github.com" || host.endsWith(".github.com");
    const token = enteredToken || (isGithubHost ? this.ghToken || "" : "");
    const wsRoot = path.resolve(process.cwd(), "workspace");
    fs.mkdirSync(wsRoot, { recursive: true });
    let targetDir = path.join(wsRoot, slug);
    let suffix = 2;
    while (fs.existsSync(targetDir)) {
      targetDir = path.join(wsRoot, `${slug}-${suffix}`);
      suffix += 1;
    }

    this.appendActivity("info", `Importing from GitHub: ${cloneUrl}…`);

    let askpassDir = "";
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
    if (token) {
      askpassDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-askpass-"));
      const isWin = process.platform === "win32";
      const scriptPath = path.join(askpassDir, isWin ? "askpass.cmd" : "askpass.sh");
      const content = isWin
        ? `@echo off\r\necho %~1 | findstr /I "username" >nul\r\nif %errorlevel%==0 (\r\n  echo x-access-token\r\n) else (\r\n  echo %AA_GIT_TOKEN%\r\n)\r\n`
        : `#!/bin/sh\ncase "$1" in\n  [Uu]sername*) printf 'x-access-token\\n' ;;\n  *) printf '%s\\n' "$AA_GIT_TOKEN" ;;\nesac\n`;
      fs.writeFileSync(scriptPath, content, { encoding: "utf-8", mode: 0o700 });
      env.GIT_ASKPASS = scriptPath;
      env.AA_GIT_TOKEN = token;
    }

    try {
      const secrets = [...this.allSecrets(), ...(token ? [token] : [])];
      const cloned = await this.runChildAsync(
        git,
        ["clone", "--depth", "1", "--", cloneUrl, targetDir],
        { env, secrets, timeoutMs: 120_000 }
      );
      if (cloned.code !== 0) {
        try {
          fs.rmSync(targetDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
        throw new ServiceError(
          `Could not import repository (${cloned.output.trim().slice(-240) || "check the URL or token"}).`
        );
      }

      // Install npm dependencies automatically if package.json is present
      if (fs.existsSync(path.join(targetDir, "package.json"))) {
        const npm = whichExecutable("npm");
        if (npm) {
          this.appendActivity("info", "Installing app packages (npm install)…");
          const inst = await this.runChildAsync(npm, ["install"], {
            cwd: targetDir,
            secrets,
            timeoutMs: 120_000,
          });
          if (inst.code === 0) {
            this.appendActivity("info", "App packages installed.");
          } else {
            this.appendActivity("error", `npm install exited with ${inst.code ?? -1}.`);
          }
        }
      }
      this.appendActivity("info", `Imported repository into ${path.basename(targetDir)}.`);
      return this.selectProject(targetDir);
    } finally {
      if (askpassDir) {
        try {
          fs.rmSync(askpassDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  async installProjectDeps() {
    const root = this.projectRoot();
    if (!fs.existsSync(path.join(root, "package.json"))) {
      throw new ServiceError("No package.json found in this app.");
    }
    const npm = whichExecutable("npm");
    if (!npm) {
      throw new ServiceError("Node.js/npm is not installed on this computer.");
    }
    this.appendActivity("info", "Installing packages (npm install)…");
    const res = await this.runChildAsync(npm, ["install"], {
      cwd: root,
      secrets: this.allSecrets(),
      timeoutMs: 120_000,
    });
    if (res.code !== 0) {
      throw new ServiceError(`npm install failed (exit ${res.code ?? -1}): ${res.output.slice(-240)}`);
    }
    this.appendActivity("info", "Packages installed cleanly.");
    return { ok: true };
  }

  private projectRoot(): string {
    const raw = (this.settingsStore.get().project_dir || "").trim();
    if (!raw) {
      throw new ServiceError("Create an app first — enter an app name to create its folder automatically.");
    }
    const resolved = path.resolve(raw);
    try {
      if (!fs.statSync(resolved).isDirectory()) {
        throw new ServiceError("Create an app first — enter an app name to create its folder automatically.");
      }
    } catch {
      throw new ServiceError("Create an app first — enter an app name to create its folder automatically.");
    }
    return resolved;
  }

  projectTree() {
    const root = this.projectRoot();
    let counter = 0;

    const build = (dir: string, depth: number): TreeNode[] => {
      if (depth > 4 || counter > 600) return [];
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return [];
      }
      entries.sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      });

      const nodes: TreeNode[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && (IGNORED_DIRS.has(entry.name) || entry.name.startsWith("."))) {
          continue;
        }
        if (entry.name === ".env") continue;
        counter += 1;
        if (counter > 600) break;
        const full = path.join(dir, entry.name);
        const rel = path.relative(root, full);
        if (entry.isDirectory()) {
          nodes.push({ name: entry.name, path: rel, type: "dir", children: build(full, depth + 1) });
        } else {
          nodes.push({ name: entry.name, path: rel, type: "file" });
        }
      }
      return nodes;
    };

    return { root, name: path.basename(root), children: build(root, 0) };
  }

  readProjectFile(relPath: string) {
    const root = this.projectRoot();
    const target = path.resolve(root, relPath || "");
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new ServiceError("That file is outside the project folder.");
    }
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      throw new ServiceError("File not found in this project.");
    }
    if (!stat.isFile()) throw new ServiceError("File not found in this project.");
    if (stat.size > 512_000) throw new ServiceError("File is too large to display (over 512 KB).");
    const buf = fs.readFileSync(target);
    if (buf.includes(0)) {
      throw new ServiceError("This looks like a binary file — it can't be shown as text.");
    }
    const content = buf.toString("utf-8");
    return { path: path.relative(root, target), content };
  }

  private resolveSafeAppPath(rawRelPath: string, allowRoot = false): { root: string; target: string; rel: string } {
    const root = this.projectRoot();
    const cleaned = (rawRelPath || "").trim().replace(/\\/g, "/");
    if (!cleaned && !allowRoot) {
      throw new ServiceError("Enter a file or folder name.");
    }
    if (cleaned.includes("\0")) {
      throw new ServiceError("Invalid file path.");
    }
    const target = path.resolve(root, cleaned);
    if (target !== root && !target.startsWith(root + path.sep)) {
      throw new ServiceError("That path must stay inside your app folder.");
    }
    if (!allowRoot && target === root) {
      throw new ServiceError("Enter a file or folder name.");
    }
    const rel = path.relative(root, target);
    const parts = rel.split(path.sep).filter(Boolean);
    if (parts.some((p) => p === ".git" || p === "node_modules")) {
      throw new ServiceError("Editing files inside .git or node_modules is blocked.");
    }
    if (parts[parts.length - 1] === ".env") {
      throw new ServiceError("Use the App Keys button to edit .env secrets safely.");
    }
    return { root, target, rel };
  }

  writeProjectFile(relPath: string, content: string) {
    const { target, rel } = this.resolveSafeAppPath(relPath);
    if (typeof content !== "string") {
      throw new ServiceError("File content must be text.");
    }
    if (Buffer.byteLength(content, "utf-8") > 1_048_576) {
      throw new ServiceError("File is too large to save (max 1 MB).");
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, "utf-8");
    this.appendActivity("info", `Saved file: ${rel}`);
    return { ok: true, path: rel };
  }

  createProjectFolder(relPath: string) {
    const { target, rel } = this.resolveSafeAppPath(relPath);
    if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
      throw new ServiceError(`A file named '${rel}' already exists.`);
    }
    fs.mkdirSync(target, { recursive: true });
    this.appendActivity("info", `Created folder: ${rel}`);
    return { ok: true, path: rel };
  }

  renameProjectEntry(oldRelPath: string, newRelPath: string) {
    const src = this.resolveSafeAppPath(oldRelPath);
    const dst = this.resolveSafeAppPath(newRelPath);
    if (!fs.existsSync(src.target)) {
      throw new ServiceError(`'${src.rel}' does not exist.`);
    }
    if (fs.existsSync(dst.target) && src.target !== dst.target) {
      throw new ServiceError(`'${dst.rel}' already exists.`);
    }
    fs.mkdirSync(path.dirname(dst.target), { recursive: true });
    fs.renameSync(src.target, dst.target);
    this.appendActivity("info", `Renamed ${src.rel} → ${dst.rel}`);
    return { ok: true, oldPath: src.rel, path: dst.rel };
  }

  deleteProjectEntry(relPath: string) {
    const { target, rel } = this.resolveSafeAppPath(relPath);
    if (!fs.existsSync(target)) {
      throw new ServiceError(`'${rel}' was not found.`);
    }
    fs.rmSync(target, { recursive: true, force: true });
    this.appendActivity("info", `Deleted: ${rel}`);
    return { ok: true, path: rel };
  }

  async previewStart(preference: PreviewModePreference = "auto"): Promise<PreviewStatus> {
    const root = this.projectRoot();
    if (preference !== "static") {
      const pkgPath = path.join(root, "package.json");
      const nodeModulesDir = path.join(root, "node_modules");
      if (fs.existsSync(pkgPath) && !fs.existsSync(nodeModulesDir) && whichExecutable("npm")) {
        try {
          const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
          };
          const hasDeps =
            Object.keys(pkg.dependencies ?? {}).length > 0 ||
            Object.keys(pkg.devDependencies ?? {}).length > 0;
          if (hasDeps) {
            await this.installProjectDeps();
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.appendActivity("error", `Auto-install skipped: ${msg}`);
        }
      }
    }
    const status = await this.preview.start(root, preference);
    if (status.state === "running") {
      this.appendActivity("info", `Preview (${status.mode}) running at ${status.url}`);
    } else if (status.error) {
      this.appendActivity("error", `Preview: ${status.error}`);
    }
    return status;
  }

  previewStatus(): PreviewStatus {
    return this.preview.status();
  }

  async previewStop(): Promise<PreviewStatus> {
    const status = await this.preview.stop();
    this.appendActivity("info", "Preview stopped.");
    return status;
  }

  // -- coding runs ----------------------------------------------------------
  async startTask(rawPrompt: string, agentArg?: string | null) {
    const prompt = (rawPrompt || "").trim();
    if (!prompt) throw new ServiceError("Describe what you want the coding agent to do.");
    if (this.running) throw new ServiceError("A task is already running. Stop it before sending another.");

    const settings = this.settingsStore.get();
    const token = this.token;
    const orToken = this.orToken;
    const modelSpec = AppService.modelKey(settings.hf_model);
    const provider = AppService.providerOf(modelSpec);
    const autoMode = provider === "auto";
    let effectiveSpec = modelSpec;

    let useBuiltinFallback = false;
    if (!this.opencodeInfo.found && this.opencodeInfo.path) {
      this.detectOpencode(null, true);
    }
    const opencodeReady = this.opencodeInfo.found;

    let resolvedAutoModel: ModelInfo | null = null;
    if (autoMode) {
      resolvedAutoModel = await this.resolveAutoModel(new Set(), opencodeReady, false);
      if (!resolvedAutoModel) {
        if (!opencodeReady) {
          throw new ServiceError(
            this.orToken
              ? "Auto (FREE) couldn't find an available FREE OpenRouter coding model right now. Refresh the model list or try again shortly."
              : "Right now Hugging Face lists 0 FREE models (all require paid credits), and OpenCode isn't installed here. Add a free OpenRouter key in ⚙ Settings to unlock 14 FREE coding models immediately (no card needed)."
          );
        }
        throw new ServiceError(
          "Auto mode couldn't find any available FREE coding model right now. Check your connection (or add a free OpenRouter key in ⚙ Settings), then try again."
        );
      }
      effectiveSpec = resolvedAutoModel.opencode_spec;
    }

    const effProvider = effectiveSpec ? AppService.providerOf(effectiveSpec) : provider;
    if (effProvider === "huggingface" && !token) {
      throw new ServiceError(
        opencodeReady
          ? "Add your Hugging Face token in ⚙ Settings first (or pick an OpenCode FREE model, which needs no token)."
          : "Add your Hugging Face token in ⚙ Settings first — or add a free OpenRouter key for FREE coding models."
      );
    }
    if (effProvider === "openrouter" && !orToken) {
      throw new ServiceError(
        opencodeReady
          ? "Add your free OpenRouter key in ⚙ Settings first (no card needed), or pick an OpenCode FREE model."
          : "Add your free OpenRouter key in ⚙ Settings first (no card needed) to unlock OpenRouter's FREE coding models."
      );
    }
    const agent = agentArg ?? settings.agent;
    if (agent !== "build" && agent !== "plan") {
      throw new ServiceError("Agent must be 'build' or 'plan'.");
    }
    if (!modelSpec) throw new ServiceError("Choose a model first.");
    if (!settings.project_dir || !fs.existsSync(settings.project_dir)) {
      throw new ServiceError("Create an app first — enter an app name to create its folder automatically.");
    }

    let switchedFromOpencode = false;
    if (!opencodeReady) {
      if (effProvider === "huggingface" || effProvider === "openrouter") {
        useBuiltinFallback = true;
      } else if (this.orToken || this.token) {
        const freeFallback = await this.resolveAutoModel(new Set(), false, false);
        if (freeFallback) {
          effectiveSpec = freeFallback.opencode_spec;
          useBuiltinFallback = true;
          switchedFromOpencode = true;
        } else {
          throw new ServiceError(
            "Right now Hugging Face lists 0 FREE Inference Providers models (all require paid credits), and OpenCode isn't installed here. Add a free OpenRouter key in ⚙ Settings to unlock FREE coding models right away (no card needed)."
          );
        }
      } else {
        this.requireOpenCode();
      }
    }

    if (agent === "build") {
      this.checkpoints.capture(settings.project_dir, prompt);
    }

    const info = opencodeReady ? this.opencodeInfo : null;

    this.runId += 1;
    const runId = this.runId;
    this.running = true;

    this.appendMessage("user", prompt);
    if (switchedFromOpencode) {
      this.appendActivity(
        "info",
        `OpenCode isn't installed here — running with the built-in AI builder using ${effectiveSpec} instead.`
      );
    } else if (autoMode) {
      const note =
        resolvedAutoModel && !resolvedAutoModel.is_free
          ? `Auto mode: using ${effectiveSpec} with your saved Hugging Face token.`
          : `Auto FREE mode: using ${effectiveSpec} for this task — if it is unavailable, the app switches to the next free model.`;
      this.appendActivity("info", note);
    }
    this.appendActivity(
      "info",
      useBuiltinFallback
        ? `Started built-in AI builder (${agent === "build" ? "making changes" : "ask only"}) with ${effectiveSpec}`
        : `Started OpenCode (${agent} agent) with ${effectiveSpec} in ${settings.project_dir}`
    );

    void (async () => {
      if (useBuiltinFallback) {
        const abortCtrl = new AbortController();
        this.builtinAbort = abortCtrl;
        let effSpec = effectiveSpec;
        let attempts = 0;
        const excluded = new Set<string>();
        try {
          while (true) {
            attempts += 1;
            const curProv = AppService.providerOf(effSpec) as "huggingface" | "openrouter";
            const activeTok = curProv === "openrouter" ? orToken! : token!;
            const bareId = effSpec.split("/").slice(1).join("/");
            const mInfo = this.modelInfo(effSpec);
            try {
              const projectEnv = loadProjectEnv(settings.project_dir);
              const reply = await runBuiltinAgent({
                provider: curProv,
                token: activeTok,
                modelId: bareId,
                projectDir: settings.project_dir,
                prompt,
                agent,
                onEvent: (kind, text, tool = "") => this.appendActivity(kind, text, tool),
                signal: abortCtrl.signal,
                envKeys: Object.keys(projectEnv),
                secrets: this.allSecrets(),
                billToOrg: settings.bill_to_org,
                supportsTools: mInfo ? mInfo.supports_tools : true,
              });
              if (autoMode) this.lastAutoSpec = effSpec;
              this.lastRun = { run_id: runId, model: effSpec, attempts, returncode: 0, stopped: false };
              this.appendMessage("assistant", reply);
              this.appendActivity("info", "Done.");
              break;
            } catch (err) {
              if (abortCtrl.signal.aborted) {
                this.appendActivity("info", "Run stopped.");
                this.appendMessage("assistant", "Stopped.", true);
                break;
              }
              const isAuthErr = err instanceof HFError && (err.status === 401 || err.status === 403);
              const isCreditErr = err instanceof HFError && err.status === 402;
              if (isCreditErr && curProv === "huggingface") {
                this.hfOutOfCredit = true;
              }
              if ((autoMode || switchedFromOpencode || isCreditErr) && attempts < 3) {
                excluded.add(effSpec);
                const nxt = await this.resolveAutoModel(excluded, false, false);
                if (nxt && (!(isAuthErr || isCreditErr) || nxt.provider !== curProv)) {
                  this.appendActivity(
                    "error",
                    `${effSpec} isn't available right now — switching to ${nxt.is_free ? "FREE model " : ""}${nxt.opencode_spec} and continuing.`
                  );
                  effSpec = nxt.opencode_spec;
                  continue;
                }
              }
              if (isCreditErr && curProv === "huggingface" && !this.orToken) {
                throw new HFError(
                  "Your Hugging Face Free account has no paid inference credits (402). Open ⚙ Settings and add a free OpenRouter key (no card needed) to run FREE coding models right away.",
                  402
                );
              }
              throw err;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.appendMessage("assistant", `Something went wrong: ${redact(msg, this.allSecrets())}`, true);
          this.appendActivity("error", `Run failed: ${msg}`);
        } finally {
          this.running = false;
          this.builtinAbort = null;
        }
        return;
      }

      let result: Awaited<ReturnType<ReturnType<OpenCodeRunner["start"]>["stream"]>> | null = null;
      let attempts = 0;
      let effSpec = effectiveSpec;
      try {
        const excluded = new Set<string>();
        while (true) {
          attempts += 1;
          const curProvider = AppService.providerOf(effSpec);
          const skey = `${settings.project_dir}::${effSpec}`;
          if (this.sessionKey !== skey) {
            this.sessionKey = skey;
            this.sessionId = "";
          }
          const curSession = this.sessionId;

          if (curProvider === "huggingface" && token) {
            for (const w of this.runner.ensureAuth(info!, token)) {
              this.appendActivity("info", w);
            }
            const bare = effSpec.split("/").slice(1).join("/");
            for (const w of this.runner.ensureModelConfig(info!, bare, settings.bill_to_org)) {
              this.appendActivity("info", w);
            }
          } else if (curProvider === "openrouter" && orToken) {
            for (const w of this.runner.ensureAuth(info!, orToken, "openrouter")) {
              this.appendActivity("info", w);
            }
          }

          const projectEnv = loadProjectEnv(settings.project_dir);
          const extraEnv: Record<string, string> = { ...projectEnv };
          if (curProvider === "openrouter" && orToken) {
            extraEnv.OPENROUTER_API_KEY = orToken;
          }
          const handle = this.runner.start(info!, settings.project_dir, prompt, {
            modelId: effSpec,
            agent,
            sessionId: curSession,
            token: curProvider === "huggingface" ? token || "" : "",
            autoApprove: settings.auto_approve,
            extraEnv,
            extraSecrets: this.allSecrets(),
          });
          this.handle = handle;
          result = await handle.stream((ev) => {
            if (ev.kind !== "text") {
              this.appendActivity(ev.kind, ev.text, ev.tool);
            }
          });
          if (result.session_id) this.sessionId = result.session_id;
          this.lastRun = {
            run_id: runId,
            model: effSpec,
            attempts,
            returncode: result.returncode,
            tool_calls: result.tool_calls,
            stopped: result.stopped,
            session_id: result.session_id,
          };

          const failed = !result.stopped && result.returncode !== 0 && result.returncode !== null;
          if (autoMode && failed && attempts < 3) {
            excluded.add(effSpec);
            const nxt = await this.resolveAutoModel(excluded);
            if (nxt) {
              this.appendActivity(
                "error",
                `${effSpec} isn't available right now — switching to FREE model ${nxt.opencode_spec} and continuing.`
              );
              effSpec = nxt.opencode_spec;
              continue;
            }
          }
          break;
        }

        if (autoMode && result && !result.stopped && (result.returncode === 0 || result.returncode === null)) {
          this.lastAutoSpec = effSpec;
        }
        if (result?.reply) {
          this.appendMessage("assistant", result.reply);
        }
        if (result?.stopped) {
          this.appendActivity("info", "Run stopped.");
          if (!result.reply) this.appendMessage("assistant", "Stopped.", true);
        } else if (result && result.returncode !== 0 && result.returncode !== null) {
          const tail = result.tail.slice(-3).join("\n");
          let msg = `OpenCode ended with exit code ${result.returncode}.`;
          if (autoMode && attempts > 1) {
            msg += ` Auto mode tried ${attempts} free models; all failed — try again shortly.`;
          }
          if (tail) msg += `\n\nLast activity:\n${tail}`;
          if (!result.reply) this.appendMessage("assistant", msg, true);
          else this.appendActivity("error", msg);
        } else {
          this.appendActivity("info", "Done.");
          if (!result?.reply) {
            this.appendMessage(
              "assistant",
              "(OpenCode finished without a text reply — see the Activity panel.)"
            );
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendMessage("assistant", `Something went wrong: ${redact(msg, this.allSecrets())}`, true);
        this.appendActivity("error", `Run failed: ${msg}`);
      } finally {
        this.running = false;
        this.handle = null;
      }
    })();

    return { ok: true, run_id: runId, agent };
  }

  stopTask() {
    if (!this.running) return { ok: true, running: false };
    this.appendActivity("info", "Stop requested…");
    this.handle?.stop();
    this.builtinAbort?.abort();
    return { ok: true, running: true };
  }

  poll(activitySince = 0, msgSince = 0) {
    const projDir = this.settingsStore.get().project_dir || "";
    const latestCp = projDir ? this.checkpoints.latestFor(projDir) : null;
    return {
      activity: this.activity.filter((a) => a.seq > activitySince),
      activity_seq: this.activitySeq,
      messages: this.messages.filter((m) => m.seq > msgSince),
      messages_seq: this.msgSeq,
      running: this.running,
      last_run: this.lastRun,
      opencode_installing: this.installing,
      can_undo: latestCp !== null,
      undo_label: latestCp?.label || "",
      checkpoint_count: projDir ? this.checkpoints.countFor(projDir) : 0,
    };
  }

  // -- direct model tests ---------------------------------------------------
  private modelInfo(modelId: string): ModelInfo | null {
    if (!this.modelCache) return null;
    const spec = AppService.modelKey(modelId);
    return this.modelCache.models.find((m) => m.id === modelId || m.opencode_spec === spec) ?? null;
  }

  async testModel(modelId: string, rawPrompt: string) {
    const provider = AppService.providerOf(modelId);
    const prefix = `${provider}/`;
    const bareId = modelId.startsWith(prefix) ? modelId.slice(prefix.length) : modelId;

    let token: string | null = null;
    let client: HFClient;
    if (provider === "huggingface") {
      token = this.token;
      if (!token) throw new ServiceError("Add your Hugging Face token in Settings first.");
      client = this.hf;
    } else if (provider === "openrouter") {
      token = this.orToken;
      if (!token) throw new ServiceError("Add your free OpenRouter key in Settings first.");
      client = this.or;
    } else {
      throw new ServiceError(
        "OpenCode built-in free models run through OpenCode, not the direct test API — use them from the Chat view instead."
      );
    }

    const prompt = (rawPrompt || "").trim();
    if (!prompt) throw new ServiceError("Type a test prompt first.");
    const messages = [
      { role: "system", content: TEST_SYSTEM_PROMPT },
      { role: "user", content: prompt },
    ];
    const billTo = provider === "huggingface" ? this.settingsStore.get().bill_to_org : "";
    const result = await client.chatCompletion(token, bareId, messages, 800, 0.2, 120, billTo);
    const info = this.modelInfo(modelId);
    return {
      model: modelId,
      ok: true,
      text: redact(result.text, [token]),
      latency_ms: result.latency_ms,
      prompt_tokens: result.prompt_tokens,
      completion_tokens: result.completion_tokens,
      approx_cost_usd: result.approxCostUsd(info),
      is_free: info ? info.is_free : null,
    };
  }

  async compareModels(modelIds: string[], prompt: string) {
    const ids = (modelIds || []).map((m) => m.trim()).filter(Boolean).slice(0, 3);
    if (!ids.length) throw new ServiceError("Pick at least one model to test.");
    this.appendActivity("info", `Testing ${ids.length} model(s) directly (no file access).`);

    const results = await Promise.all(
      ids.map(async (modelId) => {
        try {
          return await this.testModel(modelId, prompt);
        } catch (err) {
          if (err instanceof HFError) {
            return {
              model: modelId,
              ok: false,
              error: err.message,
              status: err.status,
              text: "",
              latency_ms: null,
            };
          }
          return {
            model: modelId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            text: "",
            latency_ms: null,
          };
        }
      })
    );
    return { results };
  }

  // -- OpenCode install -----------------------------------------------------
  installOpencode() {
    const npm = whichExecutable("npm");
    if (!npm) {
      throw new ServiceError(
        "Node.js (npm) wasn't found, which OpenCode needs for this install. Install Node.js LTS from nodejs.org, or download OpenCode from opencode.ai and set its path in Settings."
      );
    }
    if (this.installing) throw new ServiceError("OpenCode installation is already running.");
    this.installing = true;
    this.appendActivity("info", "Installing OpenCode via npm (this can take a minute)…");

    const proc = spawn(npm, ["install", "-g", "opencode-ai"], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    const onChunk = (buf: Buffer) => {
      for (const line of buf.toString("utf-8").split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) this.appendActivity("info", `npm: ${trimmed.slice(0, 200)}`);
      }
    };
    proc.stdout?.on("data", onChunk);
    proc.stderr?.on("data", onChunk);

    proc.on("close", (code) => {
      if (code === 0) {
        this.appendActivity("info", "OpenCode installed.");
      } else {
        this.appendActivity(
          "error",
          `npm install failed (exit ${code ?? -1}). See Settings for manual install steps.`
        );
      }
      this.installing = false;
      this.opencodeExe = findOpencode(this.settingsStore.get().opencode_path) || "";
      this.detectOpencode(null, true);
    });

    proc.on("error", (err) => {
      this.appendActivity("error", `OpenCode install failed: ${err.message}`);
      this.installing = false;
    });

    return { ok: true, installing: true };
  }
}
