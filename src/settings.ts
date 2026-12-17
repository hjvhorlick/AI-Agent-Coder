import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function appDataDir(): string {
  if (process.env.APP_DATA_DIR) {
    return path.resolve(process.env.APP_DATA_DIR);
  }
  if (process.platform === "win32") {
    const base = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(base, "AICodingAssistant");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "AICodingAssistant");
  }
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "ai-coding-assistant");
}

export interface Settings {
  hf_model: string;
  project_dir: string;
  agent: "build" | "plan";
  bill_to_org: string;
  opencode_path: string;
  auto_approve: boolean;
}

export function defaultSettings(): Settings {
  return {
    hf_model: "auto/free",
    project_dir: "",
    agent: "build",
    bill_to_org: "",
    opencode_path: "",
    auto_approve: true,
  };
}

export class SettingsStore {
  readonly path: string;
  private settings: Settings;

  constructor(filePath?: string, dataDir?: string) {
    this.path = filePath
      ? path.resolve(filePath)
      : path.join(dataDir ? path.resolve(dataDir) : appDataDir(), "settings.json");
    this.settings = this.load();
  }

  private load(): Settings {
    const base = defaultSettings();
    try {
      const raw = fs.readFileSync(this.path, "utf-8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.hf_model === "string") base.hf_model = parsed.hf_model;
        if (typeof parsed.project_dir === "string") base.project_dir = parsed.project_dir;
        if (parsed.agent === "build" || parsed.agent === "plan") base.agent = parsed.agent;
        if (typeof parsed.bill_to_org === "string") base.bill_to_org = parsed.bill_to_org;
        if (typeof parsed.opencode_path === "string") base.opencode_path = parsed.opencode_path;
        if (typeof parsed.auto_approve === "boolean") base.auto_approve = parsed.auto_approve;
      }
    } catch {
      // Fresh store or unreadable file -> defaults
    }
    if (!base.hf_model) {
      base.hf_model = "auto/free";
    }
    return base;
  }

  get(): Settings {
    return { ...this.settings };
  }

  update(changes: Partial<Settings>): Settings {
    if (changes.hf_model !== undefined) this.settings.hf_model = changes.hf_model;
    if (changes.project_dir !== undefined) this.settings.project_dir = changes.project_dir;
    if (changes.agent === "build" || changes.agent === "plan") this.settings.agent = changes.agent;
    if (changes.bill_to_org !== undefined) this.settings.bill_to_org = changes.bill_to_org;
    if (changes.opencode_path !== undefined) this.settings.opencode_path = changes.opencode_path;
    if (changes.auto_approve !== undefined) this.settings.auto_approve = Boolean(changes.auto_approve);
    this.save();
    return this.get();
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), "utf-8");
    fs.renameSync(tmp, this.path);
  }
}
