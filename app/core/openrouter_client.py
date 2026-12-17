"""OpenRouter client — access to its genuinely-free model variants.

OpenRouter (https://openrouter.ai) hosts hundreds of models behind one
API key. Models whose id ends in ``:free`` are priced $0, need **no credit
purchase**, and are rate-limited (20 req/min, 50/day on a free account;
more after a one-time top-up). A free account/key can be created with no
payment card. That makes OpenRouter the largest pool of *actually free*
coding models available to this app without a subscription.

Endpoints (OpenAI-compatible, same shape as the HF router):
* ``GET  https://openrouter.ai/api/v1/models`` — public catalogue.
* ``POST https://openrouter.ai/api/v1/chat/completions`` — chat (reused
  from HFClient: same request/response shapes).
* ``GET  https://openrouter.ai/api/v1/auth/key`` — validates a key.

OpenCode also supports OpenRouter natively (provider ``openrouter``,
``OPENROUTER_API_KEY`` env / auth.json), which is how Continue-in-Chat
runs with these models work.
"""
from __future__ import annotations

from .hf_client import HFClient, HFError, ModelInfo, ProviderInfo, rank_models

OPENROUTER_BASE = "https://openrouter.ai/api/v1"
FREE_NOTE = "OpenRouter FREE variant (free key needed; daily cap applies)"


def _per_million(per_token) -> float | None:
    try:
        return round(float(per_token) * 1_000_000, 6) if per_token is not None else None
    except (TypeError, ValueError):
        return None


def parse_openrouter_payload(payload) -> list[ModelInfo]:
    """Keep only genuinely-free text models (ids ending in ``:free``).

    Some zero-priced models without the suffix still require a funded
    account on OpenRouter, so they are deliberately excluded.
    """
    entries = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(entries, list):
        return []
    models: list[ModelInfo] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        model_id = str(entry.get("id") or "")
        if not model_id.endswith(":free"):
            continue
        architecture = entry.get("architecture") or {}
        modality = str(architecture.get("modality") or "")
        if modality and not modality.endswith("->text"):
            continue  # embeddings / rerankers etc. can't code
        pricing = entry.get("pricing") or {}
        params = entry.get("supported_parameters") or []
        supports_tools = "tools" in params if isinstance(params, list) else False
        context = entry.get("context_length")
        if not isinstance(context, int):
            try:
                context = int(context) if context is not None else None
            except (TypeError, ValueError):
                context = None
        provider = ProviderInfo(
            provider="openrouter",
            status="live",
            context_length=context,
            input_price=_per_million(pricing.get("prompt")) or 0.0,
            output_price=_per_million(pricing.get("completion")) or 0.0,
            is_free=True,
            supports_tools=supports_tools,
        )
        models.append(ModelInfo(
            id=model_id, provider="openrouter", note=FREE_NOTE, providers=[provider],
        ))
    return models


class OpenRouterClient(HFClient):
    def __init__(self, opener=None, timeout: float = 30.0):
        super().__init__(opener=opener, timeout=timeout, router_base=OPENROUTER_BASE)

    def list_models(self) -> list[ModelInfo]:
        """Live free-variant catalogue from OpenRouter."""
        payload = self._request_json("GET", f"{self._base}/models")
        models = parse_openrouter_payload(payload)
        # Tool-capable first, then largest context.
        return rank_models(models)

    def validate_key(self, token: str) -> dict:
        """Return {'label': key label}. Raises HFError when invalid."""
        payload = self._request_json("GET", f"{self._base}/auth/key", token=token)
        data = payload.get("data") if isinstance(payload, dict) else None
        if not isinstance(data, dict):
            raise HFError("OpenRouter returned an unexpected auth response.")
        return {"label": str(data.get("label") or "your OpenRouter key")}
