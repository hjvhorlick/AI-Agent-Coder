import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { createHttpApp } from "../src/httpApp.js";
import { MemorySecretStore } from "../src/secretStore.js";
import { AppService } from "../src/service.js";
import { SettingsStore } from "../src/settings.js";
import { FakeGitHubClient, FakeHFClient, FakeOpenRouterClient } from "./fakeDoubles.js";

function withServer(
  fn: (baseUrl: string, apiKey: string, dataDir: string) => Promise<void>
): Promise<void> {
  const td = fs.mkdtempSync(path.join(os.tmpdir(), "aa-http-"));
  const apiKey = "test-launch-key-123456";
  const service = new AppService(new SettingsStore(undefined, td), new MemorySecretStore(), {
    hfClient: new FakeHFClient(),
    openrouterClient: new FakeOpenRouterClient(),
    githubClient: new FakeGitHubClient(),
  });
  const app = createHttpApp(service, apiKey);

  return new Promise<void>((resolve, reject) => {
    const server: http.Server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;
      fn(baseUrl, apiKey, td)
        .then(() => service.previewStop())
        .then(() => {
          server.close(() => {
            fs.rmSync(td, { recursive: true, force: true });
            resolve();
          });
        })
        .catch((err) => {
          service
            .previewStop()
            .catch(() => {})
            .finally(() => {
              server.close(() => {
                fs.rmSync(td, { recursive: true, force: true });
                reject(err);
              });
            });
        });
    });
  });
}

