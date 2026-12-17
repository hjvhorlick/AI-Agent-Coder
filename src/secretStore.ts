import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_KEY = "hf-token";
export const OPENROUTER_KEY = "openrouter";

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

function slotPath(basePath: string, key: string): string {
  if (key === DEFAULT_KEY) return basePath;
  const safe = key.replace(/[^a-zA-Z0-9_-]/g, "-");
  return path.join(path.dirname(basePath), `${safe}.txt`);
}

function readRawFile(p: string): string | null {
  try {
    const val = fs.readFileSync(p, "utf-8").trim();
    return val || null;
  } catch {
    return null;
  }
}

function writeRawFile(p: string, value: string): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, value, { encoding: "utf-8", mode: 0o600 });
  try {
    fs.chmodSync(tmp, 0o600);
  } catch {
    // Ignore chmod failures on restricted filesystems
  }
  fs.renameSync(tmp, p);
}

/**
 * Plain file store. Used on non-Windows platforms and as the fallback when
 * Windows DPAPI is unavailable. Owner-only permissions where supported.
 */
export class FileSecretStore implements SecretStore {
  private basePath: string;
  readonly description = "stored in a private file on this computer";

  constructor(filePath: string) {
    this.basePath = path.resolve(filePath);
  }

  get(key = DEFAULT_KEY): string | null {
    return readRawFile(slotPath(this.basePath, key));
  }

  set(value: string, key = DEFAULT_KEY): void {
    writeRawFile(slotPath(this.basePath, key), value);
  }

  delete(key = DEFAULT_KEY): void {
    try {
      fs.unlinkSync(slotPath(this.basePath, key));
    } catch {
      // Ignore missing file
    }
  }

  has(key = DEFAULT_KEY): boolean {
    return fs.existsSync(slotPath(this.basePath, key));
  }
}

// -- Windows DPAPI (encryption bound to the current Windows user) ----------

export type DpapiMode = "protect" | "unprotect";
export type DpapiRunner = (mode: DpapiMode, text: string) => string | null;

export function dpapiScript(mode: DpapiMode): string {
  const header = "Add-Type -AssemblyName System.Security";
  if (mode === "protect") {
    return [
      header,
      "$plain = [Console]::In.ReadToEnd()",
      "$bytes = [Text.Encoding]::UTF8.GetBytes($plain)",
      "$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
      "[Console]::Out.Write([Convert]::ToBase64String($enc))",
    ].join("\n");
  }
  return [
    header,
    "$b64 = [Console]::In.ReadToEnd().Trim()",
    "$enc = [Convert]::FromBase64String($b64)",
    "$bytes = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($bytes))",
  ].join("\n");
}

/** Default runner: DPAPI via PowerShell. Returns null when unavailable/fails. */
export function defaultDpapiRunner(mode: DpapiMode, text: string): string | null {
  try {
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", dpapiScript(mode)],
      { encoding: "utf-8", input: text }
    );
    if (res.error || res.status !== 0) return null;
    const out = (res.stdout ?? "").trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * DPAPI-backed store for Windows: tokens are encrypted so only the same
 * Windows user account can decrypt them. Falls back to the plain file store
 * (and says so via `description`) if PowerShell/DPAPI is unavailable.
 * Legacy plaintext files are transparently re-encrypted on first read.
 */
export class DpapiSecretStore implements SecretStore {
  private basePath: string;
  private runner: DpapiRunner;
  private dpapiOk = true;

  constructor(filePath: string, runner: DpapiRunner = defaultDpapiRunner) {
    this.basePath = path.resolve(filePath);
    this.runner = runner;
  }

  get description(): string {
    return this.dpapiOk
      ? "encrypted with Windows DPAPI — only your Windows account can unlock it"
      : "stored in a private file on this computer (Windows encryption unavailable here)";
  }

  get(key = DEFAULT_KEY): string | null {
    const p = slotPath(this.basePath, key);
    const raw = readRawFile(p);
    if (raw === null) return null;
    if (!this.dpapiOk) return raw;
    const decrypted = this.runner("unprotect", raw);
    if (decrypted !== null) return decrypted;
    // Not decryptable -> legacy plaintext value. Return it and best-effort
    // re-encrypt in place so the plaintext copy disappears.
    try {
      const enc = this.runner("protect", raw);
      if (enc !== null) writeRawFile(p, enc);
    } catch {
      // best effort only
    }
    return raw;
  }

  set(value: string, key = DEFAULT_KEY): void {
    const p = slotPath(this.basePath, key);
    if (this.dpapiOk) {
      const enc = this.runner("protect", value);
      if (enc !== null) {
        writeRawFile(p, enc);
        return;
      }
      this.dpapiOk = false;
    }
    writeRawFile(p, value);
  }

  delete(key = DEFAULT_KEY): void {
    try {
      fs.unlinkSync(slotPath(this.basePath, key));
    } catch {
      // Ignore missing file
    }
  }

  has(key = DEFAULT_KEY): boolean {
    return fs.existsSync(slotPath(this.basePath, key));
  }
}

export function defaultSecretStore(dataDir: string): SecretStore {
  const filePath = path.join(dataDir, "hf-token.txt");
  if (process.platform === "win32") {
    return new DpapiSecretStore(filePath);
  }
  return new FileSecretStore(filePath);
}
