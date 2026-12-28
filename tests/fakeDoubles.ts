import { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ChatResult, HFClient, HFError, ModelInfo, ProviderInfo } from "../src/hfClient.js";
import { GitHubClient, GitHubValidationResult } from "../src/githubClient.js";
import { OpenCodeRunner, SpawnFn, SpawnSyncFn } from "../src/opencodeRunner.js";
import { OpenRouterClient } from "../src/openrouterClient.js";

export function sampleModels(): ModelInfo[] {
  return [
    new ModelInfo({
      id: "openai/gpt-oss-120b",
      providers: [
        new ProviderInfo({
          provider: "together",
          status: "live",
          context_length: 131072,
          input_price: 0.0,
          output_price: 0.0,
          is_free: true,
          supports_tools: true,
          throughput: 180,
        }),
      ],
    }),
    new ModelInfo({
      id: "Qwen/Qwen2.5-Coder-32B-Instruct",
      providers: [
        new ProviderInfo({
          provider: "nscale",
          status: "live",
          context_length: 32768,
          input_price: 0.07,
          output_price: 0.07,
          is_free: false,
          supports_tools: true,
          throughput: 110,
        }),
      ],
    }),
    new ModelInfo({
      id: "some/chat-model",
      providers: [
        new ProviderInfo({
          provider: "groq",
          status: "live",
          context_length: 8192,
          input_price: 0.0,
          output_price: 0.0,
          is_free: true,
          supports_tools: false,
          throughput: 250,
        }),
      ],
    }),
    new ModelInfo({
      id: "expensive/big-model",
      providers: [
        new ProviderInfo({
          provider: "novita",
          status: "live",
          context_length: 65536,
          input_price: 2.0,
          output_price: 6.0,
          is_free: false,
          supports_tools: true,
          throughput: 50,
        }),
      ],
    }),
  ];
}

export class FakeHFClient extends HFClient {
  private readonly fakeModels: ModelInfo[];
  private readonly listError?: Error;
  private readonly validateError?: Error;
  private readonly chatErrors: Record<string, Error>;
  readonly chatCalls: Array<[string, Array<{ role: string; content: string }>]> = [];

  constructor(opts: {
    models?: ModelInfo[];
    listError?: Error;
    validateError?: Error;
    chatErrors?: Record<string, Error>;
  } = {}) {
    super(5);
    this.fakeModels = opts.models ?? sampleModels();
    this.listError = opts.listError;
    this.validateError = opts.validateError;
    this.chatErrors = opts.chatErrors ?? {};
  }

  override async listModels(): Promise<ModelInfo[]> {
    if (this.listError) throw this.listError;
    return this.fakeModels;
  }

  override async validateToken(_token: string): Promise<{ name: string }> {
    if (this.validateError) throw this.validateError;
    return { name: "Test User" };
  }

  override async chatCompletion(
    _token: string,
    modelId: string,
    messages: Array<{ role: string; content: string }>
  ): Promise<ChatResult> {
    this.chatCalls.push([modelId, messages]);
    if (this.chatErrors[modelId]) throw this.chatErrors[modelId];
    return new ChatResult({
      text: `Reply from ${modelId}`,
      model: modelId,
      latency_ms: 42,
      prompt_tokens: 1000,
      completion_tokens: 500,
    });
  }
}

export class FakeOpenRouterClient extends OpenRouterClient {
  private readonly validateError?: Error;
  readonly chatCalls: Array<[string, Array<{ role: string; content: string }>]> = [];

  constructor(opts: { validateError?: Error } = {}) {
    super(5);
    this.validateError = opts.validateError;
  }

  override async listModels(): Promise<ModelInfo[]> {
    return [
      new ModelInfo({
        id: "z-ai/glm-5.3:free",
        provider: "openrouter",
        note: "OpenRouter FREE variant",
        providers: [
          new ProviderInfo({
            provider: "openrouter",
            status: "live",
            context_length: 1_048_576,
            input_price: 0.0,
            output_price: 0.0,
            is_free: true,
            supports_tools: true,
          }),
        ],
      }),
    ];
  }

  override async validateKey(_token: string): Promise<{ label: string }> {
    if (this.validateError) throw this.validateError;
    return { label: "Free Key" };
  }

  override async chatCompletion(
    _token: string,
    modelId: string,
    messages: Array<{ role: string; content: string }>
  ): Promise<ChatResult> {
    this.chatCalls.push([modelId, messages]);
    return new ChatResult({
      text: `OpenRouter reply from ${modelId}`,
      model: modelId,
      latency_ms: 35,
      prompt_tokens: 100,
      completion_tokens: 50,
    });
  }
}

export class FakeGitHubClient extends GitHubClient {
  private readonly validateError?: Error;

  constructor(opts: { validateError?: Error } = {}) {
    super(5);
    this.validateError = opts.validateError;
  }

  override async validateToken(_token: string): Promise<GitHubValidationResult> {
    if (this.validateError) throw this.validateError;
    return { login: "octocat", name: "The Octocat" };
  }
}

export interface RecordedRun {
  cmd: string[];
  env: NodeJS.ProcessEnv | undefined;
}

export function createFakeChildProcess(
  lines: string[],
  returncode = 0,
  delayMs = 5,
  stayOpen = false
): ChildProcess {
  const ee = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  ee.stdout = stdout;
  ee.stderr = stderr;
  ee.kill = () => {
    stdout.end();
    stderr.end();
    setImmediate(() => ee.emit("close", 143, "SIGTERM"));
    return true;
  };
  setTimeout(() => {
    for (const line of lines) {
      stdout.write(`${line}\n`);
    }
    if (!stayOpen) {
      stdout.end();
      stderr.end();
      ee.emit("close", returncode, null);
    }
  }, delayMs);
  return ee;
}

export function createFakeOpenCodeRunner(
  runScript: Array<{ lines: string[]; returncode: number }>,
  dataDir: string,
  configDir: string
): { runner: OpenCodeRunner; recordedRuns: RecordedRun[] } {
  const recordedRuns: RecordedRun[] = [];
  let idx = 0;

  const spawnSyncFn: SpawnSyncFn = ((_exe: string, args: readonly string[]) => {
    if (args[0] === "--version") {
      return { status: 0, stdout: "2.1.0\n", stderr: "", pid: 1, output: [], signal: null };
    }
    if (args[0] === "run" && args[1] === "--help") {
      return {
        status: 0,
        stdout: "--model --agent --format --session --auto --standalone",
        stderr: "",
        pid: 1,
        output: [],
        signal: null,
      };
    }
    if (args[0] === "debug" && args[1] === "paths") {
      const val = args[2] === "data" ? dataDir : configDir;
      return { status: 0, stdout: `${val}\n`, stderr: "", pid: 1, output: [], signal: null };
    }
    return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null };
  }) as SpawnSyncFn;

  const spawnFn: SpawnFn = ((exe: string, args: readonly string[], options?: { env?: NodeJS.ProcessEnv }) => {
    recordedRuns.push({ cmd: [exe, ...args], env: options?.env });
    const entry = runScript[Math.min(idx, runScript.length - 1)] ?? { lines: [], returncode: 0 };
    idx += 1;
    return createFakeChildProcess(entry.lines, entry.returncode);
  }) as SpawnFn;

  const runner = new OpenCodeRunner({ spawnFn, spawnSyncFn });
  return { runner, recordedRuns };
}

export function makeError(msg: string, status: number | null = null): HFError {
  return new HFError(msg, status);
}
