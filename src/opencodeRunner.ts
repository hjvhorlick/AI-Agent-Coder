import { ChildProcess, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { redact } from "./redact.js";

export const HF_PROVIDER_ID = "huggingface";

export interface OpenCodeInfoData {
  found: boolean;
  path: string;
  version: string;
  major: number;
  data_dir: string;
  config_dir: string;
  error: string;
}

export class OpenCodeInfo {
  found: boolean;
  path: string;
  version: string;
  major: number;
  flags: Set<string>;
  data_dir: string;
  config_dir: string;
  error: string;

  constructor(init: {
    found: boolean;
    path?: string;
    version?: string;
    major?: number;
    flags?: Set<string>;
    data_dir?: string;
    config_dir?: string;
    error?: string;
  }) {
    this.found = init.found;
    this.path = init.path ?? "";
    this.version = init.version ?? "";
    this.major = init.major ?? 0;
    this.flags = init.flags ?? new Set<string>();
    this.data_dir = init.data_dir ?? "";
    this.config_dir = init.config_dir ?? "";
    this.error = init.error ?? "";
  }

  supports(flag: string): boolean {
    return this.flags.has(flag);
  }

  toDict(): OpenCodeInfoData {
    return {
      found: this.found,
      path: this.path,
      version: this.version,
      major: this.major,
      data_dir: this.data_dir,
      config_dir: this.config_dir,
      error: this.error,
    };
  }
}

export function defaultDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) return path.join(xdg, "opencode");
  return path.join(os.homedir(), ".local", "share", "opencode");
}

export function defaultConfigDir(): string {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return path.join(xdg, "opencode");
  return path.join(os.homedir(), ".config", "opencode");
}

export function whichExecutable(name: string): string | null {
  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function candidatePaths(override = ""): string[] {
  const out: string[] = [];
  if (override) out.push(override);
  const home = os.homedir();
  const found = whichExecutable("opencode");
  if (found) out.push(found);
  if (process.platform === "win32") {
    out.push(path.join(home, ".opencode", "bin", "opencode.exe"));
    if (process.env.APPDATA) {
      out.push(path.join(process.env.APPDATA, "npm", "opencode.cmd"));
    }
  } else {
    out.push(path.join(home, ".opencode", "bin", "opencode"));
    out.push(path.join(home, ".local", "bin", "opencode"));
    out.push(path.join(process.cwd(), "node_modules", ".bin", "opencode"));
  }
  return [...new Set(out.filter(Boolean))];
}

export function findOpencode(override = ""): string | null {
  for (const cand of candidatePaths(override)) {
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {
      // ignore
    }
  }
  return override || null;
}

const VERSION_RE = /\b(\d+)\.(\d+)\.(\d+)\b/;
const KNOWN_FLAGS = [
  "--auto",
  "--standalone",
  "--format",
  "--session",
  "--agent",
  "--model",
  "--dir",
  "--continue",
];

export interface RunEvent {
  kind: "text" | "tool" | "step" | "error" | "info";
  text: string;
  tool: string;
  session_id: string;
  call_id: string;
}

export interface RunResult {
  reply: string;
  session_id: string;
  returncode: number | null;
  tool_calls: number;
  stopped: boolean;
  tail: string[];
}

function digSession(obj: Record<string, unknown>, part: Record<string, unknown>): string {
  for (const src of [obj, part]) {
    for (const key of ["sessionID", "sessionId", "session_id"]) {
      if (src[key]) return String(src[key]);
    }
  }
  return "";
}

function summarizeTool(tool: string, rawInp: unknown): string {
  const inp = rawInp && typeof rawInp === "object" ? (rawInp as Record<string, unknown>) : {};
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      if (inp[k]) return String(inp[k]);
    }
    return "";
  };
  if (tool === "read") {
    let extra = "";
    if (inp.offset) extra += ` from line ${inp.offset}`;
    if (inp.limit) extra += ` (${inp.limit} lines)`;
    return `Read ${pick("filePath", "path", "file")}${extra}`.trim();
  }
  if (tool === "edit" || tool === "write" || tool === "patch") {
    const verb = tool === "write" ? "Wrote" : "Edited";
    return `${verb} ${pick("filePath", "path", "file")}`.trim();
  }
  if (tool === "bash") {
    const cmd = pick("command").replace(/\n/g, " ");
    return `Ran: ${cmd.slice(0, 140)}${cmd.length > 140 ? "…" : ""}`;
  }
  if (tool === "grep") {
    const p = pick("path");
    return `Searched for '${pick("pattern")}'${p ? ` in ${p}` : ""}`;
  }
  if (tool === "glob") {
    return `Found files matching '${pick("pattern")}'`;
  }
  if (tool === "list" || tool === "ls") {
    return `Listed ${pick("path") || "."}`;
  }
  if (tool === "task") {
    return `Sub-agent: ${pick("description", "prompt").slice(0, 100)}`.trim();
  }
  if (tool === "webfetch") {
    return `Fetched ${pick("url").slice(0, 120)}`;
  }
  const bits = Object.values(inp)
    .filter((v) => (typeof v === "string" || typeof v === "number") && String(v).trim())
    .map((v) => String(v).replace(/\n/g, " ").slice(0, 60));
  return `${tool}${bits.length ? ` ${bits.slice(0, 2).join(", ")}` : ""}`;
}

