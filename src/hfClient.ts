export const ROUTER_BASE = "https://router.huggingface.co/v1";
export const WHOAMI_URL = "https://huggingface.co/api/whoami-v2";

export const STATUS_HINTS: Record<number, string> = {
  401: "Hugging Face rejected the token (401). Create a fine-grained token with the 'Make calls to Inference Providers' permission.",
  402: "Your Hugging Face Free account has no paid inference credits (402). Add a free OpenRouter key in ⚙ Settings to run coding tasks for $0 (no card needed), or add credits at huggingface.co/settings/billing.",
  403: "Forbidden (403). The token may lack the 'Make calls to Inference Providers' permission.",
  404: "Model not found on Inference Providers (404). Pick another model or refresh the list.",
  429: "Rate limited (429). Wait a few seconds and try again, or pick a different model.",
  503: "Model busy or temporarily unavailable (503). Wait a few seconds and retry.",
};

export function normalizeTokenInput(raw: string): string {
  let s = (raw || "").replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(s)) {
    s = s.replace(/^bearer\s+/i, "").trim();
  }
  return s;
}

export function formatHFStatusError(
  status: number,
  detail = "",
  providerLabel = "Hugging Face"
): string {
  const hint = providerLabel === "Hugging Face" ? STATUS_HINTS[status] ?? "" : "";
  if (hint) return hint;
  const cleanDetail = detail.trim().slice(0, 300);
  const base = `${providerLabel} request failed (${status}).`;
  return cleanDetail ? `${base} ${cleanDetail}` : base;
}

export class HFError extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.name = "HFError";
    this.status = status;
  }
}

export interface ProviderInfoData {
  provider: string;
  status: string;
  context_length: number | null;
  input_price: number | null;
  output_price: number | null;
  is_free: boolean;
  supports_tools: boolean;
  throughput: number | null;
  latency_ms: number | null;
}

export class ProviderInfo {
  provider: string;
  status: string;
  context_length: number | null;
  input_price: number | null;
  output_price: number | null;
  is_free: boolean;
  supports_tools: boolean;
  throughput: number | null;
  latency_ms: number | null;

  constructor(init: Partial<ProviderInfoData> & { provider: string }) {
    this.provider = init.provider;
    this.status = init.status ?? "unknown";
    this.context_length = init.context_length ?? null;
    this.input_price = init.input_price ?? null;
    this.output_price = init.output_price ?? null;
    this.is_free = Boolean(init.is_free);
    this.supports_tools = Boolean(init.supports_tools);
    this.throughput = init.throughput ?? null;
    this.latency_ms = init.latency_ms ?? null;
  }

  get live(): boolean {
    return this.status === "live";
  }

  toDict(): ProviderInfoData {
    return {
      provider: this.provider,
      status: this.status,
      context_length: this.context_length,
      input_price: this.input_price,
      output_price: this.output_price,
      is_free: this.is_free,
      supports_tools: this.supports_tools,
      throughput: this.throughput,
      latency_ms: this.latency_ms,
    };
  }
}

export interface ModelInfoDict {
  id: string;
  provider: string;
  opencode_spec: string;
  note: string;
  is_free: boolean;
  supports_tools: boolean;
  context_length: number | null;
  best_input_price: number | null;
  best_output_price: number | null;
  pricing_known: boolean;
  throughput: number | null;
  providers: ProviderInfoData[];
}

export class ModelInfo {
  id: string;
  providers: ProviderInfo[];
  provider: string;
  note: string;

  constructor(init: { id: string; providers?: ProviderInfo[]; provider?: string; note?: string }) {
    this.id = init.id;
    this.providers = init.providers ?? [];
    this.provider = init.provider ?? "huggingface";
    this.note = init.note ?? "";
  }

  get opencode_spec(): string {
    return `${this.provider}/${this.id}`;
  }

  get live_providers(): ProviderInfo[] {
    return this.providers.filter((p) => p.live);
  }

