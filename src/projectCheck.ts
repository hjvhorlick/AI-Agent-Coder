import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { whichExecutable } from "./opencodeRunner.js";
import { loadProjectEnv } from "./projectEnv.js";

export interface AppCheckResult {
  ok: boolean;
  summary: string;
  checks: Array<{ name: string; ok: boolean; detail: string }>;
  errors: string[];
}

function collectJsFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || out.length >= 40) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (["node_modules", ".git", "dist", "build"].includes(e.name) || e.name.startsWith(".")) {
          continue;
        }
        walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile() && /\.(mjs|cjs|js)$/.test(e.name)) {
        out.push(path.join(dir, e.name));
      }
    }
  };
  walk(root, 0);
  return out;
}

export function runProjectHealthCheck(projectDir: string): AppCheckResult {
  const root = path.resolve(projectDir);
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  const errors: string[] = [];

  // 1. Check HTML references if index.html exists
  for (const cand of [root, path.join(root, "public")]) {
    const htmlPath = path.join(cand, "index.html");
    if (fs.existsSync(htmlPath)) {
      const html = fs.readFileSync(htmlPath, "utf-8");
      const missingRefs: string[] = [];
      const refRe = /(?:src|href)=["']([^"']+)["']/gi;
      let m: RegExpExecArray | null;
      while ((m = refRe.exec(html)) !== null) {
        const ref = m[1].trim();
        if (
          !ref ||
          ref.startsWith("http://") ||
          ref.startsWith("https://") ||
          ref.startsWith("//") ||
          ref.startsWith("data:") ||
          ref.startsWith("#") ||
          ref.startsWith("mailto:")
        ) {
          continue;
        }
        const clean = ref.split(/[?#]/)[0];
        const target = path.resolve(cand, clean.replace(/^\/+/, ""));
        if (target.startsWith(root + path.sep) && !fs.existsSync(target)) {
          missingRefs.push(ref);
        }
      }
      if (missingRefs.length) {
        const detail = `Missing referenced files in ${path.relative(root, htmlPath) || "index.html"}: ${missingRefs.join(", ")}`;
        checks.push({ name: "Page links & scripts", ok: false, detail });
        errors.push(detail);
      } else {
        checks.push({ name: "Page links & scripts", ok: true, detail: "All linked scripts and styles exist." });
      }
      break;
    }
  }

  // 2. Check plain JS syntax (node --check)
  const jsFiles = collectJsFiles(root);
  if (jsFiles.length) {
    const syntaxErrors: string[] = [];
    for (const file of jsFiles) {
      const res = spawnSync(process.execPath, ["--check", file], {
        encoding: "utf-8",
        timeout: 8000,
      });
      if (res.status !== 0) {
        const rel = path.relative(root, file);
        const msg = (res.stderr || res.stdout || "Syntax error").trim().slice(0, 300);
        syntaxErrors.push(`${rel}: ${msg}`);
      }
    }
    if (syntaxErrors.length) {
      const detail = syntaxErrors.join("\n");
      checks.push({ name: "JavaScript syntax", ok: false, detail });
      errors.push(...syntaxErrors);
    } else {
      checks.push({
        name: "JavaScript syntax",
        ok: true,
        detail: `Checked ${jsFiles.length} script file(s) with no syntax errors.`,
      });
    }
  }

  // 3. Run package.json build / test if present
  const pkgPath = path.join(root, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as {
        scripts?: Record<string, string>;
      };
      const scripts = pkg.scripts ?? {};
      const npm = whichExecutable("npm");
      if (npm && (scripts.build || scripts.test)) {
        const projectEnv = loadProjectEnv(root);
        for (const scriptName of ["build", "test"] as const) {
          if (!scripts[scriptName]) continue;
          const res = spawnSync(npm, ["run", scriptName], {
            cwd: root,
            env: { ...process.env, ...projectEnv },
            encoding: "utf-8",
            timeout: 30_000,
          });
          if (res.status === 0) {
            checks.push({
              name: `App ${scriptName}`,
              ok: true,
              detail: `npm run ${scriptName} passed.`,
            });
          } else {
            const out = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(-600);
            const detail = `npm run ${scriptName} failed (exit ${res.status ?? -1}):\n${out}`;
            checks.push({ name: `App ${scriptName}`, ok: false, detail });
            errors.push(detail);
          }
        }
      }
    } catch {
      const detail = "package.json could not be parsed as valid JSON.";
      checks.push({ name: "Project config", ok: false, detail });
      errors.push(detail);
    }
  }

  if (!checks.length) {
    return {
      ok: true,
      summary: "Project folder looks ready — describe what you want to build in Chat!",
      checks: [],
      errors: [],
    };
  }

  const ok = errors.length === 0;
  const summary = ok
    ? `All ${checks.length} check(s) passed — your app looks healthy!`
    : `Found ${errors.length} problem(s) in your app. Click "Fix it for me" to let the AI repair it.`;

  return { ok, summary, checks, errors };
}
