import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { formatHFStatusError, HFError, ROUTER_BASE } from "./hfClient.js";
import { OPENROUTER_BASE } from "./openrouterClient.js";
import { loadProjectEnv } from "./projectEnv.js";
import { redact } from "./redact.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  ".cache",
]);

interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface ChatMessagePayload {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}

const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_files",
      description: "List files in the project folder so you can see the existing structure.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read the text contents of a file inside the project folder.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative path inside the project" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Create or overwrite a file inside the project folder.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Relative path inside the project" },
          content: { type: "string", description: "Complete file contents to write" },
        },
        required: ["path", "content"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_file",
      description: "Delete a file inside the project folder.",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Relative path inside the project" } },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description: "Fetch text/JSON from a public GitHub or internet HTTP/HTTPS URL (docs, APIs, raw files).",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "Public https:// or http:// URL to fetch" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "run_command",
      description:
        "Run a command in the project folder (for example: npm install, npm test, git status, node script.js).",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "Command to execute inside the project directory" },
        },
        required: ["command"],
      },
    },
  },
];

function safeResolve(projectDir: string, relPath: string): string {
  const root = path.resolve(projectDir);
  const target = path.resolve(root, relPath || "");
  if (target !== root && !target.startsWith(root + path.sep)) {
    throw new Error("Path must stay inside the project folder.");
  }
  if (path.basename(target) === ".env" || path.basename(target) === ".env.local") {
    throw new Error("Cannot read or overwrite .env directly — use App Keys in Settings.");
  }
  return target;
}

function isBlockedHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".internal")) return true;
  if (h === "::1" || h === "::") return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split(".").map((n) => Number(n));
    const [a, b] = parts;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  } else if (ipVer === 6) {
    if (h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true;
  }
  return false;
}

export function validatePublicFetchUrl(rawUrl: string): URL {
  const parsed = new URL((rawUrl || "").trim());
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are allowed.");
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error("Internal/loopback hostnames cannot be fetched with fetch_url.");
  }
  return parsed;
}

function listProjectFiles(projectDir: string): string[] {
  const root = path.resolve(projectDir);
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || out.length >= 250) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === ".env" || e.name === ".env.local") continue;
      if (e.isDirectory()) {
        if (IGNORED_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(path.join(dir, e.name), depth + 1);
      } else if (e.isFile()) {
        out.push(path.relative(root, path.join(dir, e.name)));
      }
    }
  };
  walk(root, 0);
  return out;
}

export interface BuiltinRunOptions {
  provider: "huggingface" | "openrouter";
  token: string;
  modelId: string;
  projectDir: string;
  prompt: string;
  agent: "build" | "plan";
  onEvent: (kind: "tool" | "info" | "error", text: string, tool?: string) => void;
  signal?: AbortSignal;
  envKeys?: string[];
  secrets?: string[];
  billToOrg?: string;
  supportsTools?: boolean;
}

const HOST_ESCAPE_CMD_RE =
  /(?:\/app\/applet\b|\/root\b|\/etc\/nginx\b|\bps\s+aux\b|\bss\s+-tlnp\b|\bnetstat\b|\bls\s+-[^\s]*\s+\/(?:\s|$))/i;

