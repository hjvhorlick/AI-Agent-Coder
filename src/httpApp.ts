import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import express, { Express, NextFunction, Request, Response } from "express";
import { AppService, ServiceError } from "./service.js";

const PERMISSIVE_POLICY =
  "microphone=*, camera=*, autoplay=*, speaker-selection=*, geolocation=*, display-capture=*, clipboard-read=*, clipboard-write=*";

const PREVIEW_SHIM_SCRIPT =
  `<script>(function(){if(!location.pathname.startsWith("/preview"))return;var p="/preview";function rw(u){if(typeof u!=="string")return u;if(u.startsWith("/")&&!u.startsWith("//")&&!u.startsWith(p+"/")&&u!==p)return p+u;return u;}var origFetch=window.fetch;if(origFetch){window.fetch=function(input,init){if(typeof input==="string"){input=rw(input);}else if(typeof Request!=="undefined"&&input instanceof Request){try{var ru=new URL(input.url);if(ru.origin===location.origin){var np=rw(ru.pathname);if(np!==ru.pathname){input=new Request(np+ru.search+ru.hash,input);}}}catch(_){}}return origFetch.call(this,input,init);};}var origOpen=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){if(typeof u==="string"){arguments[1]=rw(u);}return origOpen.apply(this,arguments);};var OrigWS=window.WebSocket;if(OrigWS){window.WebSocket=function(u,pr){if(typeof u==="string"){try{var wu=new URL(u,location.href);if(wu.host===location.host){wu.pathname=rw(wu.pathname);u=wu.toString();}}catch(_){}}return pr!==undefined?new OrigWS(u,pr):new OrigWS(u);};window.WebSocket.prototype=OrigWS.prototype;}try{if(navigator&&navigator.serviceWorker){navigator.serviceWorker.register=function(){return Promise.resolve({unregister:function(){return Promise.resolve(true);}});};}}catch(_){}})();</script>`;

const PREVIEW_ERROR_HOOK =
  `<script>(function(){if(!window.parent||window.parent===window)return;function send(m){try{window.parent.postMessage({type:"aa-preview-error",message:String(m||"Unknown error")},location.origin);}catch(_){}}window.addEventListener("error",function(e){send(e.message||(e.filename?e.filename+":"+e.lineno:"Script error"));});window.addEventListener("unhandledrejection",function(e){send(e.reason&&e.reason.message?e.reason.message:String(e.reason||"Promise rejected"));});})();</script>`;

