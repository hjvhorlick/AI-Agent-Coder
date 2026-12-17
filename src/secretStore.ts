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

export class FileSecretStore implements SecretStore {
  private basePath: string;
  readonly description = "stored in owner-only server config file";

  constructor(filePath: string) {
    this.basePath = path.resolve(filePath);
  }

  private pathFor(key: string): string {
    if (key === DEFAULT_KEY) return this.basePath;
    const safe = key.replace(/[^a-zA-Z0-9_-]/g, "-");
    return path.join(path.dirname(this.basePath), `${safe}.txt`);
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
    const p = this.pathFor(key);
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

export function defaultSecretStore(dataDir: string): SecretStore {
  return new FileSecretStore(path.join(dataDir, "hf-token.txt"));
}
