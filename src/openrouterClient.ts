import { HFClient, HFError, ModelInfo, normalizeTokenInput, ProviderInfo, rankModels } from "./hfClient.js";

export const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
export const FREE_NOTE = "OpenRouter FREE variant (free key needed; daily cap applies)";

function perMillion(perToken: unknown): number | null {
  if (perToken === null || perToken === undefined) return null;
  const n = Number(perToken);
  return Number.isFinite(n) ? Number((n * 1_000_000).toFixed(6)) : null;
}

export function parseOpenRouterPayload(payload: unknown): ModelInfo[] {
  const entries =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? (payload as Record<string, unknown>).data
      : payload;
  if (!Array.isArray(entries)) return [];
  const models: ModelInfo[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const modelId = String(rec.id ?? "");
    if (!modelId.endsWith(":free")) continue;
    const architecture = (rec.architecture && typeof rec.architecture === "object"
      ? rec.architecture
      : {}) as Record<string, unknown>;
    const modality = String(architecture.modality ?? "");
    if (modality && !modality.endsWith("->text")) continue;
    const pricing = (rec.pricing && typeof rec.pricing === "object"
      ? rec.pricing
      : {}) as Record<string, unknown>;
    const params = Array.isArray(rec.supported_parameters) ? rec.supported_parameters : [];
    const supportsTools = params.includes("tools");
    let context: number | null = null;
    if (typeof rec.context_length === "number" && Number.isFinite(rec.context_length)) {
      context = Math.trunc(rec.context_length);
    } else if (rec.context_length !== null && rec.context_length !== undefined) {
      const parsed = Number(rec.context_length);
      if (Number.isFinite(parsed)) context = Math.trunc(parsed);
    }
    const provider = new ProviderInfo({
      provider: "openrouter",
      status: "live",
      context_length: context,
      input_price: perMillion(pricing.prompt) ?? 0.0,
      output_price: perMillion(pricing.completion) ?? 0.0,
      is_free: true,
      supports_tools: supportsTools,
    });
    models.push(
      new ModelInfo({
        id: modelId,
        provider: "openrouter",
        note: FREE_NOTE,
        providers: [provider],
      })
    );
  }
  return models;
}

export class OpenRouterClient extends HFClient {
  constructor(timeoutSec = 30) {
    super(timeoutSec, OPENROUTER_BASE, "OpenRouter");
  }

  override async listModels(): Promise<ModelInfo[]> {
    const payload = await this.requestJson("GET", `${this.base}/models`);
    return rankModels(parseOpenRouterPayload(payload));
  }

  private async isProvisioningKey(token: string): Promise<boolean> {
    try {
      const resp = await fetch(`${this.base}/keys`, {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async validateKey(rawToken: string): Promise<{ label: string }> {
    const token = normalizeTokenInput(rawToken);
    if (/^https?:\/\//i.test(token)) {
      throw new HFError(
        "That looks like a URL rather than an OpenRouter API key. Go to openrouter.ai/settings/keys, create an API key, and paste the sk-or-... value here.",
        401
      );
    }
    if (token.startsWith("hf_")) {
      throw new HFError(
        "That looks like a Hugging Face token (hf_...) — paste it in the Hugging Face token box above instead.",
        401
      );
    }
    let payload: unknown;
    try {
      payload = await this.requestJson("GET", `${this.base}/key`, token);
    } catch (err) {
      if (err instanceof HFError && (err.status === 401 || err.status === 403)) {
        if (await this.isProvisioningKey(token)) {
          throw new HFError(
            "That is an OpenRouter Provisioning (Management) key for /api/v1/keys, which cannot run AI models. Go to openrouter.ai/settings/keys and create a regular API key (sk-or-v1-...) instead.",
            403
          );
        }
      }
      throw err;
    }
    const data =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>).data
        : null;
    if (!data || typeof data !== "object") {
      throw new HFError("OpenRouter returned an unexpected auth response.");
    }
    const label = (data as Record<string, unknown>).label || "your OpenRouter key";
    return { label: String(label) };
  }
}
