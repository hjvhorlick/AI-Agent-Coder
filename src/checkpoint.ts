import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SKIP_DIRS = new Set([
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

const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB per file cap for snapshots
const MAX_CHECKPOINTS = 10;

export interface CheckpointEntry {
  id: number;
  label: string;
  createdAt: number;
  projectDir: string;
  snapshotDir: string;
}

function copyTree(srcRoot: string, dstRoot: string): void {
  fs.mkdirSync(dstRoot, { recursive: true });
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(srcRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".env") continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      copyTree(path.join(srcRoot, entry.name), path.join(dstRoot, entry.name));
    } else if (entry.isFile()) {
      const srcFile = path.join(srcRoot, entry.name);
      try {
        const stat = fs.statSync(srcFile);
        if (stat.size <= MAX_FILE_BYTES) {
          fs.copyFileSync(srcFile, path.join(dstRoot, entry.name));
        }
      } catch {
        // skip unreadable files
      }
    }
  }
}

function cleanTargetDir(targetRoot: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === ".env") continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
      fs.rmSync(path.join(targetRoot, entry.name), { recursive: true, force: true });
    } else if (entry.isFile()) {
      try {
        const stat = fs.statSync(path.join(targetRoot, entry.name));
        if (stat.size <= MAX_FILE_BYTES) {
          fs.unlinkSync(path.join(targetRoot, entry.name));
        }
      } catch {
        // ignore
      }
    }
  }
}

export class CheckpointManager {
  private readonly baseTempDir: string;
  private stack: CheckpointEntry[] = [];
  private seq = 0;

  constructor(baseTempDir?: string) {
    this.baseTempDir =
      baseTempDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "aa-checkpoints-"));
  }

  capture(projectDir: string, label: string): CheckpointEntry {
    const resolved = path.resolve(projectDir);
    this.seq += 1;
    const snapDir = path.join(this.baseTempDir, `cp-${this.seq}`);
    copyTree(resolved, snapDir);
    const entry: CheckpointEntry = {
      id: this.seq,
      label: label.slice(0, 80),
      createdAt: Date.now(),
      projectDir: resolved,
      snapshotDir: snapDir,
    };
    this.stack.push(entry);
    while (this.stack.length > MAX_CHECKPOINTS) {
      const removed = this.stack.shift();
      if (removed) {
        try {
          fs.rmSync(removed.snapshotDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
    return entry;
  }

  latestFor(projectDir: string): CheckpointEntry | null {
    const resolved = path.resolve(projectDir);
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      if (this.stack[i].projectDir === resolved) {
        return this.stack[i];
      }
    }
    return null;
  }

  countFor(projectDir: string): number {
    const resolved = path.resolve(projectDir);
    return this.stack.filter((c) => c.projectDir === resolved).length;
  }

  restoreLatest(projectDir: string): CheckpointEntry | null {
    const resolved = path.resolve(projectDir);
    let idx = -1;
    for (let i = this.stack.length - 1; i >= 0; i -= 1) {
      if (this.stack[i].projectDir === resolved) {
        idx = i;
        break;
      }
    }
    if (idx === -1) return null;
    const [entry] = this.stack.splice(idx, 1);
    cleanTargetDir(resolved);
    copyTree(entry.snapshotDir, resolved);
    try {
      fs.rmSync(entry.snapshotDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    return entry;
  }

  dispose(): void {
    this.stack = [];
    try {
      fs.rmSync(this.baseTempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}
