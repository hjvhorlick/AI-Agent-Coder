import { ModelInfo, ProviderInfo } from "./hfClient.js";

const FALLBACK_IDS: string[] = [
  "Qwen/Qwen2.5-Coder-32B-Instruct",
  "Qwen/Qwen3-Coder-30B-A3B-Instruct",
  "openai/gpt-oss-120b",
  "deepseek-ai/DeepSeek-V3.1",
  "meta-llama/Llama-3.3-70B-Instruct",
  "moonshotai/Kimi-K2-Instruct",
  "google/gemma-3-27b-it",
];

export function fallbackModelIds(): string[] {
  return [...FALLBACK_IDS];
}

const OPENCODE_FREE: Array<[string, number | null]> = [
  ["big-pickle", 200_000],
  ["deepseek-v4.1-flash-free", 200_000],
  ["seaglass-alpha-free", 1_048_576],
  ["iceman-free", 262_144],
  ["tidepool-alpha-free", null],
];

const OPENCODE_FREE_NOTE =
  "OpenCode built-in FREE model (limited time, no key needed). " +
  "Some free models may log prompts — don't send secrets.";

const OPENROUTER_FREE_IDS: Array<[string, number | null]> = [
  ["z-ai/glm-5.3:free", 1_048_576],
  ["nvidia/nemotron-3-ultra-550b-a55b:free", 1_000_000],
  ["nvidia/nemotron-3.5-lightning:free", 1_000_000],
  ["google/gemma-4-26b-a4b-it:free", 262_144],
  ["liquid/lfm-3-1.7b:free", 262_144],
];

const OPENROUTER_FREE_NOTE =
  "OpenRouter FREE variant — needs a free OpenRouter key (no card); " +
  "50 requests/day cap on free accounts.";

export function buildOpenRouterFreeModels(): ModelInfo[] {
  return OPENROUTER_FREE_IDS.map(
    ([modelId, context]) =>
      new ModelInfo({
        id: modelId,
        provider: "openrouter",
        note: OPENROUTER_FREE_NOTE,
        providers: [
          new ProviderInfo({
            provider: "openrouter",
            status: "live",
            context_length: context,
            input_price: 0.0,
            output_price: 0.0,
            is_free: true,
            supports_tools: true,
          }),
        ],
      })
  );
}

export function buildOpencodeFreeModels(): ModelInfo[] {
  return OPENCODE_FREE.map(
    ([modelId, context]) =>
      new ModelInfo({
        id: modelId,
        provider: "opencode",
        note: OPENCODE_FREE_NOTE,
        providers: [
          new ProviderInfo({
            provider: "opencode",
            status: "live",
            context_length: context,
            input_price: 0.0,
            output_price: 0.0,
            is_free: true,
            supports_tools: true,
          }),
        ],
      })
  );
}
