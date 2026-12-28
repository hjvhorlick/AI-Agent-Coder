import fs from "node:fs";
import path from "node:path";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface MaskedEnvEntry {
  key: string;
  masked: string;
  is_set: boolean;
}

export function parseEnvContent(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of (raw || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const stripped = line.startsWith("export ") ? line.slice(7).trim() : line;
    const eq = stripped.indexOf("=");
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key)) continue;
    let val = stripped.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadProjectEnv(projectDir: string): Record<string, string> {
  const root = path.resolve(projectDir);
  const merged: Record<string, string> = {};
  for (const filename of [".env", ".env.local"]) {
    const target = path.join(root, filename);
    try {
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        Object.assign(merged, parseEnvContent(fs.readFileSync(target, "utf-8")));
      }
    } catch {
      // ignore unreadable env file
    }
  }
  return merged;
}

export function maskEnvValue(value: string): string {
  if (!value) return "";
  if (value.length <= 6) return "••••";
  return `••••${value.slice(-4)}`;
}

export function getMaskedProjectEnv(projectDir: string): MaskedEnvEntry[] {
  const root = path.resolve(projectDir);
  const envPath = path.join(root, ".env");
  if (!fs.existsSync(envPath)) return [];
  try {
    const parsed = parseEnvContent(fs.readFileSync(envPath, "utf-8"));
    return Object.entries(parsed).map(([key, val]) => ({
      key,
      masked: maskEnvValue(val),
      is_set: val.length > 0,
    }));
  } catch {
    return [];
  }
}

function formatEnvValue(val: string): string {
  if (/[\s"'#$\\]/.test(val)) {
    return JSON.stringify(val);
  }
  return val;
}

function ensureEnvGitignored(projectDir: string): void {
  const gitignorePath = path.join(projectDir, ".gitignore");
  if (!fs.existsSync(path.join(projectDir, ".git")) && !fs.existsSync(gitignorePath)) {
    return;
  }
  let existing = "";
  try {
    if (fs.existsSync(gitignorePath)) {
      existing = fs.readFileSync(gitignorePath, "utf-8");
    }
  } catch {
    return;
  }
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  const additions: string[] = [];
  if (!lines.has(".env")) additions.push(".env");
  if (!lines.has(".env.local")) additions.push(".env.local");
  if (!additions.length) return;
  const suffix = (existing && !existing.endsWith("\n") ? "\n" : "") + additions.join("\n") + "\n";
  fs.writeFileSync(gitignorePath, existing + suffix, "utf-8");
}

export function updateProjectEnv(
  projectDir: string,
  updates: Array<{ key: string; value?: string }> = [],
  removeKeys: string[] = []
): MaskedEnvEntry[] {
  const root = path.resolve(projectDir);
  const envPath = path.join(root, ".env");
  let current: Record<string, string> = {};
  if (fs.existsSync(envPath)) {
    try {
      current = parseEnvContent(fs.readFileSync(envPath, "utf-8"));
    } catch {
      current = {};
    }
  }

  for (const rk of removeKeys) {
    const clean = (rk || "").trim();
    if (clean) delete current[clean];
  }

  for (const entry of updates) {
    const key = (entry?.key || "").trim();
    if (!key) continue;
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(
        `Invalid key name '${key}'. Use letters, numbers, and underscores only (example: OPENAI_API_KEY).`
      );
    }
    if (entry.value !== undefined) {
      const val = String(entry.value).trim();
      if (val) {
        current[key] = val;
      }
    }
  }

  const lines = Object.entries(current).map(([k, v]) => `${k}=${formatEnvValue(v)}`);
  const content = lines.length ? `${lines.join("\n")}\n` : "";
  const tmp = `${envPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // ignore on Windows
  }
  fs.renameSync(tmp, envPath);
  ensureEnvGitignored(root);
  return getMaskedProjectEnv(root);
}
