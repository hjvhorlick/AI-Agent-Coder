"""Hugging Face Inference Providers client (router API).

Endpoints used (https://huggingface.co/docs/inference-providers):

* ``GET  https://router.huggingface.co/v1/models``
  No token required. Returns every chat model served by Inference
  Providers with per-provider status, pricing (USD per million tokens),
  ``is_free`` flags, context length, tool support and throughput.
* ``POST https://router.huggingface.co/v1/chat/completions``
  OpenAI-compatible chat completion. Needs a token with the
  "Make calls to Inference Providers" permission. Hugging Face routes
  the request to a provider and bills at the provider's price (no markup).
* ``GET  https://huggingface.co/api/whoami-v2``
  Validates a token and returns the account's display name.

Only the Python standard library is used, and the HTTP opener is
injectable so the whole client is unit-testable offline.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field

ROUTER_BASE = "https://router.huggingface.co/v1"
WHOAMI_URL = "https://huggingface.co/api/whoami-v2"

# Friendly explanations for the status codes users actually hit.
_STATUS_HINTS: dict[int, str] = {
    401: "Hugging Face rejected the token (401). Create a fine-grained token "
    "with the 'Make calls to Inference Providers' permission.",
    402: "No inference credit available (402). Free accounts have no included "
    "monthly Inference Providers credit — buy credits under Settings → Billing "
    "on huggingface.co, or upgrade to PRO. Models badged FREE need no credit.",
    403: "Forbidden (403). The token may lack the 'Make calls to Inference "
    "Providers' permission.",
    404: "Model not found on Inference Providers (404). Pick another model or refresh the list.",
    429: "Rate limited (429). Wait a few seconds and try again, or pick a different model.",
    503: "Model busy or temporarily unavailable (503). Wait a few seconds and retry.",
}


class HFError(Exception):
    """Hugging Face API failure with a user-friendly message."""

    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.message = message
        self.status = status


@dataclass
class ProviderInfo:
    provider: str
    status: str = "unknown"  # "live" | "error" | ...
    context_length: int | None = None
    input_price: float | None = None  # USD per 1M tokens
    output_price: float | None = None  # USD per 1M tokens
    is_free: bool = False
    supports_tools: bool = False
    throughput: float | None = None  # tokens/sec, measured by HF
    latency_ms: float | None = None  # first-token latency, measured by HF

    @property
    def live(self) -> bool:
        return self.status == "live"

    def to_dict(self) -> dict:
        return {
            "provider": self.provider,
            "status": self.status,
            "context_length": self.context_length,
            "input_price": self.input_price,
            "output_price": self.output_price,
            "is_free": self.is_free,
            "supports_tools": self.supports_tools,
            "throughput": self.throughput,
            "latency_ms": self.latency_ms,
        }


@dataclass
class ModelInfo:
    id: str
    providers: list[ProviderInfo] = field(default_factory=list)
    # Which OpenCode provider serves this model: "huggingface" (default,
    # via Inference Providers) or "opencode" (OpenCode's built-in free
    # models, served by OpenCode itself — no HF token required).
    provider: str = "huggingface"
    note: str = ""  # optional caveat shown in the UI (e.g. data-use terms)

    @property
    def opencode_spec(self) -> str:
        """Full OpenCode model selector, e.g. 'huggingface/Qwen/...' or 'opencode/big-pickle'."""
        return f"{self.provider}/{self.id}"

    # -- derived facts -------------------------------------------------
    @property
    def live_providers(self) -> list[ProviderInfo]:
        return [p for p in self.providers if p.live]

    @property
    def is_free(self) -> bool:
        """True if any live provider currently charges $0 for this model."""
        for p in self.live_providers:
            if p.is_free:
                return True
            if p.input_price == 0 and p.output_price == 0:
                return True
        return False

    @property
    def supports_tools(self) -> bool:
        """OpenCode needs tool calling, so this gates 'coding-ready'."""
        return any(p.supports_tools for p in self.live_providers or self.providers)

    @property
    def context_length(self) -> int | None:
        vals = [p.context_length for p in self.providers if p.context_length]
        return max(vals) if vals else None

    @property
    def best_output_price(self) -> float | None:
        vals = [
            p.output_price
            for p in self.live_providers
            if p.output_price is not None
        ] or [p.output_price for p in self.providers if p.output_price is not None]
        return min(vals) if vals else None

    @property
    def best_input_price(self) -> float | None:
        vals = [
            p.input_price
            for p in self.live_providers
            if p.input_price is not None
        ] or [p.input_price for p in self.providers if p.input_price is not None]
        return min(vals) if vals else None

    @property
    def best_throughput(self) -> float | None:
        vals = [p.throughput for p in self.live_providers if p.throughput]
        return max(vals) if vals else None

    @property
    def pricing_known(self) -> bool:
        """False for the offline fallback list, where no prices were fetched
        (such models must never be labelled 'paid' — we simply don't know)."""
        return self.best_input_price is not None or self.best_output_price is not None

    @property
    def approx_cost(self) -> float | None:
        """USD per 1M-token round trip at the cheapest live prices (display aid)."""
        i, o = self.best_input_price, self.best_output_price
        if i is None and o is None:
            return None
        return round((i or 0) + (o or 0), 4)

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "provider": self.provider,
            "opencode_spec": self.opencode_spec,
            "note": self.note,
            "is_free": self.is_free,
            "supports_tools": self.supports_tools,
            "context_length": self.context_length,
            "best_input_price": self.best_input_price,
            "best_output_price": self.best_output_price,
            "pricing_known": self.pricing_known,
            "throughput": self.best_throughput,
            "providers": [p.to_dict() for p in self.providers],
        }