describe("HTTP API & workspace server", () => {
  it("serves health, workspace HTML, injected key in app.js, and enforces X-AA-Key", async () => {
    await withServer(async (base, key, td) => {
      const health = await fetch(`${base}/api/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true });

      const html = await fetch(`${base}/`);
      assert.equal(html.status, 200);
      assert.match(await html.text(), /AI Coding Assistant/);

      const js = await fetch(`${base}/app.js`);
      assert.equal(js.status, 200);
      assert.ok((await js.text()).includes(`window.__AA_KEY__ = "${key}"`));

      const tplJs = await fetch(`${base}/templates.js`);
      assert.equal(tplJs.status, 200);
      assert.ok((await tplJs.text()).includes("AA_WEBSITE_TEMPLATES"));

      const unauth = await fetch(`${base}/api/status`);
      assert.equal(unauth.status, 401);

      const statusRes = await fetch(`${base}/api/status`, { headers: { "X-AA-Key": key } });
      assert.equal(statusRes.status, 200);
      const status = (await statusRes.json()) as {
        settings: { hf_model: string };
        onboarding: { token: boolean; model: boolean };
      };
      assert.equal(status.settings.hf_model, "auto/free");
      assert.equal(status.onboarding.token, true);
      assert.equal(status.onboarding.model, true);

      const modelsRes = await fetch(`${base}/api/models`, { headers: { "X-AA-Key": key } });
      assert.equal(modelsRes.status, 200);
      const models = (await modelsRes.json()) as {
        models: Array<{ provider: string; is_free: boolean }>;
      };
      assert.equal(models.models[0].provider, "opencode");
      assert.equal(models.models[0].is_free, true);

      // Save token -> never leaks in token response or status
      const secret = "hf_never_leak_token_99999";
      const tokRes = await fetch(`${base}/api/token`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ token: secret }),
      });
      assert.equal(tokRes.status, 200);
      assert.ok(!(await tokRes.text()).includes(secret));
      const statusAfter = await (
        await fetch(`${base}/api/status`, { headers: { "X-AA-Key": key } })
      ).text();
      assert.ok(!statusAfter.includes(secret));

      // Static project preview over /preview/
      const proj = path.join(td, "site");
      fs.mkdirSync(proj, { recursive: true });
      fs.writeFileSync(path.join(proj, "index.html"), "<h1>Preview Works!</h1>", "utf-8");

      const pickRes = await fetch(`${base}/api/project`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ path: proj }),
      });
      assert.equal(pickRes.status, 200);

      const startPrev = await fetch(`${base}/api/preview/start`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(startPrev.status, 200);
      const prevPayload = (await startPrev.json()) as { state: string; url: string };
      assert.equal(prevPayload.state, "running");
      assert.equal(prevPayload.url, "/preview/");

      const prevPage = await fetch(`${base}/preview/`);
      assert.equal(prevPage.status, 200);
      const policyHeader = prevPage.headers.get("permissions-policy") || "";
      assert.match(policyHeader, /microphone=\*/);
      assert.match(policyHeader, /autoplay=\*/);
      const prevBody = await prevPage.text();
      assert.match(prevBody, /Preview Works!/);
      assert.match(prevBody, /aa-preview-error/);

      // Project API keys (.env) endpoint masks saved secrets
      const envSave = await fetch(`${base}/api/project/env`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ vars: [{ key: "OPENAI_API_KEY", value: "sk-proj-secret-9999" }] }),
      });
      assert.equal(envSave.status, 200);
      const envText = await envSave.text();
      assert.ok(!envText.includes("sk-proj-secret-9999"));
      assert.ok(envText.includes("OPENAI_API_KEY"));
      assert.ok(envText.includes("9999"));

      const envList = await fetch(`${base}/api/project/env`, { headers: { "X-AA-Key": key } });
      assert.equal(envList.status, 200);
      const envListText = await envList.text();
      assert.ok(!envListText.includes("sk-proj-secret-9999"));
      assert.ok(envListText.includes("OPENAI_API_KEY"));

      const useHfRes = await fetch(`${base}/api/project/env/use-hf-token`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(useHfRes.status, 200);
      const useHfText = await useHfRes.text();
      assert.ok(!useHfText.includes(secret));
      assert.ok(useHfText.includes("HF_TOKEN"));
      assert.ok(useHfText.includes("9999"));

      // GitHub optional token endpoints: save, validate, use in App Keys, remove — never leaked
      const ghSecret = "ghp_never_leak_github_88888";
      const ghSave = await fetch(`${base}/api/github-token`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ token: ghSecret }),
      });
      assert.equal(ghSave.status, 200);
      const ghSaveText = await ghSave.text();
      assert.ok(!ghSaveText.includes(ghSecret));
      assert.equal((JSON.parse(ghSaveText) as { has_github_token: boolean }).has_github_token, true);

      const ghValidate = await fetch(`${base}/api/github-token/validate`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(ghValidate.status, 200);
      assert.equal(((await ghValidate.json()) as { user: string }).user, "octocat");

      const useGhRes = await fetch(`${base}/api/project/env/use-github-token`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(useGhRes.status, 200);
      const useGhText = await useGhRes.text();
      assert.ok(!useGhText.includes(ghSecret));
      assert.ok(useGhText.includes("GITHUB_TOKEN"));

      const ghRemove = await fetch(`${base}/api/github-token/remove`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(ghRemove.status, 200);
      assert.equal(((await ghRemove.json()) as { has_github_token: boolean }).has_github_token, false);

      // Health check passes on clean static project
      const checkRes = await fetch(`${base}/api/project/check`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(checkRes.status, 200);
      const checkBody = (await checkRes.json()) as { ok: boolean };
      assert.equal(checkBody.ok, true);

      // Chat reset endpoint works
      const resetRes = await fetch(`${base}/api/chat/reset`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(resetRes.status, 200);
      assert.equal(((await resetRes.json()) as { ok: boolean }).ok, true);

      // Undo returns 400 when no checkpoints exist
      const undoRes = await fetch(`${base}/api/project/undo`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(undoRes.status, 400);

      // Code editor file CRUD endpoints
      const writeRes = await fetch(`${base}/api/project/file`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "app.js", content: "console.log('edited');" }),
      });
      assert.equal(writeRes.status, 200);

      const folderRes = await fetch(`${base}/api/project/folder`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "styles" }),
      });
      assert.equal(folderRes.status, 200);

      const renameRes = await fetch(`${base}/api/project/file/rename`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ oldPath: "app.js", newPath: "main.js" }),
      });
      assert.equal(renameRes.status, 200);

      const readRes = await fetch(`${base}/api/project/file?path=main.js`, {
        headers: { "X-AA-Key": key },
      });
      assert.equal(readRes.status, 200);
      assert.equal(((await readRes.json()) as { content: string }).content, "console.log('edited');");

      const delRes = await fetch(`${base}/api/project/file/delete`, {
        method: "POST",
        headers: { "X-AA-Key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ path: "main.js" }),
      });
      assert.equal(delRes.status, 200);
    });
  });

  it("rewrites Vite HTML assets, forwards /@vite routes, and streams POST bodies through /preview", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": "frame-ancestors 'none'",
          ETag: '"stale-etag"',
        });
        res.end(
          '<!doctype html><html><head><script type="module" src="/@vite/client"></script></head><body><script type="module" src="/src/main.tsx"></script><form action="/submit"></form></body></html>'
        );
        return;
      }
      if (req.url === "/@vite/client") {
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end("export const vite = true;");
        return;
      }
      if (req.url === "/api/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(Buffer.concat(chunks));
        });
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const upAddr = upstream.address();
    const upPort = typeof upAddr === "object" && upAddr ? upAddr.port : 0;

    const td = fs.mkdtempSync(path.join(os.tmpdir(), "aa-proxy-"));
    const apiKey = "proxy-test-key";
    const service = new AppService(new SettingsStore(undefined, td), new MemorySecretStore(), {
      hfClient: new FakeHFClient(),
      openrouterClient: new FakeOpenRouterClient(),
    });
    // Stub preview target URL directly to our upstream test server
    service.preview.getTargetUrl = () => `http://127.0.0.1:${upPort}`;
    const app = createHttpApp(service, apiKey);

    let proxyServer: http.Server | null = null;
    try {
      await new Promise<void>((resolve) => {
        proxyServer = app.listen(0, "127.0.0.1", () => resolve());
      });
      const pAddr = (proxyServer as http.Server).address();
      const pPort = typeof pAddr === "object" && pAddr ? pAddr.port : 0;
      const base = `http://127.0.0.1:${pPort}`;

      const redirRes = await fetch(`${base}/preview?v=1`, { redirect: "manual" });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get("location"), "/preview/?v=1");

      const htmlRes = await fetch(`${base}/preview/`);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get("x-frame-options"), null);
      assert.equal(htmlRes.headers.get("content-security-policy"), null);
      assert.equal(htmlRes.headers.get("etag"), null);
      assert.match(htmlRes.headers.get("cache-control") || "", /no-store/);
      const html = await htmlRes.text();
      assert.match(html, /src="\/preview\/src\/main\.tsx"/);
      assert.match(html, /action="\/preview\/submit"/);
      assert.ok(!html.includes("/@vite/client"));
      assert.ok(html.includes("serviceWorker.register"));
      assert.ok(html.includes("window.parent===window"));
      assert.ok(html.includes('var p="/preview"'));

      const viteRes = await fetch(`${base}/@vite/client`);
      assert.equal(viteRes.status, 200);
      assert.match(await viteRes.text(), /export const vite = true/);

      const echoRes = await fetch(`${base}/preview/api/echo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hello: "studio", count: 42 }),
      });
      assert.equal(echoRes.status, 200);
      assert.deepEqual(await echoRes.json(), { hello: "studio", count: 42 });
    } finally {
      await new Promise<void>((resolve) =>
        proxyServer ? proxyServer.close(() => resolve()) : resolve()
      );
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      fs.rmSync(td, { recursive: true, force: true });
    }
  });
});
