import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express, { NextFunction, Request, Response } from "express";
import { defaultSecretStore } from "./src/secretStore.js";
import { AppService, ServiceError } from "./src/service.js";
import { appDataDir, SettingsStore } from "./src/settings.js";
import { isBlockedProxyHeader } from "./src/proxyHeaders.js";

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const PUBLIC_DIR = path.join(process.cwd(), "public");
const API_KEY = crypto.randomBytes(24).toString("base64url");

const dataDir = appDataDir();
const settingsStore = new SettingsStore(undefined, dataDir);
const secretStore = defaultSecretStore(dataDir);
const service = new AppService(settingsStore, secretStore);

const app = express();
app.use(express.json({ limit: "1mb" }));

function sendSecurityHeaders(res: Response): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "no-store");
}

function isAuthed(req: Request): boolean {
  const provided = String(req.header("X-AA-Key") || "");
  if (!provided || provided.length !== API_KEY.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(API_KEY));
  } catch {
    return false;
  }
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (!isAuthed(req)) {
    res.status(401).json({ error: "Missing or invalid app key." });
    return;
  }
  next();
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof ServiceError) {
    res.status(400).json({ error: err.message });
    return;
  }
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  res.status(502).json({ error: `Unexpected error: ${msg}` });
}

// -- Static UI --------------------------------------------------------------
app.get(["/", "/index.html"], (_req, res) => {
  sendSecurityHeaders(res);
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

app.get("/app.css", (_req, res) => {
  sendSecurityHeaders(res);
  res.type("text/css; charset=utf-8");
  res.sendFile(path.join(PUBLIC_DIR, "app.css"));
});

app.get("/app.js", (_req, res) => {
  sendSecurityHeaders(res);
  try {
    const raw = fs.readFileSync(path.join(PUBLIC_DIR, "app.js"), "utf-8");
    res.type("text/javascript; charset=utf-8");
    res.send(`window.__AA_KEY__ = ${JSON.stringify(API_KEY)};\n${raw}`);
  } catch {
    res.status(404).json({ error: "UI asset missing." });
  }
});

app.get("/favicon.ico", (_req, res) => {
  res.status(204).end();
});

// -- Preview reverse proxy (port 3000 single-port environment) --------------
app.use("/preview", (req, res) => {
  const targetBase = service.preview.getTargetUrl();
  if (!targetBase) {
    res.status(503).send("Preview server is not running.");
    return;
  }
  let targetUrl: URL;
  try {
    const suffix = req.url === "/" ? "/" : req.url;
    targetUrl = new URL(suffix, targetBase);
  } catch {
    res.status(400).send("Invalid preview URL.");
    return;
  }

  const proxyReq = http.request(
    {
      hostname: targetUrl.hostname,
      port: Number(targetUrl.port),
      path: targetUrl.pathname + targetUrl.search,
      method: req.method,
      headers: { ...req.headers, host: targetUrl.host },
    },
    (proxyRes) => {
      res.status(proxyRes.statusCode || 200);
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v !== undefined && !isBlockedProxyHeader(k)) {
          res.setHeader(k, v);
        }
      }
      proxyRes.pipe(res);
    }
  );
  proxyReq.on("error", () => {
    if (!res.headersSent) {
      res.status(502).send("Preview server unreachable.");
    }
  });
  req.pipe(proxyReq);
});

// -- Health & Authenticated JSON API ----------------------------------------
app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.use("/api", requireAuth);

app.get("/api/status", (_req, res) => {
  res.json(service.getStatus());
});

app.post("/api/selftest", async (_req, res) => {
  try {
    res.json(await service.runSelfTest());
  } catch (err) {
    handleError(res, err);
  }
});

app.get("/api/models", async (req, res) => {
  try {
    const refresh = req.query.refresh === "1";
    res.json(await service.listModels(refresh));
  } catch (err) {
    handleError(res, err);
  }
});

app.get("/api/project/tree", (_req, res) => {
  try {
    res.json(service.projectTree());
  } catch (err) {
    handleError(res, err);
  }
});

