import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { PreviewRunner } from "../src/previewRunner.js";
import { runProjectHealthCheck } from "../src/projectCheck.js";
import { MemorySecretStore } from "../src/secretStore.js";
import { AppService, ServiceError } from "../src/service.js";
import { SettingsStore } from "../src/settings.js";
import {
  createFakeChildProcess,
  createFakeOpenCodeRunner,
  FakeHFClient,
  FakeOpenRouterClient,
} from "./fakeDoubles.js";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-prev-"));
  return Promise.resolve(fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return pred();
}

describe("PreviewRunner", () => {
  it("serves static index.html and stops cleanly", async () => {
    await withTempDir(async (td) => {
      fs.writeFileSync(path.join(td, "index.html"), "<h1>hello preview</h1>", "utf-8");
      const runner = new PreviewRunner();
      const status = await runner.start(td);
      try {
        assert.equal(status.state, "running");
        assert.equal(status.mode, "static");
        assert.equal(status.url, "/preview/");
        const resp = await fetch(runner.getTargetUrl());
        assert.equal(resp.status, 200);
        assert.match(await resp.text(), /hello preview/);
      } finally {
        await runner.stop();
      }
      assert.equal(runner.status().state, "stopped");
    });
  });

  it("returns error when no preview entry exists", async () => {
    await withTempDir(async (td) => {
      const runner = new PreviewRunner();
      const status = await runner.start(td);
      assert.equal(status.state, "error");
      assert.match(status.error, /No preview found/);
    });
  });

  it("parses localhost URL from npm dev script output", async () => {
    await withTempDir(async (td) => {
      fs.writeFileSync(
        path.join(td, "package.json"),
        JSON.stringify({ scripts: { dev: "vite" } }),
        "utf-8"
      );
      const fakeSpawn = (() =>
        createFakeChildProcess(
          ["  VITE ready", "  ➜  Local:   \x1b[32mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m"],
          0,
          10,
          true
        )) as unknown as typeof spawn;
      const runner = new PreviewRunner(fakeSpawn);
      const initial = await runner.start(td);
      assert.equal(initial.mode, "npm:dev");
      const ready = await waitUntil(() => runner.getTargetUrl() === "http://localhost:5173");
      assert.equal(ready, true);
      assert.equal(runner.status().state, "running");
      assert.equal(runner.status().url, "/preview/");
      await runner.stop();
    });
  });

  it("prefers npm dev over static index.html in auto mode, and honors static mode", async () => {
    await withTempDir(async (td) => {
      fs.writeFileSync(path.join(td, "index.html"), "<h1>static</h1>", "utf-8");
      fs.writeFileSync(
        path.join(td, "package.json"),
        JSON.stringify({ scripts: { dev: "vite" } }),
        "utf-8"
      );
      const fakeSpawn = (() =>
        createFakeChildProcess(["Local: http://localhost:5174/"], 0, 10, true)) as unknown as typeof spawn;
      const runner = new PreviewRunner(fakeSpawn);
      const autoSt = await runner.start(td, "auto");
      assert.equal(autoSt.mode, "npm:dev");
      await runner.stop();

      const staticSt = await runner.start(td, "static");
      assert.equal(staticSt.state, "running");
      assert.equal(staticSt.mode, "static");
      await runner.stop();
    });
  });

  it("allocates a real non-zero PORT, ignores :0 URLs, and marks unexpected exits as errors", async () => {
    await withTempDir(async (td) => {
      fs.writeFileSync(
        path.join(td, "package.json"),
        JSON.stringify({ scripts: { dev: "tsx server.ts" } }),
        "utf-8"
      );
      let seenPort = "";
      let procRef: ReturnType<typeof createFakeChildProcess> | null = null;
      const fakeSpawn = ((_cmd: string, _args: string[], opts: { env?: Record<string, string> }) => {
        seenPort = String(opts?.env?.PORT || "");
        procRef = createFakeChildProcess(
          ["listening on http://0.0.0.0:0", "listening on http://0.0.0.0:4567"],
          0,
          10,
          true
        );
        return procRef;
      }) as unknown as typeof spawn;

      const runner = new PreviewRunner(fakeSpawn);
      const st = await runner.start(td, "dev");
      assert.equal(st.mode, "npm:dev");
      assert.ok(Number(seenPort) > 0, `expected non-zero PORT, got ${seenPort}`);

      const ready = await waitUntil(() => runner.getTargetUrl() === "http://127.0.0.1:4567");
      assert.equal(ready, true);
      assert.equal(runner.status().state, "running");

      // Simulate unexpected process exit after startup
      assert.ok(procRef);
      (procRef as ReturnType<typeof createFakeChildProcess>).emit("close", 1);
      assert.equal(runner.status().state, "error");
      assert.match(runner.status().error, /stopped unexpectedly/i);
    });
  });

  it("refuses workspace port 3000 and retries using npm run start with NODE_ENV=production", async () => {
    await withTempDir(async (td) => {
      fs.writeFileSync(
        path.join(td, "package.json"),
        JSON.stringify({
          scripts: {
            dev: "PORT=3000 node server/index.js",
            start: "NODE_ENV=production node server/index.js",
          },
        }),
        "utf-8"
      );
      const calls: Array<{ args: string[]; nodeEnv: string | undefined; port: string }> = [];
      const fakeSpawn = ((
        _cmd: string,
        args: string[],
        opts: { env?: Record<string, string | undefined> }
      ) => {
        const port = String(opts?.env?.PORT || "");
        calls.push({ args, nodeEnv: opts?.env?.NODE_ENV, port });
        if (args[1] === "dev") {
          return createFakeChildProcess(["listening on http://0.0.0.0:3000"], 0, 10, true);
        }
        return createFakeChildProcess([`listening on http://0.0.0.0:${port}`], 0, 10, true);
      }) as unknown as typeof spawn;

      const runner = new PreviewRunner(fakeSpawn);
      runner.setWorkspacePort(3000);
      await runner.start(td, "auto");
      const ready = await waitUntil(() => runner.status().state === "running");
      assert.equal(ready, true);
      assert.equal(calls.length, 2);
      assert.deepEqual(calls[0].args, ["run", "dev"]);
      assert.deepEqual(calls[1].args, ["run", "start"]);
      assert.equal(calls[1].nodeEnv, "production");
      assert.notEqual(calls[1].port, "3000");
      assert.equal(runner.getTargetUrl(), `http://127.0.0.1:${calls[1].port}`);
      await runner.stop();
    });
  });

  it("surfaces a clear error if the retried script still binds workspace port 3000", async () => {
    await withTempDir(async (td) => {
      fs.writeFileSync(
        path.join(td, "package.json"),
        JSON.stringify({ scripts: { dev: "node server.js" } }),
        "utf-8"
      );
      const fakeSpawn = (() =>
        createFakeChildProcess(["listening on http://127.0.0.1:3000"], 0, 10, true)) as unknown as typeof spawn;

      const runner = new PreviewRunner(fakeSpawn);
      runner.setWorkspacePort(3000);
      await runner.start(td, "auto");
      const errored = await waitUntil(() => runner.status().state === "error");
      assert.equal(errored, true);
      assert.equal(runner.getTargetUrl(), "");
      assert.match(runner.status().error, /port 3000/i);
    });
  });
});

