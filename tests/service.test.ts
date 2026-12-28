import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { validatePublicFetchUrl } from "../src/builtinAgent.js";
import { GitHubClient } from "../src/githubClient.js";
import { HFClient, HFError, ModelInfo, normalizeTokenInput, ProviderInfo } from "../src/hfClient.js";
import { OpenRouterClient } from "../src/openrouterClient.js";
import { loadProjectEnv } from "../src/projectEnv.js";
import { MemorySecretStore } from "../src/secretStore.js";
import { AppService, ServiceError } from "../src/service.js";
import { SettingsStore } from "../src/settings.js";
import {
  createFakeOpenCodeRunner,
  FakeGitHubClient,
  FakeHFClient,
  FakeOpenRouterClient,
  makeError,
  RecordedRun,
} from "./fakeDoubles.js";

const RUN_LINES = [
  JSON.stringify({ type: "step_start", sessionID: "ses_42", part: { type: "step-start" } }),
  JSON.stringify({
    type: "tool_use",
    part: {
      type: "tool",
      tool: "read",
      callID: "c1",
      state: { status: "completed", input: { filePath: "main.py" } },
    },
  }),
  JSON.stringify({ type: "text", part: { type: "text", text: "Hello world" } }),
];

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-svc-"));
  return Promise.resolve(fn(dir)).finally(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return pred();
}

function makeService(
  td: string,
  opts: {
    hf?: FakeHFClient;
    or?: FakeOpenRouterClient;
    gh?: FakeGitHubClient;
    runScript?: Array<{ lines: string[]; returncode: number }>;
  } = {}
): { service: AppService; recordedRuns: RecordedRun[]; project: string } {
  const project = path.join(td, "project");
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "main.py"), "print('hi')\n", "utf-8");

  const exe = path.join(td, "opencode");
  fs.writeFileSync(exe, "#!/bin/sh\n", "utf-8");

  const dataDir = path.join(td, "oc-data");
  const configDir = path.join(td, "oc-cfg");
  const { runner, recordedRuns } = createFakeOpenCodeRunner(
    opts.runScript ?? [{ lines: RUN_LINES, returncode: 0 }],
    dataDir,
    configDir
  );

  const service = new AppService(new SettingsStore(undefined, td), new MemorySecretStore(), {
    hfClient: opts.hf ?? new FakeHFClient(),
    openrouterClient: opts.or ?? new FakeOpenRouterClient(),
    githubClient: opts.gh ?? new FakeGitHubClient(),
    runner,
  });
  service.detectOpencode(exe, true);
  return { service, recordedRuns, project };
}

describe("AppService tokens and redaction", () => {
  it("never exposes saved tokens in status or poll responses", async () => {
    await withTempDir(async (td) => {
      const { service } = makeService(td);
      const res = await service.saveToken("hf_super_secret_value_12345");
      assert.equal(res.verified, true);
      const orRes = await service.saveOpenRouterToken("sk-or-v1-secret_987654321");
      assert.equal(orRes.verified, true);

      const statusStr = JSON.stringify(service.getStatus());
      const pollStr = JSON.stringify(service.poll());
      assert.ok(!statusStr.includes("hf_super_secret_value_12345"));
      assert.ok(!statusStr.includes("sk-or-v1-secret_987654321"));
      assert.ok(!pollStr.includes("hf_super_secret_value_12345"));
      assert.ok(!pollStr.includes("sk-or-v1-secret_987654321"));
    });
  });

  it("rejects invalid OpenRouter key without saving", async () => {
    await withTempDir(async (td) => {
      const { service } = makeService(td, {
        or: new FakeOpenRouterClient({ validateError: makeError("bad key", 401) }),
      });
      await assert.rejects(() => service.saveOpenRouterToken("sk-or-bad"), ServiceError);
      assert.equal(service.getStatus().has_openrouter_token, false);
    });
  });
});