app.get("/api/project/file", (req, res) => {
  try {
    res.json(service.readProjectFile(String(req.query.path || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.get("/api/preview/status", (_req, res) => {
  res.json(service.previewStatus());
});

app.get("/api/poll", (req, res) => {
  const since = Number.parseInt(String(req.query.activity_since || "0"), 10) || 0;
  const msgSince = Number.parseInt(String(req.query.msg_since || "0"), 10) || 0;
  res.json(service.poll(since, msgSince));
});

app.post("/api/token", async (req, res) => {
  try {
    res.json(await service.saveToken(String(req.body?.token || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/token/remove", (_req, res) => {
  try {
    res.json(service.removeToken());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/token/validate", async (_req, res) => {
  try {
    res.json(await service.validateSavedToken());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/openrouter-token", async (req, res) => {
  try {
    res.json(await service.saveOpenRouterToken(String(req.body?.token || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/openrouter-token/remove", (_req, res) => {
  try {
    res.json(service.removeOpenRouterToken());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/openrouter-token/validate", async (_req, res) => {
  try {
    res.json(await service.validateSavedOpenRouterToken());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/model", (req, res) => {
  try {
    res.json(service.selectModel(String(req.body?.model || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/project", (req, res) => {
  try {
    res.json(service.selectProject(String(req.body?.path || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/project/pick", (_req, res) => {
  try {
    res.json(service.pickProjectFolder());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/task", async (req, res) => {
  try {
    const agent = req.body?.agent !== undefined ? String(req.body.agent) : undefined;
    res.json(await service.startTask(String(req.body?.prompt || ""), agent));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/task/stop", (_req, res) => {
  try {
    res.json(service.stopTask());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/preview/start", async (_req, res) => {
  try {
    res.json(await service.previewStart());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/preview/stop", async (_req, res) => {
  try {
    res.json(await service.previewStop());
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/settings", (req, res) => {
  try {
    res.json(service.updateSettings((req.body as Record<string, unknown>) || {}));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/test", async (req, res) => {
  try {
    res.json(await service.testModel(String(req.body?.model || ""), String(req.body?.prompt || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/compare", async (req, res) => {
  try {
    const rawModels = Array.isArray(req.body?.models) ? req.body.models : [];
    res.json(await service.compareModels(rawModels.map((m: unknown) => String(m)), String(req.body?.prompt || "")));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/opencode/detect", (req, res) => {
  try {
    const p = req.body?.path !== undefined && req.body?.path !== null ? String(req.body.path) : null;
    res.json(service.detectOpencode(p));
  } catch (err) {
    handleError(res, err);
  }
});

app.post("/api/opencode/install", (_req, res) => {
  try {
    res.json(service.installOpencode());
  } catch (err) {
    handleError(res, err);
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: "Not found." });
});

const httpServer = app.listen(PORT, HOST, () => {
  console.log(`AI Coding Assistant listening on http://${HOST}:${PORT}`);
});

// WebSocket upgrade proxy (dev-server HMR / live reload inside the preview).
httpServer.on("upgrade", (req, socket, head) => {
  const targetBase = service.preview.getTargetUrl();
  if (!targetBase) {
    socket.destroy();
    return;
  }
  let targetUrl: URL;
  try {
    targetUrl = new URL(req.url || "/", targetBase);
  } catch {
    socket.destroy();
    return;
  }
  const proxyReq = http.request(
    {
      hostname: targetUrl.hostname,
      port: Number(targetUrl.port),
      path: targetUrl.pathname + targetUrl.search,
      method: req.method,
      headers: { ...req.headers, host: targetUrl.host },
    },
    (proxyRes) => {
      socket.write(
        `HTTP/1.1 ${proxyRes.statusCode || 502} ${proxyRes.statusMessage || ""}\r\n` +
          Object.entries(proxyRes.headers)
            .filter(([k, v]) => v !== undefined && !isBlockedProxyHeader(k))
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
            .join("\r\n") +
          "\r\n\r\n"
      );
      proxyRes.pipe(socket);
    }
  );
  proxyReq.on("upgrade", (proxyRes, proxySocket, proxyHead) => {
    const lines = [`HTTP/1.1 ${proxyRes.statusCode || 101} Switching Protocols`];
    for (const [k, v] of Object.entries(proxyRes.headers)) {
      if (v !== undefined && !isBlockedProxyHeader(k)) {
        lines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
      }
    }
    socket.write(lines.join("\r\n") + "\r\n\r\n");
    if (proxyHead && proxyHead.length) proxySocket.write(proxyHead);
    proxySocket.pipe(socket);
    socket.pipe(proxySocket);
  });
  proxyReq.on("error", () => socket.destroy());
  proxyReq.end();
});
