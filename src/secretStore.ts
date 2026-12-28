import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_KEY = "hf-token";
export const OPENROUTER_KEY = "openrouter";
export const GITHUB_KEY = "github";

export interface SecretStore {
  get(key?: string): string | null;
  set(value: string, key?: string): void;
  delete(key?: string): void;
  has(key?: string): boolean;
  readonly description: string;
}

export class MemorySecretStore implements SecretStore {
  private values = new Map<string, string>();
  readonly description = "kept in memory only (this session)";

  get(key = DEFAULT_KEY): string | null {
    return this.values.get(key) ?? null;
  }

  set(value: string, key = DEFAULT_KEY): void {
    this.values.set(key, value);
  }

  delete(key = DEFAULT_KEY): void {
    this.values.delete(key);
  }

  has(key = DEFAULT_KEY): boolean {
    return this.values.has(key);
  }
}

function safeSlotFilename(key: string): string {
  return key.replace(/[^a-zA-Z0-9_-]/g, "-");
}

function legacyPlainPathFor(basePath: string, key: string): string {
  const dir = path.dirname(basePath);
  if (key === DEFAULT_KEY) return path.join(dir, "hf-token.txt");
  return path.join(dir, `${safeSlotFilename(key)}.txt`);
}

function writeAtomic(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: "utf-8", mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // Ignore chmod failures on filesystems that don't support POSIX modes
  }
  fs.renameSync(tmp, filePath);
}

export type DpapiProtectFn = (plaintext: string) => string;
export type DpapiUnprotectFn = (base64Ciphertext: string) => string;

function powershellDpapiProtect(plaintext: string): string {
  const script =
    "$in = [Console]::In.ReadToEnd();" +
    "Add-Type -AssemblyName System.Security;" +
    "$bytes = [System.Text.Encoding]::UTF8.GetBytes($in);" +
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, 'CurrentUser');" +
    "[Console]::Out.Write([Convert]::ToBase64String($enc))";
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      input: plaintext,
      encoding: "utf-8",
      windowsHide: true,
      timeout: 15_000,
    }
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Windows DPAPI encryption failed: ${(res.stderr || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

function powershellDpapiUnprotect(base64Ciphertext: string): string {
  const script =
    "$b64 = ([Console]::In.ReadToEnd()).Trim();" +
    "Add-Type -AssemblyName System.Security;" +
    "$raw = [Convert]::FromBase64String($b64);" +
    "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($raw, $null, 'CurrentUser');" +
    "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($dec))";
  const res = spawnSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      input: base64Ciphertext,
      encoding: "utf-8",
      windowsHide: true,
      timeout: 15_000,
    }
  );
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(
      `Windows DPAPI decryption failed (token may belong to another Windows user): ${(res.stderr || "").trim()}`
    );
  }
  return res.stdout || "";
}

export class DpapiSecretStore implements SecretStore {
  private readonly basePath: string;
  private readonly protectFn: DpapiProtectFn;
  private readonly unprotectFn: DpapiUnprotectFn;
  readonly description = "encrypted with Windows DPAPI (tied to your Windows login)";

  constructor(
    filePath: string,
    protectFn: DpapiProtectFn = powershellDpapiProtect,
    unprotectFn: DpapiUnprotectFn = powershellDpapiUnprotect
  ) {
    this.basePath = path.resolve(filePath);
    this.protectFn = protectFn;
    this.unprotectFn = unprotectFn;
  }

  private pathFor(key: string): string {
    if (key === DEFAULT_KEY) return this.basePath;
    return path.join(path.dirname(this.basePath), `${safeSlotFilename(key)}.dpapi`);
  }

  private migratePlaintextSlot(key: string): void {
    const dpapiPath = this.pathFor(key);
    const plainPath = legacyPlainPathFor(this.basePath, key);
    if (!fs.existsSync(plainPath)) return;
    try {
      const val = fs.readFileSync(plainPath, "utf-8").trim();
      if (val && !fs.existsSync(dpapiPath)) {
        this.set(val, key);
      }
      fs.unlinkSync(plainPath);
    } catch {
      // Leave legacy file untouched if migration fails; next call can retry
    }
  }

  get(key = DEFAULT_KEY): string | null {
    this.migratePlaintextSlot(key);
    const p = this.pathFor(key);
    if (!fs.existsSync(p)) return null;
    const b64 = fs.readFileSync(p, "utf-8").trim();
    if (!b64) return null;
    const plain = this.unprotectFn(b64).trim();
    return plain || null;
  }

  set(value: string, key = DEFAULT_KEY): void {
    const p = this.pathFor(key);
    const b64 = this.protectFn(value);
    writeAtomic(p, b64, 0o600);
    const plainPath = legacyPlainPathFor(this.basePath, key);
    if (fs.existsSync(plainPath)) {
      try {
        fs.unlinkSync(plainPath);
      } catch {
        // ignore
      }
    }
  }

  delete(key = DEFAULT_KEY): void {
    for (const p of [this.pathFor(key), legacyPlainPathFor(this.basePath, key)]) {
      try {
        fs.unlinkSync(p);
      } catch {
        // Ignore missing file
      }
    }
  }

  has(key = DEFAULT_KEY): boolean {
    this.migratePlaintextSlot(key);
    return fs.existsSync(this.pathFor(key));
  }
}

export class PlainFileSecretStore implements SecretStore {
  private readonly basePath: string;
  readonly description = "owner-only file (0600, NOT encrypted on this OS — use Windows DPAPI on Windows)";

  constructor(filePath: string) {
    this.basePath = path.resolve(filePath);
  }

  private pathFor(key: string): string {
    if (key === DEFAULT_KEY) return this.basePath;
    return path.join(path.dirname(this.basePath), `${safeSlotFilename(key)}.txt`);
  }

  get(key = DEFAULT_KEY): string | null {
    const p = this.pathFor(key);
    try {
      const val = fs.readFileSync(p, "utf-8").trim();
      return val || null;
    } catch {
      return null;
    }
  }

  set(value: string, key = DEFAULT_KEY): void {
    writeAtomic(this.pathFor(key), value, 0o600);
  }

  delete(key = DEFAULT_KEY): void {
    try {
      fs.unlinkSync(this.pathFor(key));
    } catch {
      // Ignore missing file
    }
  }

  has(key = DEFAULT_KEY): boolean {
    return fs.existsSync(this.pathFor(key));
  }
}

export const FileSecretStore = PlainFileSecretStore;

export function defaultSecretStore(
  dataDir: string,
  platform: NodeJS.Platform = process.platform
): SecretStore {
  if (platform === "win32") {
    return new DpapiSecretStore(path.join(dataDir, "hf-token.dpapi"));
  }
  return new PlainFileSecretStore(path.join(dataDir, "hf-token.txt"));
}
