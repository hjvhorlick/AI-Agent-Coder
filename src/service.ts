import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import * as fallbackModels from "./fallbackModels.js";
import { HFClient, HFError, ModelInfo } from "./hfClient.js";
import { findOpencode, OpenCodeInfo, OpenCodeRunner, whichExecutable } from "./opencodeRunner.js";
import { OpenRouterClient } from "./openrouterClient.js";
import { PreviewRunner, PreviewStatus } from "./previewRunner.js";
import { redact } from "./redact.js";
import { OPENROUTER_KEY, SecretStore } from "./secretStore.js";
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
  private runner: OpenCodeRunner;
  readonly preview: PreviewRunner;

  private activity: ActivityEntry[] = [];
  private activitySeq = 0;
  private messages: ChatMessage[] = [];
  private msgSeq = 0;
  private running = false;
  private runId = 0;
  private handle: ReturnType<OpenCodeRunner["start"]> | null = null;
  private lastRun: Record<string, unknown> | null = null;
  private sessionId = "";
  private sessionKey: string | null = null;
  private lastAutoSpec: string | null = null;
  private installing = false;

  private modelCache: ModelCache | null = null;
  private token: string | null = null;
  private orToken: string | null = null;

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
      runner?: OpenCodeRunner;
      previewRunner?: PreviewRunner;
    } = {}
  ) {
    this.settingsStore = settingsStore;
    this.secrets = secretStore;
    this.hf = options.hfClient ?? new HFClient();
    this.or = options.openrouterClient ?? new OpenRouterClient();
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
    return [this.token, this.orToken].filter((t): t is string => Boolean(t));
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

  async resolveAutoModel(exclude: Set<string> = new Set()): Promise<ModelInfo | null> {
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
      if (m.provider === "openrouter" && !this.orToken) continue;
      if (m.provider === "huggingface" && !this.token) continue;
      candidates.push(m);
    }
    if (!candidates.length) return null;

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

  private requireOpenCode(): OpenCodeInfo {
    let info = this.opencodeInfo;
    if (!info.found) {
      if (info.path) {
        this.detectOpencode(null, true);
        info = this.opencodeInfo;
      }
      if (!info.found) {
        throw new ServiceError(
          "OpenCode was not found on this server. Open Settings → OpenCode to install it or set its path (note: Test & Compare works directly without OpenCode)."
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
    return {
      has_token: this.token !== null,
      has_openrouter_token: this.orToken !== null,
      token_storage: this.secrets.description,
      settings: settingsDict,
      opencode: { ...this.opencodeInfo.toDict(), pending: !this.opencodeDetected },
      opencode_installing: this.installing,
      running: this.running,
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
    const token = (rawToken || "").trim();
    if (!token) throw new ServiceError("Paste your Hugging Face token first.");
    let verified = false;
    let user: string | null = null;
    let warning: string | null = null;
    try {
      user = (await this.hf.validateToken(token)).name;
      verified = true;
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        throw new ServiceError(err.message);
      }
      const msg = err instanceof Error ? err.message : String(err);
      warning = `Saved, but we couldn't verify it right now (${msg}) You can check it again later in Settings.`;
    }
    this.secrets.set(token);
    this.token = token;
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
      return { ok: true, user: res.name };
    } catch (err) {
      throw new ServiceError(err instanceof Error ? err.message : String(err));
    }
  }

  async saveOpenRouterToken(rawToken: string) {
    const token = (rawToken || "").trim();
    if (!token) throw new ServiceError("Paste your OpenRouter API key first.");
    let verified = false;
    let label: string | null = null;
    let warning: string | null = null;
    try {
      label = (await this.or.validateKey(token)).label;
      verified = true;
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        throw new ServiceError(
          "OpenRouter rejected that key (401). Create a free key at openrouter.ai/settings/keys and copy the full value."
        );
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
      throw new ServiceError(`'${projectPath}' is not an existing folder. Use Browse to pick a project folder.`);
    }
    const resolved = path.resolve(raw);
    let isDir = false;
    try {
      isDir = fs.statSync(resolved).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new ServiceError(`'${projectPath}' is not an existing folder. Use Browse to pick a project folder.`);
    }
    this.settingsStore.update({ project_dir: resolved });
    const key = `${resolved}::${AppService.modelKey(this.settingsStore.get().hf_model)}`;
    if (this.sessionKey !== key) {
      this.sessionKey = key;
      this.sessionId = "";
    }
    this.appendActivity("info", `Project folder: ${resolved}`);
    return { ok: true, project_dir: resolved };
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
  <title>Workspace Preview</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 40px auto; max-width: 640px; padding: 0 20px; color: #17202b; }
    h1 { color: #4f46e5; }
  </style>
</head>
<body>
  <h1>Project Workspace Ready</h1>
  <p>Edit files in <code>workspace/</code> or select any project folder path in the top bar.</p>
</body>
</html>
`,
        "utf-8"
      );
    }
    return this.selectProject(wsDir);
  }

  private projectRoot(): string {
    const raw = (this.settingsStore.get().project_dir || "").trim();
    if (!raw) throw new ServiceError("Choose a project folder first.");
    const resolved = path.resolve(raw);
    try {
      if (!fs.statSync(resolved).isDirectory()) {
        throw new ServiceError("Choose a project folder first.");
      }
    } catch {
      throw new ServiceError("Choose a project folder first.");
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

  async previewStart(): Promise<PreviewStatus> {
    const root = this.projectRoot();
    const status = await this.preview.start(root);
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

    if (autoMode) {
      const resolved = await this.resolveAutoModel();
      if (!resolved) {
        throw new ServiceError(
          "Auto mode couldn't find any available FREE coding model right now. Check your connection (or add the free OpenRouter key in Settings), then try again."
        );
      }
      effectiveSpec = resolved.opencode_spec;
    }

    const effProvider = effectiveSpec ? AppService.providerOf(effectiveSpec) : provider;
    if (effProvider === "huggingface" && !token) {
      throw new ServiceError(
        "Add your Hugging Face token in Settings first (or pick an OpenCode FREE model, which needs no token)."
      );
    }
    if (effProvider === "openrouter" && !orToken) {
      throw new ServiceError(
        "Add your free OpenRouter key in Settings first (free at openrouter.ai/settings/keys, no card needed), or pick an OpenCode FREE model."
      );
    }
    const agent = agentArg ?? settings.agent;
    if (agent !== "build" && agent !== "plan") {
      throw new ServiceError("Agent must be 'build' or 'plan'.");
    }
    if (!modelSpec) throw new ServiceError("Choose a model first.");
    if (!settings.project_dir || !fs.existsSync(settings.project_dir)) {
      throw new ServiceError("Choose a project folder first.");
    }
    const info = this.requireOpenCode();

    this.runId += 1;
    const runId = this.runId;
    this.running = true;

    this.appendMessage("user", prompt);
    if (autoMode) {
      this.appendActivity(
        "info",
        `Auto FREE mode: using ${effectiveSpec} for this task — if it is unavailable, the app switches to the next free model.`
      );
    }
    this.appendActivity(
      "info",
      `Started OpenCode (${agent} agent) with ${effectiveSpec} in ${settings.project_dir}`
    );

    void (async () => {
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
            for (const w of this.runner.ensureAuth(info, token)) {
              this.appendActivity("info", w);
            }
            const bare = effSpec.split("/").slice(1).join("/");
            for (const w of this.runner.ensureModelConfig(info, bare, settings.bill_to_org)) {
              this.appendActivity("info", w);
            }
          } else if (curProvider === "openrouter" && orToken) {
            for (const w of this.runner.ensureAuth(info, orToken, "openrouter")) {
              this.appendActivity("info", w);
            }
          }

          const handle = this.runner.start(info, settings.project_dir, prompt, {
            modelId: effSpec,
            agent,
            sessionId: curSession,
            token: curProvider === "huggingface" ? token || "" : "",
            autoApprove: settings.auto_approve,
            extraEnv: curProvider === "openrouter" && orToken ? { OPENROUTER_API_KEY: orToken } : undefined,
            extraSecrets: curProvider === "openrouter" && orToken ? [orToken] : undefined,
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
    return { ok: true, running: true };
  }

  poll(activitySince = 0, msgSince = 0) {
    return {
      activity: this.activity.filter((a) => a.seq > activitySince),
      activity_seq: this.activitySeq,
      messages: this.messages.filter((m) => m.seq > msgSince),
      messages_seq: this.msgSeq,
      running: this.running,
      last_run: this.lastRun,
      opencode_installing: this.installing,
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
    const result = await client.chatCompletion(token, bareId, messages);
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
