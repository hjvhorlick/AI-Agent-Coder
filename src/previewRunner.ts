import { ChildProcess, spawn, spawnSync } from "node:child_process";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import readline from "node:readline";
import { whichExecutable } from "./opencodeRunner.js";
import { loadProjectEnv } from "./projectEnv.js";

const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?[^\s"'<>]*/;
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const START_TIMEOUT_MS = 60_000;
const MAX_LOGS = 100;

export type PreviewModePreference = "auto" | "dev" | "static";

export interface PreviewStatus {
  state: "idle" | "starting" | "running" | "error" | "stopped";
  mode: string;
  url: string;
  error: string;
  project: string;
  logs: string[];
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function killProcessTree(proc: ChildProcess, immediate = false): void {
  const pid = proc.pid;
  if (typeof pid === "number" && pid > 0) {
    if (process.platform === "win32") {
      try {
        spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore" });
        return;
      } catch {
        // fall through to proc.kill
      }
    } else {
      try {
        process.kill(-pid, immediate ? "SIGKILL" : "SIGTERM");
      } catch {
        try {
          proc.kill(immediate ? "SIGKILL" : "SIGTERM");
        } catch {
          // ignore
        }
      }
      if (!immediate) {
        const killTimer = setTimeout(() => {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              proc.kill("SIGKILL");
            } catch {
              // already exited
            }
          }
        }, 250);
        killTimer.unref?.();
      }
      return;
    }
  }
  try {
    proc.kill(immediate ? "SIGKILL" : "SIGTERM");
  } catch {
    // ignore
  }
}

export class PreviewRunner {
  private state: PreviewStatus["state"] = "idle";
  private mode = "";
  private targetUrl = "";
  private publicUrl = "";
  private error = "";
  private project = "";
  private logs: string[] = [];
  private proc: ChildProcess | null = null;
  private server: http.Server | null = null;
  private startedAt = 0;
  private workspacePort = String(process.env.PORT || "3000");
  private readonly spawnFn: typeof spawn;

  constructor(spawnFn: typeof spawn = spawn) {
    this.spawnFn = spawnFn;
  }

  setWorkspacePort(port: number | string): void {
    const p = String(port || "").trim();
    if (p && p !== "0") this.workspacePort = p;
  }

  private appendLog(line: string): void {
    this.logs.push(line);
    if (this.logs.length > MAX_LOGS) {
      this.logs = this.logs.slice(-MAX_LOGS);
    }
  }

  getTargetUrl(): string {
    return this.targetUrl;
  }

  async start(projectDir: string, preference: PreviewModePreference = "auto"): Promise<PreviewStatus> {
    await this.stop();
    const project = path.resolve(projectDir);
    this.project = project;
    this.logs = [];
    this.targetUrl = "";
    this.publicUrl = "";
    this.error = "";
    this.startedAt = Date.now();

    const staticRoot = PreviewRunner.findStaticRoot(project);
    const script = PreviewRunner.npmScript(project);

    if (preference === "static") {
      if (staticRoot) return await this.startStatic(staticRoot);
    } else if (preference === "dev") {
      if (script) return await this.startNpm(project, script);
    } else {
      // Auto mode: prefer an npm dev/start script (Vite/React/Next/Express)
      // even when a root index.html exists, otherwise fall back to static HTML.
      if (script && (script === "dev" || script === "start" || !staticRoot)) {
        return await this.startNpm(project, script);
      }
      if (staticRoot) {
        return await this.startStatic(staticRoot);
      }
      if (script) {
        return await this.startNpm(project, script);
      }
    }

    this.state = "error";
    this.error =
      'No preview found in this project. Add an index.html, or a package.json with a "dev"/"start" script, then try again.';
    return this.status();
  }

  async stop(): Promise<PreviewStatus> {
    const proc = this.proc;
    const server = this.server;
    this.proc = null;
    this.server = null;
    this.targetUrl = "";
    this.publicUrl = "";
    if (this.state === "starting" || this.state === "running") {
      this.state = "stopped";
    }
    if (proc) {
      killProcessTree(proc);
    }
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    return this.status();
  }