export function parseEventLine(rawLine: string): RunEvent | null {
  const line = (rawLine || "").trim();
  if (!line) return null;
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    const low = line.toLowerCase();
    const kind = low.includes("error") || low.includes("failed") ? "error" : "info";
    return { kind, text: line.slice(0, 300), tool: "", session_id: "", call_id: "" };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { kind: "info", text: String(obj).slice(0, 300), tool: "", session_id: "", call_id: "" };
  }
  const rec = obj as Record<string, unknown>;
  const part =
    rec.part && typeof rec.part === "object" && !Array.isArray(rec.part)
      ? (rec.part as Record<string, unknown>)
      : {};
  const etype = String(rec.type ?? part.type ?? "");
  const ptype = String(part.type ?? "");
  const sessionId = digSession(rec, part);

  if (ptype === "text" && part.text) {
    return { kind: "text", text: String(part.text), tool: "", session_id: sessionId, call_id: "" };
  }
  if (ptype === "tool" || etype === "tool_use") {
    const tool = String(part.tool ?? rec.tool ?? "tool");
    const state =
      part.state && typeof part.state === "object" ? (part.state as Record<string, unknown>) : {};
    const status = String(state.status ?? "");
    let text = summarizeTool(tool, state.input);
    if (status === "error") text += " — failed";
    return {
      kind: "tool",
      text,
      tool,
      session_id: sessionId,
      call_id: String(part.callID ?? state.callID ?? `${tool}:${status}`),
    };
  }
  if (etype.startsWith("step") || ptype.startsWith("step")) {
    const step = part.step ?? rec.step ?? "";
    return {
      kind: "step",
      text: step ? `Step ${step}…` : "Working…",
      tool: "",
      session_id: sessionId,
      call_id: "",
    };
  }
  if (etype === "error" || ptype === "error") {
    const err = rec.error ?? part.error ?? {};
    let msg = "";
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      const data = e.data && typeof e.data === "object" ? (e.data as Record<string, unknown>) : {};
      msg = String(data.message ?? e.message ?? e.name ?? "");
    }
    return {
      kind: "error",
      text: msg || "OpenCode reported an error.",
      tool: "",
      session_id: sessionId,
      call_id: "",
    };
  }
  if (etype) {
    return {
      kind: "info",
      text: etype.replace(/_/g, " "),
      tool: "",
      session_id: sessionId,
      call_id: "",
    };
  }
  return null;
}

export class RunHandle {
  private proc: ChildProcess;
  private secrets: string[];
  private stopped = false;

  constructor(proc: ChildProcess, secrets: string[] = []) {
    this.proc = proc;
    this.secrets = secrets;
  }

  stop(): void {
    this.stopped = true;
    try {
      this.proc.kill("SIGTERM");
    } catch {
      // ignore
    }
  }

  stream(onEvent: (ev: RunEvent) => void): Promise<RunResult> {
    return new Promise((resolve) => {
      const result: RunResult = {
        reply: "",
        session_id: "",
        returncode: null,
        tool_calls: 0,
        stopped: false,
        tail: [],
      };
      const texts: string[] = [];
      const seenTools = new Set<string>();

      if (this.proc.stdout) {
        const rl = readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
        rl.on("line", (raw) => {
          const ev = parseEventLine(raw);
          if (!ev) return;
          ev.text = redact(ev.text, this.secrets);
          if (ev.session_id) result.session_id = ev.session_id;
          if (ev.kind === "text") {
            texts.push(ev.text);
          } else if (ev.kind === "tool") {
            const key = ev.call_id || ev.text;
            if (seenTools.has(key)) return;
            seenTools.add(key);
            result.tool_calls += 1;
          }
          result.tail.push(ev.text);
          if (result.tail.length > 20) result.tail = result.tail.slice(-20);
          try {
            onEvent(ev);
          } catch {
            // broken UI callback must never kill a coding run
          }
        });
      }

      this.proc.on("close", (code, signal) => {
        result.returncode = code;
        result.stopped = this.stopped || signal === "SIGTERM" || code === 143;
        result.reply = texts.join("").trim();
        resolve(result);
      });

      this.proc.on("error", (err) => {
        result.returncode = -1;
        result.tail.push(redact(err.message, this.secrets));
        resolve(result);
      });
    });
  }
}