function rewritePreviewHtml(html: string): string {
  // Rewrite root-relative src/href/action (excluding // and /preview/) to /preview/...
  let out = html.replace(
    /(<(?:script|link|img|source|audio|video|a|iframe|form|embed|object)\b[^>]*?\b(?:src|href|action|data)=["'])\/(?!\/|preview(?:\/|["']))/gi,
    "$1/preview/"
  );
  // Strip Vite HMR client tag so blocked/busy HMR WebSockets cannot trigger infinite location.reload() loops in the preview iframe.
  out = out.replace(/<script\b[^>]*\bsrc=["'](?:\/preview)?\/@vite\/client["'][^>]*>\s*<\/script>/gi, "");
  if (/<head[^>]*>/i.test(out)) {
    out = out.replace(/<head[^>]*>/i, (m) => `${m}${PREVIEW_SHIM_SCRIPT}`);
  } else {
    out = `${PREVIEW_SHIM_SCRIPT}${out}`;
  }
  out = /<\/body>/i.test(out)
    ? out.replace(/<\/body>/i, `${PREVIEW_ERROR_HOOK}</body>`)
    : `${out}${PREVIEW_ERROR_HOOK}`;
  return out;
}

export function createHttpApp(
  service: AppService,
  apiKey: string = crypto.randomBytes(24).toString("base64url"),
  publicDir: string = path.join(process.cwd(), "public")
): Express {
  const app = express();

  function sendSecurityHeaders(res: Response): void {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Permissions-Policy", PERMISSIVE_POLICY);
  }

  function isAuthed(req: Request): boolean {
    const provided = String(req.header("X-AA-Key") || "");
    if (!provided || provided.length !== apiKey.length) return false;
    try {
      return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(apiKey));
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

  function proxyToPreview(req: Request, res: Response, targetSuffix: string): void {
    const targetBase = service.preview.getTargetUrl();
    if (!targetBase) {
      res.status(503).send("Preview server is not running.");
      return;
    }
    let targetUrl: URL;
    try {
      targetUrl = new URL(targetSuffix || "/", targetBase);
    } catch {
      res.status(400).send("Invalid preview URL.");
      return;
    }

    const headers: Record<string, string | string[] | undefined> = {
      ...req.headers,
      host: targetUrl.host,
    };
    delete headers["accept-encoding"]; // avoid compressed HTML breaking text rewrite

    const sendProxy = (hostOverride?: string, allowFallback = false): void => {
      const targetHost = hostOverride || targetUrl.hostname;
      const targetPort = Number(targetUrl.port) || (targetUrl.protocol === "https:" ? 443 : 80);
      const proxyReq = http.request(
        {
          hostname: targetHost,
          port: targetPort,
          path: targetUrl.pathname + targetUrl.search,
          method: req.method,
          headers,
        },
        (proxyRes) => {
          const contentType = String(proxyRes.headers["content-type"] || "");
          const status = proxyRes.statusCode || 200;
          const isHtml = status === 200 && contentType.toLowerCase().includes("text/html");
          const skipHeader = (k: string): boolean => {
            const lk = k.toLowerCase();
            return (
              lk === "transfer-encoding" ||
              lk === "x-frame-options" ||
              lk === "content-security-policy" ||
              lk === "content-security-policy-report-only" ||
              lk === "cross-origin-embedder-policy" ||
              lk === "cross-origin-opener-policy" ||
              lk === "cross-origin-resource-policy" ||
              lk === "permissions-policy" ||
              lk === "cache-control" ||
              lk === "etag" ||
              (isHtml && lk === "content-length")
            );
          };
          if (!isHtml) {
            res.status(status);
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              if (v !== undefined && !skipHeader(k)) {
                res.setHeader(k, v);
              }
            }
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Permissions-Policy", PERMISSIVE_POLICY);
            proxyRes.pipe(res);
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          proxyRes.on("data", (c: Buffer) => {
            total += c.length;
            if (total <= 2 * 1024 * 1024) chunks.push(c);
          });
          proxyRes.on("end", () => {
            const rawHtml = Buffer.concat(chunks).toString("utf-8");
            const html = rewritePreviewHtml(rawHtml);
            res.status(status);
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              if (v !== undefined && !skipHeader(k)) {
                res.setHeader(k, v);
              }
            }
            res.setHeader("Content-Type", "text/html; charset=utf-8");
            res.setHeader("Cache-Control", "no-store");
            res.setHeader("Permissions-Policy", PERMISSIVE_POLICY);
            res.end(html);
          });
        }
      );
      proxyReq.on("error", (err: NodeJS.ErrnoException) => {
        if (allowFallback && !res.headersSent && err.code === "ECONNREFUSED") {
          const alt = targetHost === "127.0.0.1" ? "::1" : targetHost === "localhost" ? "127.0.0.1" : "";
          if (alt) {
            sendProxy(alt, false);
            return;
          }
        }
        if (!res.headersSent) {
          res.status(502).send("Preview server unreachable.");
        }
      });
      if (allowFallback && (req.method === "GET" || req.method === "HEAD")) {
        proxyReq.end();
      } else {
        req.pipe(proxyReq);
      }
    };
    const canRetryHost =
      (req.method === "GET" || req.method === "HEAD") &&
      (targetUrl.hostname === "localhost" || targetUrl.hostname === "127.0.0.1");
    sendProxy(undefined, canRetryHost);
  }

  // -- Preview reverse proxy (BEFORE body parsers so POST/upload bodies stream intact) --
  app.use("/preview", (req, res) => {
    const qIdx = req.originalUrl.indexOf("?");
    const origPath = qIdx >= 0 ? req.originalUrl.slice(0, qIdx) : req.originalUrl;
    const origQuery = qIdx >= 0 ? req.originalUrl.slice(qIdx) : "";
    if (origPath === "/preview") {
      res.redirect(302, `/preview/${origQuery}`);
      return;
    }
    const suffix = req.url === "/" ? "/" : req.url;
    proxyToPreview(req, res, suffix);
  });

  // Forward root-relative Vite/SPA/API requests initiated by the previewed app (e.g. /@vite/*, /src/*, /node_modules/*, or Referer: .../preview/)
  app.use((req, res, next) => {
    if (!service.preview.getTargetUrl()) {
      next();
      return;
    }
    if (req.header("X-AA-Key")) {
      next();
      return;
    }
    const p = req.path;
    if (
      p === "/" ||
      p === "/index.html" ||
      p === "/app.css" ||
      p === "/app.js" ||
      p === "/templates.js" ||
      p === "/favicon.ico"
    ) {
      next();
      return;
    }
    const ref = String(req.header("referer") || "");
    const isPreviewAsset =
      p.startsWith("/@") ||
      p.startsWith("/src/") ||
      p.startsWith("/node_modules/") ||
      p.startsWith("/assets/");
    if (isPreviewAsset || ref.includes("/preview")) {
      proxyToPreview(req, res, req.originalUrl);
      return;
    }
    next();
  });

  // -- Static UI --------------------------------------------------------------
  app.get(["/", "/index.html"], (_req, res) => {
    sendSecurityHeaders(res);
    res.sendFile(path.join(publicDir, "index.html"));
  });

  app.get("/app.css", (_req, res) => {
    sendSecurityHeaders(res);
    res.type("text/css; charset=utf-8");
    res.sendFile(path.join(publicDir, "app.css"));
  });

  app.get("/app.js", (_req, res) => {
    sendSecurityHeaders(res);
    try {
      const raw = fs.readFileSync(path.join(publicDir, "app.js"), "utf-8");
      res.type("text/javascript; charset=utf-8");
      res.send(`window.__AA_KEY__ = ${JSON.stringify(apiKey)};\n${raw}`);
    } catch {
      res.status(404).json({ error: "UI asset missing." });
    }
  });

  app.get("/templates.js", (_req, res) => {
    sendSecurityHeaders(res);
    res.type("text/javascript; charset=utf-8");
    res.sendFile(path.join(publicDir, "templates.js"));
  });

  app.get("/favicon.ico", (_req, res) => {
    res.status(204).end();
  });

  // -- Health & Authenticated JSON API ----------------------------------------
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.use("/api", express.json({ limit: "1mb" }), requireAuth);

  app.get("/api/status", (_req, res) => {
    res.json(service.getStatus());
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

  app.post("/api/project/file", (req, res) => {
    try {
      res.json(
        service.writeProjectFile(
          String(req.body?.path || ""),
          typeof req.body?.content === "string" ? req.body.content : ""
        )
      );
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/folder", (req, res) => {
    try {
      res.json(service.createProjectFolder(String(req.body?.path || "")));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/file/rename", (req, res) => {
    try {
      res.json(
        service.renameProjectEntry(
          String(req.body?.oldPath || ""),
          String(req.body?.newPath || "")
        )
      );
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/file/delete", (req, res) => {
    try {
      res.json(service.deleteProjectEntry(String(req.body?.path || "")));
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

  app.post("/api/github-token", async (req, res) => {
    try {
      res.json(await service.saveGithubToken(String(req.body?.token || "")));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/github-token/remove", (_req, res) => {
    try {
      res.json(service.removeGithubToken());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/github-token/validate", async (_req, res) => {
    try {
      res.json(await service.validateSavedGithubToken());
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

  app.get("/api/projects", (_req, res) => {
    try {
      res.json(service.listWorkspaceProjects());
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
      res.json(service.pickSandboxWorkspace());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/new", (req, res) => {
    try {
      res.json(
        service.createNewProject(
          String(req.body?.name || ""),
          String(req.body?.template || "website")
        )
      );
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/undo", (_req, res) => {
    try {
      res.json(service.undoLastChange());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/check", (_req, res) => {
    try {
      res.json(service.checkProject());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/chat/reset", (_req, res) => {
    try {
      res.json(service.resetChat());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.get("/api/project/env", (_req, res) => {
    try {
      res.json(service.getProjectEnv());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/env", (req, res) => {
    try {
      const vars = Array.isArray(req.body?.vars) ? req.body.vars : [];
      const removeKeys = Array.isArray(req.body?.removeKeys) ? req.body.removeKeys : [];
      res.json(service.saveProjectEnv(vars, removeKeys));
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/env/use-hf-token", (_req, res) => {
    try {
      res.json(service.applySavedHfTokenToProjectEnv());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/env/use-github-token", (_req, res) => {
    try {
      res.json(service.applySavedGithubTokenToProjectEnv());
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/clone", async (req, res) => {
    try {
      res.json(
        await service.cloneGithubRepo(
          String(req.body?.url || ""),
          String(req.body?.token || "")
        )
      );
    } catch (err) {
      handleError(res, err);
    }
  });

  app.post("/api/project/install", async (_req, res) => {
    try {
      res.json(await service.installProjectDeps());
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

  app.post("/api/preview/start", async (req, res) => {
    try {
      const pref = req.body?.mode;
      const mode = pref === "dev" || pref === "static" ? pref : "auto";
      res.json(await service.previewStart(mode));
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
      res.json(
        await service.compareModels(
          rawModels.map((m: unknown) => String(m)),
          String(req.body?.prompt || "")
        )
      );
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

  return app;
}

export function attachPreviewUpgrade(server: http.Server, service: AppService): void {
  server.on("upgrade", (req, socket, head) => {
    const reqUrl = req.url || "";
    const targetBase = service.preview.getTargetUrl();
    if (!targetBase) {
      socket.destroy();
      return;
    }
    if (reqUrl.startsWith("/api")) {
      socket.destroy();
      return;
    }
    let targetUrl: URL;
    try {
      const stripped = reqUrl.startsWith("/preview")
        ? reqUrl.replace(/^\/preview/, "") || "/"
        : reqUrl || "/";
      targetUrl = new URL(stripped, targetBase);
    } catch {
      socket.destroy();
      return;
    }

    const upstream = net.connect(Number(targetUrl.port) || 80, targetUrl.hostname, () => {
      const headerLines: string[] = [`${req.method || "GET"} ${targetUrl.pathname}${targetUrl.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const name = req.rawHeaders[i];
        const value = req.rawHeaders[i + 1];
        if (name.toLowerCase() === "host") {
          headerLines.push(`Host: ${targetUrl.host}`);
        } else {
          headerLines.push(`${name}: ${value}`);
        }
      }
      upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("error", () => upstream.destroy());
  });
}