describe("AppService models and Auto FREE mode", () => {
  it("lists built-in opencode free models first and defaults to auto/free", async () => {
    await withTempDir(async (td) => {
      const { service } = makeService(td);
      const data = await service.listModels();
      assert.equal(data.source, "live");
      assert.equal(service.getStatus().settings.hf_model, "auto/free");
      assert.equal(data.models[0].provider, "opencode");
      assert.equal(data.models[0].is_free, true);
      assert.equal(data.models[0].opencode_spec, "opencode/big-pickle");
    });
  });

  it("falls back to offline model list when HF is unreachable", async () => {
    await withTempDir(async (td) => {
      const { service } = makeService(td, {
        hf: new FakeHFClient({ listError: makeError("Could not reach Hugging Face") }),
      });
      const data = await service.listModels();
      assert.equal(data.source, "fallback");
      assert.equal(service.getStatus().settings.hf_model, "auto/free");
      assert.ok(data.models.some((m) => m.id === "Qwen/Qwen2.5-Coder-32B-Instruct"));
    });
  });

  it("resolveAutoModel prefers opencode free without tokens and uses OpenRouter when key is saved", async () => {
    await withTempDir(async (td) => {
      const { service } = makeService(td);
      const list = await service.listModels();
      const first = await service.resolveAutoModel();
      assert.ok(first);
      assert.equal(first.provider, "opencode");
      assert.equal(first.is_free, true);

      const excluded = new Set(
        list.models.filter((m) => m.provider === "opencode").map((m) => m.opencode_spec)
      );
      assert.equal(await service.resolveAutoModel(excluded), null);

      await service.saveOpenRouterToken("sk-or-test-key");
      const withOr = await service.resolveAutoModel(excluded);
      assert.ok(withOr);
      assert.equal(withOr.provider, "openrouter");
    });
  });

  it("auto mode fails over to the next free model on failure", async () => {
    await withTempDir(async (td) => {
      const errLines = [JSON.stringify({ type: "error", error: { data: { message: "429 rate limit" } } })];
      const { service, recordedRuns, project } = makeService(td, {
        runScript: [
          { lines: errLines, returncode: 1 },
          { lines: RUN_LINES, returncode: 0 },
        ],
      });
      await service.listModels();
      service.selectProject(project);
      await service.startTask("Fix the bug");

      const done = await waitUntil(() => !service.poll().running);
      assert.equal(done, true);
      assert.equal(recordedRuns.length, 2);
      assert.ok(recordedRuns[0].cmd.includes("opencode/big-pickle"));
      assert.ok(recordedRuns[1].cmd.includes("opencode/deepseek-v4.1-flash-free"));

      const poll = service.poll();
      assert.equal(poll.last_run?.attempts, 2);
      assert.deepEqual(
        poll.messages.filter((m) => m.role === "assistant").map((m) => m.text),
        ["Hello world"]
      );
      const activityText = poll.activity.map((a) => a.text).join(" ");
      assert.ok(activityText.includes("Auto FREE mode"));
      assert.ok(activityText.includes("switching to FREE model"));
    });
  });

  it("explicit model selection does not auto-failover", async () => {
    await withTempDir(async (td) => {
      const errLines = [JSON.stringify({ type: "error", error: { data: { message: "503 unavailable" } } })];
      const { service, recordedRuns, project } = makeService(td, {
        runScript: [
          { lines: errLines, returncode: 1 },
          { lines: RUN_LINES, returncode: 0 },
        ],
      });
      await service.listModels();
      service.selectModel("opencode/big-pickle");
      service.selectProject(project);
      await service.startTask("Fix the bug");

      const done = await waitUntil(() => !service.poll().running);
      assert.equal(done, true);
      assert.equal(recordedRuns.length, 1);
    });
  });

  it("guides to Settings when OpenCode is missing with no key and falls back to built-in AI builder when a key is saved", async () => {
    await withTempDir(async (td) => {
      const { service, project } = makeService(td);
      service.detectOpencode(path.join(td, "missing-opencode"), true);
      await service.listModels();
      service.selectModel("opencode/big-pickle");
      service.selectProject(project);

      await assert.rejects(
        () => service.startTask("Add a dark mode toggle"),
        (err: unknown) =>
          err instanceof ServiceError &&
          /OpenCode isn't installed/i.test(err.message) &&
          /OpenRouter/i.test(err.message) &&
          /Settings/i.test(err.message)
      );

      await service.saveOpenRouterToken("sk-or-test-fallback-key");
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "Done via built-in AI builder." } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch;

      try {
        await service.startTask("Add a dark mode toggle");
        const done = await waitUntil(() => !service.poll().running);
        assert.equal(done, true);
        const activityText = service.poll().activity.map((a) => a.text).join(" ");
        assert.ok(
          activityText.includes("OpenCode isn't installed here — running with the built-in AI builder"),
          `Expected fallback activity log, got: ${activityText}`
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("remembers HF 402 out-of-credit state, stops retrying paid HF models, and fails over to free OpenRouter models", async () => {
    const paidOnlyHf = new FakeHFClient({
      models: [
        new ModelInfo({
          id: "Qwen/Qwen3-Coder-30B-A3B-Instruct",
          providers: [
            new ProviderInfo({
              provider: "nscale",
              status: "live",
              input_price: 0.07,
              output_price: 0.07,
              is_free: false,
              supports_tools: true,
            }),
          ],
        }),
      ],
    });

    await withTempDir(async (td) => {
      const { service, project } = makeService(td, { hf: paidOnlyHf });
      service.detectOpencode(path.join(td, "missing-opencode"), true);
      await service.listModels();
      await service.saveToken("hf_free_no_credit_token");
      service.selectModel("opencode/deepseek-v4.1-flash-free");
      service.selectProject(project);

      // 1) Selecting a FREE opencode/* model must NEVER silently charge a paid HF model.
      await assert.rejects(
        () => service.startTask("Build a counter app"),
        (err: unknown) =>
          err instanceof ServiceError &&
          /0 FREE/i.test(err.message) &&
          /OpenRouter/i.test(err.message)
      );

      // 2) Explicitly selecting a paid HF model that returns 402 sets hfOutOfCredit and gives clear OpenRouter guidance.
      service.selectModel("huggingface/Qwen/Qwen3-Coder-30B-A3B-Instruct");
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response('{"error":"No credits"}', {
          status: 402,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      try {
        await service.startTask("Build a counter app");
        const done = await waitUntil(() => !service.poll().running);
        assert.equal(done, true);
        const lastMsg = service.poll().messages.filter((m) => m.role === "assistant").at(-1);
        assert.ok(lastMsg?.error);
        assert.match(lastMsg?.text || "", /OpenRouter/i);
        assert.match(lastMsg?.text || "", /402/);

        // After 402, resolveAutoModel skips paid HF models even when allowPaidHfFallback is true.
        assert.equal(await service.resolveAutoModel(new Set(), false, true), null);
      } finally {
        globalThis.fetch = origFetch;
      }

      // 3) Once user saves a free OpenRouter key, picking an opencode/* model seamlessly runs on OpenRouter :free.
      service.selectModel("opencode/deepseek-v4.1-flash-free");
      await service.saveOpenRouterToken("sk-or-free-key-after-402");
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "Built with OpenRouter free!" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch;

      try {
        await service.startTask("Build a counter app now");
        const done2 = await waitUntil(() => !service.poll().running);
        assert.equal(done2, true);
        const lastMsg2 = service.poll().messages.filter((m) => m.role === "assistant").at(-1);
        assert.equal(lastMsg2?.error, false);
        assert.match(lastMsg2?.text || "", /Built with OpenRouter free!/);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("blocks host-IDE escape commands in runBuiltinAgent and reports honestly when 0 files change", async () => {
    await withTempDir(async (td) => {
      const { runBuiltinAgent } = await import("../src/builtinAgent.js");
      const seenToolResults: string[] = [];
      let callCount = 0;
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        callCount += 1;
        if (init?.body) {
          const parsed = JSON.parse(String(init.body)) as {
            messages: Array<{ role: string; content: string }>;
          };
          for (const m of parsed.messages) {
            if (m.role === "tool") seenToolResults.push(m.content);
          }
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: `call_${callCount}`,
                      type: "function",
                      function: {
                        name: "run_command",
                        arguments: JSON.stringify({ command: "cat /app/applet/server.ts" }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      try {
        const reply = await runBuiltinAgent({
          provider: "openrouter",
          token: "sk-or-test-key",
          modelId: "test/free",
          projectDir: td,
          prompt: "Build a blog",
          agent: "build",
          onEvent: () => {},
        });
        assert.ok(seenToolResults.some((r) => /Blocked: stay inside the user's active app folder/i.test(r)));
        assert.match(reply, /ran out of steps before changing any files/i);
        assert.ok(!/Finished updating your app/i.test(reply));
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });
});

describe("Non-coder workflow: checkpoints, undo, chat reset, and new app templates", () => {
  it("captures pre-build checkpoint and restores files on undoLastChange", async () => {
    await withTempDir(async (td) => {
      const { service, project } = makeService(td);
      fs.writeFileSync(path.join(project, "index.html"), "<h1>Original</h1>", "utf-8");
      await service.listModels();
      service.selectProject(project);

      assert.equal(service.getStatus().can_undo, false);
      await service.startTask("Update the heading", "build");
      const done = await waitUntil(() => !service.poll().running);
      assert.equal(done, true);
      assert.equal(service.getStatus().can_undo, true);

      // Simulate edits made by AI
      fs.writeFileSync(path.join(project, "index.html"), "<h1>Broken Edit</h1>", "utf-8");
      fs.writeFileSync(path.join(project, "extra.js"), "console.log(1);", "utf-8");

      const undoRes = service.undoLastChange();
      assert.equal(undoRes.ok, true);
      assert.equal(undoRes.can_undo, false);
      assert.equal(fs.readFileSync(path.join(project, "index.html"), "utf-8"), "<h1>Original</h1>");
      assert.equal(fs.existsSync(path.join(project, "extra.js")), false);
    });
  });

  it("resets chat messages cleanly via resetChat", async () => {
    await withTempDir(async (td) => {
      const { service, project } = makeService(td);
      await service.listModels();
      service.selectProject(project);
      await service.startTask("Say hello", "plan");
      await waitUntil(() => !service.poll().running);
      assert.ok(service.poll().messages.length > 0);

      const res = service.resetChat();
      assert.equal(res.ok, true);
      assert.deepEqual(service.poll().messages, []);
    });
  });

  it("creates starter webapp template and cleans up cleanly", async () => {
    await withTempDir(async (td) => {
      const { service } = makeService(td);
      const uniqueName = `test-starter-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const res = service.createNewProject(uniqueName, "webapp");
      try {
        assert.equal(res.ok, true);
        assert.ok(fs.existsSync(path.join(res.project_dir, "index.html")));
        assert.ok(fs.existsSync(path.join(res.project_dir, "style.css")));
        assert.ok(fs.existsSync(path.join(res.project_dir, "app.js")));
        const check = service.checkProject();
        assert.equal(check.ok, true);
      } finally {
        fs.rmSync(res.project_dir, { recursive: true, force: true });
      }
    });
  });

  it("validates GitHub clone URLs, public fetch URLs, and saves .env keys safely", async () => {
    await withTempDir(async (td) => {
      const { service, project } = makeService(td);
      fs.mkdirSync(path.join(project, ".git"), { recursive: true });
      service.selectProject(project);

      const saved = service.saveProjectEnv([{ key: "MY_API_KEY", value: "secret_abc_12345" }]);
      assert.equal(saved.vars[0].key, "MY_API_KEY");
      assert.equal(saved.vars[0].masked, "••••2345");
      assert.equal(loadProjectEnv(project).MY_API_KEY, "secret_abc_12345");
      assert.match(fs.readFileSync(path.join(project, ".gitignore"), "utf-8"), /\.env/);

      await assert.rejects(() => service.cloneGithubRepo("file:///etc/passwd"), ServiceError);
      await assert.rejects(() => service.cloneGithubRepo("--upload-pack=bad"), ServiceError);

      assert.equal(
        validatePublicFetchUrl("https://api.github.com/repos/octocat/Hello-World").hostname,
        "api.github.com"
      );
      assert.throws(() => validatePublicFetchUrl("http://127.0.0.1:3000/api/status"));
      assert.throws(() => validatePublicFetchUrl("http://169.254.169.254/latest/meta-data"));
    });
  });

  it("normalizes Bearer/quoted HF tokens and uses HF coding models when Auto sees 0 free HF models", async () => {
    assert.equal(normalizeTokenInput('  "Bearer hf_abc_123" '), "hf_abc_123");
    assert.equal(normalizeTokenInput("bearer hf_xyz"), "hf_xyz");

    const paidOnlyHf = new FakeHFClient({
      models: [
        new ModelInfo({
          id: "Qwen/Qwen2.5-Coder-32B-Instruct",
          providers: [
            new ProviderInfo({
              provider: "nscale",
              status: "live",
              input_price: 0.07,
              output_price: 0.07,
              is_free: false,
              supports_tools: true,
            }),
          ],
        }),
      ],
    });

    await withTempDir(async (td) => {
      const { service, project } = makeService(td, { hf: paidOnlyHf });
      await service.listModels();
      service.selectProject(project);

      // With opencode excluded and NO HF token saved, resolveAutoModel returns null
      assert.equal(await service.resolveAutoModel(new Set(), false), null);

      // Once user saves a Hugging Face token (even with leading "Bearer "), Auto resolves to HF coder model
      await service.saveToken("Bearer hf_paid_credit_token_9876");
      const picked = await service.resolveAutoModel(new Set(), false);
      assert.ok(picked);
      assert.equal(picked.opencode_spec, "huggingface/Qwen/Qwen2.5-Coder-32B-Instruct");

      // User can copy saved HF token into project .env without exposing it
      const copied = service.applySavedHfTokenToProjectEnv();
      assert.equal(copied.ok, true);
      assert.equal(copied.vars[0].key, "HF_TOKEN");
      assert.ok(!JSON.stringify(copied).includes("hf_paid_credit_token_9876"));
      assert.equal(loadProjectEnv(project).HF_TOKEN, "hf_paid_credit_token_9876");
    });
  });

  it("warns when Hugging Face token is read-only or lacks inference permission", async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            name: "alice",
            auth: { accessToken: { role: "read" } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch;

      const client = new HFClient(5);
      const res = await client.validateToken("hf_readonly_123");
      assert.equal(res.name, "alice");
      assert.match(res.warning || "", /Read-only/i);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("accepts fine-grained HF inference token even when whoami-v2 returns 401 and detects OpenRouter URL/provisioning keys", async () => {
    const origFetch = globalThis.fetch;
    try {
      // Case 1: scoped inference token fails whoami-v2 (401) but passes router.huggingface.co
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.includes("whoami-v2")) {
          return new Response('{"error":"Invalid username or password."}', { status: 401 });
        }
        return new Response('{"choices":[{"message":{"content":"ok"}}]}', {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      const hfClient = new HFClient(5);
      const okScoped = await hfClient.validateToken("hf_scoped_inference_only");
      assert.equal(okScoped.name, "your Hugging Face account");
      assert.equal(okScoped.warning, undefined);

      // Case 2: OpenRouter provisioning key (passes /keys, fails /key) and URL input give clear errors
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.endsWith("/api/v1/keys")) {
          return new Response('{"data":[]}', { status: 200 });
        }
        return new Response('{"error":{"message":"User not found."}}', { status: 401 });
      }) as typeof fetch;

      const orClient = new OpenRouterClient(5);
      await assert.rejects(() => orClient.validateKey("https://openrouter.ai/api/v1/keys"), (err: unknown) => {
        return err instanceof HFError && /URL rather than an OpenRouter API key/i.test(err.message);
      });
      await assert.rejects(() => orClient.validateKey("sk-or-provisioning-key"), (err: unknown) => {
        return err instanceof HFError && /Provisioning/i.test(err.message);
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("validates, saves, redacts, and exports optional GitHub tokens cleanly", async () => {
    const origFetch = globalThis.fetch;
    try {
      const ghClient = new GitHubClient(5);
      await assert.rejects(() => ghClient.validateToken("https://github.com/settings/tokens"), (err: unknown) => {
        return err instanceof HFError && /URL rather than a GitHub token/i.test(err.message);
      });
      await assert.rejects(() => ghClient.validateToken("hf_wrong_box_12345"), (err: unknown) => {
        return err instanceof HFError && /Hugging Face token/i.test(err.message);
      });

      // Classic token missing 'repo' scope produces a clear warning
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ login: "devuser", name: "Dev User" }), {
          status: 200,
          headers: { "Content-Type": "application/json", "X-OAuth-Scopes": "read:user" },
        })) as typeof fetch;
      const missingRepo = await ghClient.validateToken("ghp_no_repo_scope_12345");
      assert.equal(missingRepo.login, "devuser");
      assert.match(missingRepo.warning || "", /missing the 'repo' scope/i);

      // Fine-grained PAT whose /user fails 403 but /user/repos returns 200 succeeds
      globalThis.fetch = (async (input: string | URL | Request) => {
        const u = String(input);
        if (u.endsWith("/user")) {
          return new Response('{"message":"Resource not accessible"}', { status: 403 });
        }
        return new Response("[]", { status: 200 });
      }) as typeof fetch;
      const fgOk = await ghClient.validateToken("github_pat_scoped_repo_only_123");
      assert.equal(fgOk.warning, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }

    await withTempDir(async (td) => {
      const { service, project } = makeService(td);
      service.selectProject(project);
      const res = await service.saveGithubToken("Bearer ghp_private_repo_secret_7777");
      assert.equal(res.verified, true);
      assert.equal(res.user, "octocat");
      assert.equal(service.getStatus().has_github_token, true);
      assert.ok(!JSON.stringify(service.getStatus()).includes("ghp_private_repo_secret_7777"));
      assert.ok(!JSON.stringify(service.poll()).includes("ghp_private_repo_secret_7777"));

      const copied = service.applySavedGithubTokenToProjectEnv();
      assert.equal(copied.ok, true);
      assert.ok(!JSON.stringify(copied).includes("ghp_private_repo_secret_7777"));
      assert.equal(loadProjectEnv(project).GITHUB_TOKEN, "ghp_private_repo_secret_7777");

      const removed = service.removeGithubToken();
      assert.equal(removed.has_github_token, false);
    });
  });
});