export type SpawnFn = typeof spawn;
export type SpawnSyncFn = typeof spawnSync;

export class OpenCodeRunner {
  private detectCache = new Map<string, OpenCodeInfo>();
  private readonly spawnFn: SpawnFn;
  private readonly spawnSyncFn: SpawnSyncFn;

  constructor(opts: { spawnFn?: SpawnFn; spawnSyncFn?: SpawnSyncFn } = {}) {
    this.spawnFn = opts.spawnFn ?? spawn;
    this.spawnSyncFn = opts.spawnSyncFn ?? spawnSync;
  }

  private runCapture(exe: string, args: string[], timeoutMs = 20_000): { rc: number; out: string } {
    const res = this.spawnSyncFn(exe, args, {
      encoding: "utf-8",
      timeout: timeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
    if (res.error) throw res.error;
    return { rc: res.status ?? 0, out };
  }

  detect(exe: string, refresh = false): OpenCodeInfo {
    if (!refresh && this.detectCache.has(exe)) {
      return this.detectCache.get(exe)!;
    }
    const info = new OpenCodeInfo({
      found: false,
      path: exe,
      data_dir: defaultDataDir(),
      config_dir: defaultConfigDir(),
    });
    if (!exe || !fs.existsSync(exe)) {
      info.error = "OpenCode executable not found.";
      this.detectCache.set(exe, info);
      return info;
    }
    try {
      const { rc, out } = this.runCapture(exe, ["--version"]);
      const m = VERSION_RE.exec(out || "");
      if (m) {
        info.version = m[0];
        info.major = Number(m[1]);
      }
      info.found = rc === 0 && Boolean(m);
      if (!info.found) {
        info.error = "OpenCode did not respond to --version.";
      }
    } catch (err) {
      info.error = `Could not run OpenCode (${err instanceof Error ? err.name : "Error"}).`;
      this.detectCache.set(exe, info);
      return info;
    }

    try {
      const { out } = this.runCapture(exe, ["run", "--help"]);
      for (const flag of KNOWN_FLAGS) {
        if (out.includes(flag)) info.flags.add(flag);
      }
    } catch {
      // ignore
    }
    info.flags.add("--model");
    info.flags.add("--format");

    for (const [sub, attr] of [
      ["data", "data_dir"],
      ["config", "config_dir"],
    ] as const) {
      try {
        const { rc, out } = this.runCapture(exe, ["debug", "paths", sub], 10_000);
        const lines = (out || "").trim().split(/\r?\n/);
        const last = lines[lines.length - 1]?.trim();
        if (rc === 0 && last && path.isAbsolute(last)) {
          info[attr] = last;
        }
      } catch {
        // ignore
      }
    }

    this.detectCache.set(exe, info);
    return info;
  }

  private static loadJson(filePath: string): Record<string, unknown> | null {
    try {
      const data = JSON.parse(fs.readFileSync(filePath, "utf-8"));
      return data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return {};
      return null;
    }
  }

  private static saveJson(filePath: string, data: Record<string, unknown>): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      // ignore
    }
    fs.renameSync(tmp, filePath);
  }

  ensureAuth(info: OpenCodeInfo, token: string, provider = HF_PROVIDER_ID): string[] {
    if (!token) return [];
    const authPath = path.join(info.data_dir, "auth.json");
    const data = OpenCodeRunner.loadJson(authPath);
    if (data === null) {
      return [
        `OpenCode's ${path.basename(authPath)} uses a format we can't safely edit; the token is still passed to OpenCode via its environment.`,
      ];
    }
    data[provider] = { type: "api", key: token };
    OpenCodeRunner.saveJson(authPath, data);
    return [];
  }