  get is_free(): boolean {
    for (const p of this.live_providers) {
      if (p.is_free) return true;
      if (p.input_price === 0 && p.output_price === 0) return true;
    }
    return false;
  }

  get supports_tools(): boolean {
    const pool = this.live_providers.length ? this.live_providers : this.providers;
    return pool.some((p) => p.supports_tools);
  }

  get context_length(): number | null {
    const vals = this.providers.map((p) => p.context_length).filter((v): v is number => v !== null && v > 0);
    return vals.length ? Math.max(...vals) : null;
  }

  get best_output_price(): number | null {
    const liveVals = this.live_providers
      .map((p) => p.output_price)
      .filter((v): v is number => v !== null);
    const vals = liveVals.length
      ? liveVals
      : this.providers.map((p) => p.output_price).filter((v): v is number => v !== null);
    return vals.length ? Math.min(...vals) : null;
  }

  get best_input_price(): number | null {
    const liveVals = this.live_providers
      .map((p) => p.input_price)
      .filter((v): v is number => v !== null);
    const vals = liveVals.length
      ? liveVals
      : this.providers.map((p) => p.input_price).filter((v): v is number => v !== null);
    return vals.length ? Math.min(...vals) : null;
  }

  get best_throughput(): number | null {
    const vals = this.live_providers.map((p) => p.throughput).filter((v): v is number => v !== null && v > 0);
    return vals.length ? Math.max(...vals) : null;
  }

  get pricing_known(): boolean {
    return this.best_input_price !== null || this.best_output_price !== null;
  }

  toDict(): ModelInfoDict {
    return {
      id: this.id,
      provider: this.provider,
      opencode_spec: this.opencode_spec,
      note: this.note,
      is_free: this.is_free,
      supports_tools: this.supports_tools,
      context_length: this.context_length,
      best_input_price: this.best_input_price,
      best_output_price: this.best_output_price,
      pricing_known: this.pricing_known,
      throughput: this.best_throughput,
      providers: this.providers.map((p) => p.toDict()),
    };
  }
}

function asInt(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function asFloat(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function parseModelsPayload(payload: unknown): ModelInfo[] {
  const entries =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).data
      : payload;
  if (!Array.isArray(entries)) return [];
  const models: ModelInfo[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || !entry.id) continue;
    const rec = entry as Record<string, unknown>;
    const providers: ProviderInfo[] = [];
    const rawProviders = Array.isArray(rec.providers) ? rec.providers : [];
    for (const raw of rawProviders) {
      if (!raw || typeof raw !== "object" || !raw.provider) continue;
      const p = raw as Record<string, unknown>;
      const pricing = (p.pricing && typeof p.pricing === "object" ? p.pricing : {}) as Record<string, unknown>;
      providers.push(
        new ProviderInfo({
          provider: String(p.provider),
          status: String(p.status ?? "unknown"),
          context_length: asInt(p.context_length),
          input_price: asFloat(pricing.input),
          output_price: asFloat(pricing.output),
          is_free: Boolean(p.is_free),
          supports_tools: Boolean(p.supports_tools),
          throughput: asFloat(p.throughput),
          latency_ms: asFloat(p.first_token_latency_ms),
        })
      );
    }
    models.push(new ModelInfo({ id: String(rec.id), providers }));
  }
  return models;
}

export function rankModels(models: ModelInfo[]): ModelInfo[] {
  return [...models].sort((a, b) => {
    const freeDiff = (a.is_free ? 0 : 1) - (b.is_free ? 0 : 1);
    if (freeDiff !== 0) return freeDiff;
    const toolDiff = (a.supports_tools ? 0 : 1) - (b.supports_tools ? 0 : 1);
    if (toolDiff !== 0) return toolDiff;
    const aPrice = a.best_output_price ?? Number.POSITIVE_INFINITY;
    const bPrice = b.best_output_price ?? Number.POSITIVE_INFINITY;
    if (aPrice !== bPrice) return aPrice - bPrice;
    const aTp = a.best_throughput ?? 0;
    const bTp = b.best_throughput ?? 0;
    if (aTp !== bTp) return bTp - aTp;
    return a.id.toLowerCase().localeCompare(b.id.toLowerCase());
  });
}

