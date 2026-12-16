"""Secret scrubbing helpers.

Anything that leaves the backend (activity log, chat text, error messages,
HTTP responses) passes through here first so a Hugging Face token can never
be displayed or logged by accident.
"""
from __future__ import annotations

import re

# Hugging Face tokens look like hf_ followed by a long alphanumeric suffix.
_HF_TOKEN_RE = re.compile(r"hf_[A-Za-z0-9]{10,}")


def redact(text: str | None, extra_secrets: list[str] | None = None) -> str:
    """Remove known secrets and anything that looks like an HF token."""
    if not text:
        return ""
    out = text
    for secret in extra_secrets or []:
        if secret and len(secret) >= 4:
            out = out.replace(secret, "hf_••••••••")
    return _HF_TOKEN_RE.sub("hf_••••••••", out)
