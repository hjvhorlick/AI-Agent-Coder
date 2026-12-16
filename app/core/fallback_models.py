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