  killSync(): void {
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      killProcessTree(proc, true);
    }
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // ignore
      }
      this.server = null;
    }
  }

  status(): PreviewStatus {
    if (this.state === "starting" && Date.now() - this.startedAt > START_TIMEOUT_MS) {
      this.state = "error";
      this.error = "Preview didn't start within 60 seconds — see the log below for details.";
    }
    return {
      state: this.state,
      mode: this.mode,
      url: this.publicUrl,
      error: this.error,
      project: this.project,
      logs: [...this.logs],
    };
  }

  private static findStaticRoot(project: string): string | null {
    for (const cand of [
      project,
      path.join(project, "public"),
      path.join(project, "dist"),
      path.join(project, "build"),
      path.join(project, "out"),
    ]) {
      if (fs.existsSync(path.join(cand, "index.html"))) {
        return cand;
      }
    }
    return null;
  }

  private static readScripts(project: string): Record<string, string> {
    const pkgPath = path.join(project, "package.json");
    if (!fs.existsSync(pkgPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
        scripts?: Record<string, string>;
      };
      return parsed?.scripts ?? {};
    } catch {
      return {};
    }
  }

  private static npmScript(project: string): string | null {
    const scripts = PreviewRunner.readScripts(project);
    for (const name of ["dev", "start", "preview", "serve"]) {
      if (name in scripts) return name;
    }
    return null;
  }

  private static scriptHardcodesPort(scriptCmd: string, port: string): boolean {
    if (!scriptCmd || !port) return false;
    const escaped = port.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\bPORT\\s*=\\s*${escaped}\\b`).test(scriptCmd);
  }

  private startStatic(root: string): Promise<PreviewStatus> {
    const app = express();
    app.use((_req, res, next) => {
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      next();
    });
    app.use(express.static(root, { etag: false, lastModified: false }));
    return new Promise((resolve) => {
      const srv = app.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        this.server = srv;
        this.state = "running";
        this.mode = "static";
        this.targetUrl = `http://127.0.0.1:${port}`;
        this.publicUrl = "/preview/";
        this.appendLog(`Serving ${root} at ${this.targetUrl}`);
        resolve(this.status());
      });
    });
  }

  private async startNpm(
    project: string,
    script: string,
    opts: { forceProdEnv?: boolean; retried?: boolean } = {}
  ): Promise<PreviewStatus> {
    const npm = whichExecutable("npm");
    if (!npm) {
      this.state = "error";
      this.error =
        "Found package.json but Node.js/npm is not installed. Install Node.js LTS from nodejs.org, then try again.";
      return this.status();
    }
    let freePort = 4173;
    try {
      freePort = await findFreePort();
    } catch {
      freePort = 4173;
    }

    const scripts = PreviewRunner.readScripts(project);
    const assistantPort = this.workspacePort;

    let proc: ChildProcess;
    try {
      const projectEnv = loadProjectEnv(project);
      const effectivePort =
        projectEnv.PORT && projectEnv.PORT !== "0" && projectEnv.PORT !== assistantPort
          ? projectEnv.PORT
          : String(freePort);

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...projectEnv,
        PORT: effectivePort,
      };
      if (opts.forceProdEnv) {
        childEnv.NODE_ENV = "production";
      }

      proc = this.spawnFn(npm, ["run", script], {
        cwd: project,
        detached: process.platform !== "win32",
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      this.state = "error";
      this.error = `Could not start '${script}': ${err instanceof Error ? err.name : "Error"}`;
      return this.status();
    }

    this.proc = proc;
    this.state = "starting";
    this.mode = `npm:${script}`;
    this.appendLog(`Running: npm run ${script}`);

    const handleLine = (line: string) => {
      if (this.proc !== proc) return;
      const trimmed = line.replace(ANSI_RE, "").trimEnd();
      if (!trimmed) return;
      this.appendLog(trimmed);
      if (!this.targetUrl) {
        const m = URL_RE.exec(trimmed);
        if (m) {
          const candidate = m[0].replace("0.0.0.0", "127.0.0.1").replace(/\/+$/, "");
          let parsedPort = "";
          try {
            const parsed = new URL(candidate);
            parsedPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
            if (parsedPort === "0") return;
          } catch {
            return;
          }

          // Never proxy /preview/ back to AI Coding Assistant itself.
          if (parsedPort === assistantPort) {
            this.proc = null;
            this.targetUrl = "";
            this.publicUrl = "";
            killProcessTree(proc, true);

            const hasSafeStart =
              !opts.retried &&
              "start" in scripts &&
              !PreviewRunner.scriptHardcodesPort(scripts.start || "", assistantPort);

            if (hasSafeStart || (!opts.retried && script === "dev")) {
              const nextScript = hasSafeStart ? "start" : script;
              this.appendLog(
                `Detected port ${assistantPort} conflict (workspace port) — retrying with 'npm run ${nextScript}' on a free preview port…`
              );
              this.startedAt = Date.now();
              this.state = "starting";
              setTimeout(() => {
                void this.startNpm(project, nextScript, { forceProdEnv: true, retried: true });
              }, 150);
              return;
            }

            this.state = "error";
            this.error = `This app tried to use port ${assistantPort}, which this workspace already uses. Ask the AI (or click Fix it for me) to make the server listen on process.env.PORT instead of hardcoded port ${assistantPort}.`;
            return;
          }

          this.targetUrl = candidate;
          this.publicUrl = "/preview/";
          this.state = "running";
        }
      }
    };

    if (proc.stdout) {
      readline.createInterface({ input: proc.stdout }).on("line", handleLine);
    }
    if (proc.stderr) {
      readline.createInterface({ input: proc.stderr }).on("line", handleLine);
    }

    proc.on("error", (err) => {
      if (this.proc === proc) {
        this.proc = null;
        this.targetUrl = "";
        this.publicUrl = "";
        this.state = "error";
        this.error = `Preview failed to start: ${err.message}`;
      }
    });

    proc.on("close", (code) => {
      if (this.proc === proc) {
        const hadUrl = Boolean(this.targetUrl);
        this.proc = null;
        if (this.state === "starting" || this.state === "running") {
          this.targetUrl = "";
          this.publicUrl = "";
          this.state = "error";
          this.error = hadUrl
            ? `Preview stopped unexpectedly (exit ${code ?? -1}). See log.`
            : `Preview process exited (code ${code ?? -1}) before serving a URL. See log.`;
        }
      }
    });

    return this.status();
  }
}