  removeAuth(info: OpenCodeInfo, provider = HF_PROVIDER_ID): void {
    const authPath = path.join(info.data_dir, "auth.json");
    const data = OpenCodeRunner.loadJson(authPath);
    if (!data || !(provider in data)) return;
    delete data[provider];
    if (Object.keys(data).length > 0) {
      OpenCodeRunner.saveJson(authPath, data);
    } else {
      try {
        fs.unlinkSync(authPath);
      } catch {
        // ignore
      }
    }
  }

  ensureModelConfig(info: OpenCodeInfo, modelId: string, billToOrg = ""): string[] {
    if (!modelId) return [];
    const cfgPath = path.join(info.config_dir, "opencode.json");
    const data = OpenCodeRunner.loadJson(cfgPath);
    if (data === null) {
      return [
        `OpenCode's ${path.basename(cfgPath)} uses a format we can't safely edit; the selected model is passed on the command line instead.`,
      ];
    }
    const key = info.major >= 2 ? "providers" : "provider";
    const before = JSON.stringify(data);
    if (!data[key] || typeof data[key] !== "object") data[key] = {};
    const providersObj = data[key] as Record<string, unknown>;
    if (!providersObj[HF_PROVIDER_ID] || typeof providersObj[HF_PROVIDER_ID] !== "object") {
      providersObj[HF_PROVIDER_ID] = {};
    }
    const providerCfg = providersObj[HF_PROVIDER_ID] as Record<string, unknown>;
    if (!providerCfg.models || typeof providerCfg.models !== "object") {
      providerCfg.models = {};
    }
    const models = providerCfg.models as Record<string, unknown>;
    if (!(modelId in models)) {
      models[modelId] = { name: modelId.split("/").pop() || modelId };
    }
    if (billToOrg) {
      if (info.major >= 2) {
        if (!providerCfg.headers || typeof providerCfg.headers !== "object") providerCfg.headers = {};
        (providerCfg.headers as Record<string, string>)["X-HF-Bill-To"] = billToOrg;
      } else {
        if (!providerCfg.options || typeof providerCfg.options !== "object") providerCfg.options = {};
        const opts = providerCfg.options as Record<string, unknown>;
        if (!opts.headers || typeof opts.headers !== "object") opts.headers = {};
        (opts.headers as Record<string, string>)["X-HF-Bill-To"] = billToOrg;
      }
    }
    if (JSON.stringify(data) !== before) {
      OpenCodeRunner.saveJson(cfgPath, data);
    }
    return [];
  }

  buildCommand(
    info: OpenCodeInfo,
    prompt: string,
    modelId = "",
    agent = "build",
    sessionId = "",
    autoApprove = true
  ): string[] {
    const args: string[] = ["run"];
    if (info.supports("--standalone")) args.push("--standalone");
    if (modelId && info.supports("--model")) {
      const known = [`${HF_PROVIDER_ID}/`, "opencode/", "openrouter/"];
      const spec = known.some((p) => modelId.startsWith(p))
        ? modelId
        : `${HF_PROVIDER_ID}/${modelId}`;
      args.push("--model", spec);
    }
    if (agent && info.supports("--agent")) args.push("--agent", agent);
    if (info.supports("--format")) args.push("--format", "json");
    if (sessionId && info.supports("--session")) args.push("--session", sessionId);
    if (autoApprove && agent === "build" && info.supports("--auto")) args.push("--auto");
    args.push(prompt);
    return args;
  }

  start(
    info: OpenCodeInfo,
    projectDir: string,
    prompt: string,
    opts: {
      modelId?: string;
      agent?: string;
      sessionId?: string;
      token?: string;
      autoApprove?: boolean;
      extraEnv?: Record<string, string>;
      extraSecrets?: string[];
    } = {}
  ): RunHandle {
    const args = this.buildCommand(
      info,
      prompt,
      opts.modelId ?? "",
      opts.agent ?? "build",
      opts.sessionId ?? "",
      opts.autoApprove ?? true
    );
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (opts.token) {
      env.HF_TOKEN = opts.token;
      env.HUGGING_FACE_HUB_TOKEN = opts.token;
    }
    if (opts.extraEnv) {
      Object.assign(env, opts.extraEnv);
    }
    const proc = this.spawnFn(info.path, args, {
      cwd: projectDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Merge stderr into stdout stream handling by attaching a listener if needed
    const secrets = [...(opts.token ? [opts.token] : []), ...(opts.extraSecrets ?? [])];
    return new RunHandle(proc, secrets);
  }
}
