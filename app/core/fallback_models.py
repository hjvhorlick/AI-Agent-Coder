"""Offline fallback model list.

Used only when https://router.huggingface.co/v1/models cannot be reached.
Entries carry no pricing/provider data — the UI labels them clearly as an
offline cache so the user knows to refresh when back online.
"""
from __future__ import annotations

# Well-known open coding models served by Hugging Face Inference Providers.
# Order matters: the first tool-capable entry becomes the offline default.
_FALLBACK_IDS: list[str] = [
    "Qwen/Qwen2.5-Coder-32B-Instruct",
    "Qwen/Qwen3-Coder-30B-A3B-Instruct",
    "openai/gpt-oss-120b",
    "deepseek-ai/DeepSeek-V3.1",
    "meta-llama/Llama-3.3-70B-Instruct",
    "moonshotai/Kimi-K2-Instruct",
    "google/gemma-3-27b-it",
]


def fallback_model_ids() -> list[str]:
    return list(_FALLBACK_IDS)


# OpenCode's built-in free models (served by OpenCode itself, no HF token
# or account needed, inside OpenCode only). They are free "for a limited
# time" and the list rotates — if one id is retired, OpenCode reports it
# and the user picks another. Some free models may keep/log prompts to
# improve the model, so the note warns against sending secrets to them.
_OPENCODE_FREE: list[tuple[str, int | None]] = [
    ("big-pickle", 200_000),
    ("deepseek-v4.1-flash-free", 200_000),
    ("seaglass-alpha-free", 1_048_576),
    ("iceman-free", 262_144),
    ("tidepool-alpha-free", None),
]
_OPENCODE_FREE_NOTE = (
    "OpenCode built-in FREE model (limited time, no key needed). "
    "Some free models may log prompts — don't send secrets."
)


# OpenRouter free variants (ids ending in :free are $0 with no credit
# purchase required; free account is rate-limited to 50 requests/day).
# Curated snapshot used when the live OpenRouter catalogue can't be fetched.
_OPENROUTER_FREE_IDS: list[tuple[str, int | None]] = [
    ("z-ai/glm-5.3:free", 1_048_576),
    ("nvidia/nemotron-3-ultra-550b-a55b:free", 1_000_000),
    ("nvidia/nemotron-3.5-lightning:free", 1_000_000),
    ("google/gemma-4-26b-a4b-it:free", 262_144),
    ("liquid/lfm-3-1.7b:free", 262_144),
]
_OPENROUTER_FREE_NOTE = (
    "OpenRouter FREE variant — needs a free OpenRouter key (no card); "
    "50 requests/day cap on free accounts."
)


def build_openrouter_free_models():
    """ModelInfo entries for known OpenRouter :free models (offline snapshot)."""
    from .hf_client import ModelInfo, ProviderInfo

    return [
        ModelInfo(
            id=model_id,
            provider="openrouter",
            note=_OPENROUTER_FREE_NOTE,
            providers=[ProviderInfo(
                provider="openrouter", status="live", context_length=context,
                input_price=0.0, output_price=0.0, is_free=True, supports_tools=True,
            )],
        )
        for model_id, context in _OPENROUTER_FREE_IDS
    ]


def build_opencode_free_models():
    """ModelInfo entries for OpenCode's built-in free models."""
    from .hf_client import ModelInfo, ProviderInfo

    models = []
    for model_id, context in _OPENCODE_FREE:
        models.append(ModelInfo(
            id=model_id,
            provider="opencode",
            note=_OPENCODE_FREE_NOTE,
            providers=[ProviderInfo(
                provider="opencode",
                status="live",
                context_length=context,
                input_price=0.0,
                output_price=0.0,
                is_free=True,
                supports_tools=True,
            )],
        ))
    return models