describe("Project health checks", () => {
  it("flags missing script refs and JS syntax errors, and passes clean projects", async () => {
    await withTempDir((td) => {
      fs.writeFileSync(
        path.join(td, "index.html"),
        '<html><body><script src="missing.js"></script><script src="bad.js"></script></body></html>',
        "utf-8"
      );
      fs.writeFileSync(path.join(td, "bad.js"), "function broken( {", "utf-8");

      const badRes = runProjectHealthCheck(td);
      assert.equal(badRes.ok, false);
      assert.ok(badRes.errors.some((e) => e.includes("missing.js")));
      assert.ok(badRes.errors.some((e) => e.includes("bad.js")));

      fs.writeFileSync(
        path.join(td, "index.html"),
        '<html><body><script src="good.js"></script></body></html>',
        "utf-8"
      );
      fs.unlinkSync(path.join(td, "bad.js"));
      fs.writeFileSync(path.join(td, "good.js"), "console.log('ok');\n", "utf-8");

      const goodRes = runProjectHealthCheck(td);
      assert.equal(goodRes.ok, true);
      assert.equal(goodRes.errors.length, 0);
    });
  });
});

describe("Project explorer and path-traversal guards", () => {
  function setupService(td: string): AppService {
    const project = path.join(td, "proj");
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.writeFileSync(path.join(project, "src", "main.ts"), "console.log('hi');\n", "utf-8");
    fs.writeFileSync(path.join(project, "index.html"), "<p>home</p>", "utf-8");
    fs.mkdirSync(path.join(project, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(project, "node_modules", "junk.js"), "x", "utf-8");
    fs.writeFileSync(path.join(project, ".env"), "SECRET=1", "utf-8");
    fs.writeFileSync(path.join(project, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    fs.writeFileSync(path.join(td, "outside.txt"), "top secret outside", "utf-8");

    const exe = path.join(td, "opencode");
    fs.writeFileSync(exe, "#!/bin/sh\n", "utf-8");

    const { runner } = createFakeOpenCodeRunner([], td, td);
    const service = new AppService(new SettingsStore(undefined, td), new MemorySecretStore(), {
      hfClient: new FakeHFClient(),
      openrouterClient: new FakeOpenRouterClient(),
      runner,
    });
    service.detectOpencode(exe, true);
    service.selectProject(project);
    return service;
  }

  it("skips node_modules and .env in projectTree", async () => {
    await withTempDir((td) => {
      const service = setupService(td);
      const flat = JSON.stringify(service.projectTree());
      assert.ok(flat.includes("main.ts"));
      assert.ok(flat.includes("index.html"));
      assert.ok(!flat.includes("node_modules"));
      assert.ok(!flat.includes(".env"));
    });
  });

  it("reads project files and blocks path traversal and binary files", async () => {
    await withTempDir((td) => {
      const service = setupService(td);
      const data = service.readProjectFile("src/main.ts");
      assert.equal(data.content, "console.log('hi');\n");

      assert.throws(() => service.readProjectFile("../outside.txt"), ServiceError);
      assert.throws(() => service.readProjectFile("bin.dat"), ServiceError);
    });
  });

  it("writes, creates folders, renames, and deletes files safely while blocking unsafe paths", async () => {
    await withTempDir((td) => {
      const service = setupService(td);
      const created = service.writeProjectFile("components/card.js", "export const x = 1;\n");
      assert.equal(created.ok, true);
      assert.equal(service.readProjectFile("components/card.js").content, "export const x = 1;\n");

      const folder = service.createProjectFolder("assets/img");
      assert.equal(folder.ok, true);

      const renamed = service.renameProjectEntry("components/card.js", "components/panel.js");
      assert.equal(renamed.ok, true);
      assert.equal(service.readProjectFile("components/panel.js").content, "export const x = 1;\n");

      const deleted = service.deleteProjectEntry("components/panel.js");
      assert.equal(deleted.ok, true);
      assert.throws(() => service.readProjectFile("components/panel.js"), ServiceError);

      assert.throws(() => service.writeProjectFile("../escape.js", "bad"), ServiceError);
      assert.throws(() => service.writeProjectFile(".env", "SECRET=nope"), ServiceError);
      assert.throws(() => service.deleteProjectEntry("node_modules/junk.js"), ServiceError);
    });
  });
});