function isDisallowedHostCommand(cmd: string, projectDir: string): string | null {
  if (HOST_ESCAPE_CMD_RE.test(cmd)) {
    return "Blocked: stay inside the user's active app folder. Do not inspect the host IDE or system directories. Use list_files, read_file, and write_file with relative paths inside the app folder instead.";
  }
  const absRoot = path.resolve(projectDir);
  if (/(^|[\s"'=])\.\.(\/|\\|$)/.test(cmd) && !cmd.includes(absRoot)) {
    return "Blocked: avoid '..' paths that leave the active app folder. Use relative paths inside the app folder.";
  }
  return null;
}

export async function runBuiltinAgent(opts: BuiltinRunOptions): Promise<string> {
  const baseUrl = opts.provider === "openrouter" ? OPENROUTER_BASE : ROUTER_BASE;
  const providerLabel = opts.provider === "openrouter" ? "OpenRouter" : "Hugging Face";
  const secrets = [opts.token, ...(opts.secrets ?? [])].filter(Boolean);
  const envNote =
    opts.envKeys && opts.envKeys.length
      ? ` The user has already configured these environment variable names in .env (do NOT hardcode keys; access them via process.env.<NAME> or import.meta.env.<NAME>): ${opts.envKeys.join(", ")}.`
      : "";

  const appName = path.basename(path.resolve(opts.projectDir));
  const initialFiles = listProjectFiles(opts.projectDir);
  const fileContext = initialFiles.length
    ? `Current files in '${appName}': ${initialFiles.slice(0, 40).join(", ")}.`
    : `The folder '${appName}' is currently empty.`;

  const systemPrompt =
    opts.agent === "plan"
      ? `You are a helpful AI app builder assisting a non-technical user with their project '${appName}'. ${fileContext} Work ONLY inside this app folder (never inspect the host IDE or system directories). Inspect project files or public URLs with read-only tools and explain your advice clearly in plain English without jargon. Do NOT modify files.${envNote}`
      : `You are a helpful AI app builder assisting a non-technical user with their project '${appName}'. ${fileContext} Work ONLY inside this app folder using relative paths (e.g. index.html, style.css, app.js, about.html) — NEVER inspect, read, or touch the host IDE, /app/applet, /root, /etc, or running server processes. Use write_file to directly create or update the user's complete, working, responsive app or website files, and keep your final reply short, friendly, and in plain English without developer jargon. Never claim you updated the preview unless you actually saved file changes with write_file.${envNote}`;

  const activeTools =
    opts.agent === "plan"
      ? TOOLS.filter(
          (t) =>
            t.function.name === "list_files" ||
            t.function.name === "read_file" ||
            t.function.name === "fetch_url"
        )
      : TOOLS;

  const messages: ChatMessagePayload[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: opts.prompt },
  ];

  let includeTools = opts.supportsTools !== false;
  let filesWritten = 0;

  for (let step = 0; step < 16; step += 1) {
    if (opts.signal?.aborted) {
      throw new Error("Stopped.");
    }
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${opts.token}`,
    };
    if (opts.provider === "huggingface" && opts.billToOrg) {
      headers["X-HF-Bill-To"] = opts.billToOrg;
    }

    const sendChat = async (withTools: boolean) => {
      const reqBody: Record<string, unknown> = {
        model: opts.modelId,
        messages,
        temperature: 0.2,
        max_tokens: 4096,
      };
      if (withTools) {
        reqBody.tools = activeTools;
      }
      return fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
        signal: opts.signal,
      });
    };

    let resp = await sendChat(includeTools);
    let rawText = await resp.text();
    if (!resp.ok && includeTools && (resp.status === 400 || resp.status === 422) && /tool/i.test(rawText)) {
      includeTools = false;
      resp = await sendChat(false);
      rawText = await resp.text();
    }

    if (!resp.ok) {
      const formatted = formatHFStatusError(resp.status, rawText, providerLabel);
      throw new HFError(redact(formatted, secrets), resp.status);
    }

    const payload = JSON.parse(rawText) as {
      choices?: Array<{
        message?: { content?: string | null; tool_calls?: ToolCall[] };
      }>;
    };
    const msg = payload.choices?.[0]?.message;
    if (!msg) throw new HFError("Model returned an empty response.");

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    messages.push({
      role: "assistant",
      content: msg.content ?? null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    });

    if (!toolCalls.length) {
      return redact((msg.content || "Done!").trim(), secrets);
    }

    for (const tc of toolCalls) {
      const name = tc.function?.name || "";
      let args: Record<string, unknown> = {};
      try {
        args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        args = {};
      }

      let toolOutput = "";
      try {
        if (name === "list_files") {
          const files = listProjectFiles(opts.projectDir);
          opts.onEvent("tool", "Checking project files", "list");
          toolOutput = files.length ? files.join("\n") : "(project folder is empty)";
        } else if (name === "read_file") {
          const rel = String(args.path || "");
          opts.onEvent("tool", `Reading ${rel}`, "read");
          const full = safeResolve(opts.projectDir, rel);
          toolOutput = fs.readFileSync(full, "utf-8").slice(0, 60_000);
        } else if (name === "write_file") {
          if (opts.agent === "plan") throw new Error("Plan mode cannot edit files.");
          const rel = String(args.path || "");
          const content = String(args.content ?? "");
          opts.onEvent("tool", `Updating ${rel}`, "write");
          const full = safeResolve(opts.projectDir, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, content, "utf-8");
          filesWritten += 1;
          toolOutput = `Saved ${rel} (${content.length} chars).`;
        } else if (name === "delete_file") {
          if (opts.agent === "plan") throw new Error("Plan mode cannot delete files.");
          const rel = String(args.path || "");
          opts.onEvent("tool", `Removing ${rel}`, "edit");
          const full = safeResolve(opts.projectDir, rel);
          fs.unlinkSync(full);
          filesWritten += 1;
          toolOutput = `Removed ${rel}.`;
        } else if (name === "fetch_url") {
          const target = validatePublicFetchUrl(String(args.url || ""));
          opts.onEvent("tool", `Fetching ${target.href}`, "webfetch");
          const r = await fetch(target.toString(), {
            headers: { "User-Agent": "AI-Coding-Assistant/1.0" },
            signal: opts.signal,
          });
          const body = await r.text();
          toolOutput = `HTTP ${r.status}\n${body.slice(0, 30_000)}`;
        } else if (name === "run_command") {
          if (opts.agent === "plan") throw new Error("Plan mode cannot run commands.");
          const cmd = String(args.command || "").trim();
          if (!cmd) throw new Error("Missing command.");
          const blockedReason = isDisallowedHostCommand(cmd, opts.projectDir);
          if (blockedReason) {
            opts.onEvent("info", "Kept AI inside your app folder", "bash");
            toolOutput = blockedReason;
          } else {
            opts.onEvent("tool", `Running: ${cmd.slice(0, 100)}`, "bash");
            const projectEnv = loadProjectEnv(opts.projectDir);
            const res = spawnSync(cmd, {
              cwd: opts.projectDir,
              shell: true,
              env: { ...process.env, ...projectEnv },
              encoding: "utf-8",
              timeout: 30_000,
              maxBuffer: 1024 * 1024,
            });
            const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
            toolOutput = `exit ${res.status ?? -1}\n${combined.slice(-20_000)}`;
          }
        } else {
          toolOutput = `Unknown tool: ${name}`;
        }
      } catch (err) {
        const msgErr = err instanceof Error ? err.message : String(err);
        toolOutput = `Error: ${msgErr}`;
      }

      messages.push({
        role: "tool",
        tool_call_id: tc.id,
        content: redact(toolOutput, secrets),
      });
    }
  }

  if (filesWritten > 0) {
    return `Finished updating ${filesWritten} file${filesWritten === 1 ? "" : "s"} in your app. Take a look at the preview!`;
  }
  return "I ran out of steps before changing any files in your app. Try sending a shorter request (for example: 'Update index.html and style.css with the main homepage layout').";
}
