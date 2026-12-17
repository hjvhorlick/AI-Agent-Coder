import { ChildProcess, spawn } from "node:child_process";
import express from "express";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import readline from "node:readline";
import { whichExecutable } from "./opencodeRunner.js";

const URL_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?[^\s"'<>]*/;
const START_TIMEOUT_MS = 60_000;
const MAX_LOGS = 100;

export interface PreviewStatus {
  state: "idle" | "starting" | "running" | "error" | "stopped";
  mode: string;
  url: string;
  error: string;
  project: string;
  logs: string[];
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

  private appendLog(line: string): void {
    this.logs.push(line);
    if (this.logs.length > MAX_LOGS) {
      this.logs = this.logs.slice(-MAX_LOGS);
    }
  }

  getTargetUrl(): string {
    return this.targetUrl;
  }

  async start(projectDir: string): Promise<PreviewStatus> {
    await this.stop();
    const project = path.resolve(projectDir);
    this.project = project;
    this.logs = [];
    this.targetUrl = "";
    this.publicUrl = "";
    this.error = "";
    this.startedAt = Date.now();

    const staticRoot = PreviewRunner.findStaticRoot(project);
    if (staticRoot) {
      return await this.startStatic(staticRoot);
    }

    const script = PreviewRunner.npmScript(project);
    if (script) {
      return this.startNpm(project, script);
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
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
    return this.status();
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
    for (const cand of [project, path.join(project, "public"), path.join(project, "dist")]) {
      if (fs.existsSync(path.join(cand, "index.html"))) {
        return cand;
      }
    }
    return null;
  }

  private static npmScript(project: string): string | null {
    const pkgPath = path.join(project, "package.json");
    if (!fs.existsSync(pkgPath)) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = parsed?.scripts ?? {};
      for (const name of ["dev", "start", "preview", "serve"]) {
        if (name in scripts) return name;
      }
    } catch {
      return null;
    }
    return null;
  }

  private startStatic(root: string): Promise<PreviewStatus> {
    const app = express();
    app.use(express.static(root));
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

  private startNpm(project: string, script: string): PreviewStatus {
    const npm = whichExecutable("npm");
    if (!npm) {
      this.state = "error";
      this.error =
        "Found package.json but Node.js/npm is not installed. Install Node.js LTS from nodejs.org, then try again.";
      return this.status();
    }
    let proc: ChildProcess;
    try {
      proc = spawn(npm, ["run", script], {
        cwd: project,
        env: { ...process.env, PORT: "0" },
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
      const trimmed = line.trimEnd();
      if (!trimmed) return;
      this.appendLog(trimmed);
      if (!this.targetUrl) {
        const m = URL_RE.exec(trimmed);
        if (m) {
          this.targetUrl = m[0].replace("0.0.0.0", "127.0.0.1").replace(/\/+$/, "");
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

    proc.on("close", (code) => {
      if (this.proc === proc && (this.state === "starting" || this.state === "running") && !this.targetUrl) {
        this.state = "error";
        this.error = `Preview process exited (code ${code ?? -1}) before serving a URL. See log.`;
      } else if (this.proc === proc) {
        this.proc = null;
      }
    });

    return this.status();
  }
}