export class ChatResult {
  text: string;
  model: string;
  latency_ms: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;

  constructor(init: {
    text: string;
    model: string;
    latency_ms: number;
    prompt_tokens?: number | null;
    completion_tokens?: number | null;
  }) {
    this.text = init.text;
    this.model = init.model;
    this.latency_ms = init.latency_ms;
    this.prompt_tokens = init.prompt_tokens ?? null;
    this.completion_tokens = init.completion_tokens ?? null;
  }

  approxCostUsd(model: ModelInfo | null): number | null {
    if (!model || this.prompt_tokens === null || this.completion_tokens === null) return null;
    const i = model.best_input_price ?? 0;
    const o = model.best_output_price ?? 0;
    return Number((((this.prompt_tokens * i + this.completion_tokens * o) / 1_000_000)).toFixed(6));
  }
}

function extractMessageText(payload: unknown): string {
  try {
    const p = payload as { choices: Array<{ message: { content: unknown } }> };
    const content = p.choices[0].message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((item) => {
          if (item && typeof item === "object" && "text" in item && item.text) {
            return String((item as { text: unknown }).text);
          }
          if (typeof item === "string") return item;
          return "";
        })
        .join("");
    }
    return String(content ?? "");
  } catch {
    throw new HFError("The model returned an unexpected response shape.");
  }
}

export class HFClient {
  protected readonly timeoutMs: number;
  protected readonly base: string;
  protected readonly providerLabel: string;

  constructor(timeoutSec = 30, routerBase = ROUTER_BASE, providerLabel = "Hugging Face") {
    this.timeoutMs = timeoutSec * 1000;
    this.base = routerBase.replace(/\/+$/, "");
    this.providerLabel = providerLabel;
  }

  protected async requestJson(
    method: string,
    url: string,
    token?: string | null,
    body?: Record<string, unknown>,
    timeoutMs?: number,
    extraHeaders?: Record<string, string>
  ): Promise<unknown> {
    const headers: Record<string, string> = { Accept: "application/json", ...extraHeaders };
    let serialized: string | undefined;
    if (body !== undefined) {
      serialized = JSON.stringify(body);
      headers["Content-Type"] = "application/json";
    }
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }

    let resp: Response;
    try {
      resp = await fetch(url, {
        method,
        headers,
        body: serialized,
        signal: AbortSignal.timeout(timeoutMs ?? this.timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "NetworkError";
      throw new HFError(
        `Could not reach ${this.providerLabel} (${name}). Check your internet connection and try again.`
      );
    }

    const rawText = await resp.text();
    if (!resp.ok) {
      const msg = formatHFStatusError(resp.status, rawText, this.providerLabel);
      throw new HFError(msg, resp.status);
    }

    try {
      return JSON.parse(rawText);
    } catch {
      throw new HFError(`${this.providerLabel} returned an unreadable response.`);
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const payload = await this.requestJson("GET", `${this.base}/models`);
    const models = parseModelsPayload(payload);
    if (!models.length) {
      throw new HFError("Hugging Face returned an empty model list.");
    }
    return rankModels(models);
  }

  private async probeInferenceRouter(token: string): Promise<{ ok: boolean; warning?: string }> {
    try {
      const resp = await fetch(`${this.base}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: "Qwen/Qwen2.5-Coder-32B-Instruct",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 1,
        }),
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 15_000)),
      });
      if (resp.status === 401 || resp.status === 403) {
        return { ok: false };
      }
      if (resp.status === 402) {
        return {
          ok: true,
          warning:
            "Hugging Face token accepted, but your account currently has no Inference Providers credit (402). Add credits at huggingface.co/settings/billing or add a free OpenRouter key below.",
        };
      }
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async validateToken(rawToken: string): Promise<{ name: string; warning?: string }> {
    const token = normalizeTokenInput(rawToken);
    if (/^https?:\/\//i.test(token)) {
      throw new HFError(
        "That looks like a URL rather than a Hugging Face token. Copy your secret token starting with hf_... from huggingface.co/settings/tokens.",
        401
      );
    }
    if (token.startsWith("sk-or-")) {
      throw new HFError(
        "That looks like an OpenRouter key (sk-or-...) — paste it in the OpenRouter API key box below instead.",
        401
      );
    }
    let payload: unknown;
    try {
      payload = await this.requestJson("GET", WHOAMI_URL, token);
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        const probe = await this.probeInferenceRouter(token);
        if (probe.ok) {
          return probe.warning
            ? { name: "your Hugging Face account", warning: probe.warning }
            : { name: "your Hugging Face account" };
        }
      }
      throw err;
    }
    if (!payload || typeof payload !== "object") {
      throw new HFError("Hugging Face returned an unreadable response.");
    }
    const rec = payload as Record<string, unknown>;
    const name = String(rec.fullname || rec.name || "your account");
    let warning: string | undefined;

    const auth = rec.auth && typeof rec.auth === "object" ? (rec.auth as Record<string, unknown>) : null;
    const accessToken =
      auth?.accessToken && typeof auth.accessToken === "object"
        ? (auth.accessToken as Record<string, unknown>)
        : null;
    if (accessToken) {
      const role = String(accessToken.role || "").toLowerCase();
      if (role === "read") {
        warning =
          `Token belongs to ${name}, but it is a Read-only token — Hugging Face Inference Providers requires a Fine-grained token with "Make calls to Inference Providers" enabled.`;
      } else if (role === "finegrained") {
        const fg =
          accessToken.fineGrained && typeof accessToken.fineGrained === "object"
            ? (accessToken.fineGrained as Record<string, unknown>)
            : null;
        if (fg) {
          const globalPerms = Array.isArray(fg.global) ? fg.global.map(String) : [];
          const scoped = Array.isArray(fg.scoped) ? fg.scoped : [];
          const scopedPerms = scoped.flatMap((s) =>
            s && typeof s === "object" && Array.isArray((s as Record<string, unknown>).permissions)
              ? ((s as Record<string, unknown>).permissions as unknown[]).map(String)
              : []
          );
          const allPerms = new Set([...globalPerms, ...scopedPerms]);
          if (
            allPerms.size > 0 &&
            !allPerms.has("inference.serverless.write") &&
            !allPerms.has("inference.endpoints.write")
          ) {
            warning =
              `Token belongs to ${name}, but it is missing the "Make calls to Inference Providers" permission — enable it on huggingface.co/settings/tokens or inference calls will return 403.`;
          }
        }
      }
    }

    return warning ? { name, warning } : { name };
  }

  async chatCompletion(
    token: string,
    modelId: string,
    messages: Array<{ role: string; content: string }>,
    maxTokens = 800,
    temperature = 0.2,
    timeoutSec = 120,
    billToOrg = ""
  ): Promise<ChatResult> {
    const body = {
      model: modelId,
      messages,
      max_tokens: maxTokens,
      temperature,
      stream: false,
    };
    const started = Date.now();
    const extraHeaders = billToOrg ? { "X-HF-Bill-To": billToOrg } : undefined;
    const payload = await this.requestJson(
      "POST",
      `${this.base}/chat/completions`,
      normalizeTokenInput(token),
      body,
      timeoutSec * 1000,
      extraHeaders
    );
    const latencyMs = Date.now() - started;
    const text = extractMessageText(payload);
    const usage =
      payload && typeof payload === "object" && "usage" in payload
        ? ((payload as Record<string, unknown>).usage as Record<string, unknown> | undefined)
        : undefined;
    return new ChatResult({
      text,
      model: modelId,
      latency_ms: latencyMs,
      prompt_tokens: asInt(usage?.prompt_tokens),
      completion_tokens: asInt(usage?.completion_tokens),
    });
  }
}