def parse_models_payload(payload) -> list[ModelInfo]:
    """Parse a GET /v1/models payload (tolerant of shape variations)."""
    entries = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(entries, list):
        return []
    models: list[ModelInfo] = []
    for entry in entries:
        if not isinstance(entry, dict) or not entry.get("id"):
            continue
        providers: list[ProviderInfo] = []
        for raw in entry.get("providers") or []:
            if not isinstance(raw, dict) or not raw.get("provider"):
                continue
            pricing = raw.get("pricing") or {}
            providers.append(
                ProviderInfo(
                    provider=str(raw["provider"]),
                    status=str(raw.get("status") or "unknown"),
                    context_length=_as_int(raw.get("context_length")),
                    input_price=_as_float(pricing.get("input")),
                    output_price=_as_float(pricing.get("output")),
                    is_free=bool(raw.get("is_free")),
                    supports_tools=bool(raw.get("supports_tools")),
                    throughput=_as_float(raw.get("throughput")),
                    latency_ms=_as_float(raw.get("first_token_latency_ms")),
                )
            )
        models.append(ModelInfo(id=str(entry["id"]), providers=providers))
    return models


def rank_models(models: list[ModelInfo]) -> list[ModelInfo]:
    """Free first, then tool-capable (coding-ready), then cheapest, then fastest."""

    def key(m: ModelInfo):
        return (
            0 if m.is_free else 1,
            0 if m.supports_tools else 1,
            m.best_output_price if m.best_output_price is not None else float("inf"),
            -(m.best_throughput or 0),
            m.id.lower(),
        )

    return sorted(models, key=key)


def _as_int(v) -> int | None:
    try:
        return int(v) if v is not None else None
    except (TypeError, ValueError):
        return None


def _as_float(v) -> float | None:
    try:
        return float(v) if v is not None else None
    except (TypeError, ValueError):
        return None


@dataclass
class ChatResult:
    text: str
    model: str
    latency_ms: int
    prompt_tokens: int | None = None
    completion_tokens: int | None = None

    def approx_cost_usd(self, model: ModelInfo | None) -> float | None:
        if model is None or self.prompt_tokens is None or self.completion_tokens is None:
            return None
        i = model.best_input_price or 0
        o = model.best_output_price or 0
        return round((self.prompt_tokens * i + self.completion_tokens * o) / 1_000_000, 6)


class HFClient:
    def __init__(self, opener=None, timeout: float = 30.0, router_base: str = ROUTER_BASE):
        self._opener = opener or urllib.request.urlopen
        self._timeout = timeout
        self._base = router_base.rstrip("/")

    # -- transport -----------------------------------------------------
    def _request_json(self, method: str, url: str, token: str | None = None,
                      body: dict | None = None, timeout: float | None = None):
        headers = {"Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self._opener(req, timeout=timeout or self._timeout) as resp:
                raw = resp.read()
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", "replace")[:300]
            except Exception:
                pass
            hint = _STATUS_HINTS.get(exc.code, "")
            msg = hint or f"Hugging Face request failed ({exc.code})."
            if detail and exc.code not in _STATUS_HINTS:
                msg = f"{msg} {detail}".strip()
            raise HFError(msg, status=exc.code) from exc
        except Exception as exc:  # DNS, timeout, connection refused...
            raise HFError(f"Could not reach Hugging Face ({type(exc).__name__}). "
                          "Check your internet connection and try again.") from exc
        try:
            return json.loads(raw.decode("utf-8", "replace"))
        except Exception as exc:
            raise HFError("Hugging Face returned an unreadable response.") from exc

    # -- API ------------------------------------------------------------
    def list_models(self) -> list[ModelInfo]:
        """Live catalogue from the router. No token needed."""
        payload = self._request_json("GET", f"{self._base}/models")
        models = parse_models_payload(payload)
        if not models:
            raise HFError("Hugging Face returned an empty model list.")
        return rank_models(models)

    def validate_token(self, token: str) -> dict:
        """Return {'name': display name}. Raises HFError when invalid."""
        payload = self._request_json("GET", WHOAMI_URL, token=token)
        if not isinstance(payload, dict):
            raise HFError("Hugging Face returned an unreadable response.")
        name = payload.get("fullname") or payload.get("name") or "your account"
        return {"name": str(name)}

    def chat_completion(self, token: str, model_id: str, messages: list[dict],
                        max_tokens: int = 800, temperature: float = 0.2,
                        timeout: float = 120.0) -> ChatResult:
        """Direct chat through Inference Providers (used by Test/Compare).

        This bypasses OpenCode on purpose: no tools, no file access — just
        the raw model reply, so models can be compared safely.
        """
        body = {
            "model": model_id,
            "messages": messages,
            "max_tokens": max_tokens,
            "temperature": temperature,
            "stream": False,
        }
        started = time.monotonic()
        payload = self._request_json(
            "POST", f"{self._base}/chat/completions", token=token, body=body, timeout=timeout
        )
        latency_ms = int((time.monotonic() - started) * 1000)
        text = _extract_message_text(payload)
        usage = payload.get("usage") if isinstance(payload, dict) else None
        return ChatResult(
            text=text,
            model=model_id,
            latency_ms=latency_ms,
            prompt_tokens=_as_int((usage or {}).get("prompt_tokens")),
            completion_tokens=_as_int((usage or {}).get("completion_tokens")),
        )


def _extract_message_text(payload) -> str:
    """OpenAI shape: choices[0].message.content (str or list of parts)."""
    try:
        content = payload["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        raise HFError("The model returned an unexpected response shape.")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for item in content:
            if isinstance(item, dict) and item.get("text"):
                parts.append(str(item["text"]))
            elif isinstance(item, str):
                parts.append(item)
        return "".join(parts)
    return str(content or "")
