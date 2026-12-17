"""Shared test doubles: fake HF HTTP opener + fake OpenCode process."""
from __future__ import annotations

import io
import json
import urllib.error
import urllib.request
from pathlib import Path

from app.core.hf_client import ChatResult, HFError, parse_models_payload, rank_models

FIXTURES = Path(__file__).parent / "fixtures"


def load_fixture_models():
    payload = json.loads((FIXTURES / "router_models.json").read_text(encoding="utf-8"))
    return rank_models(parse_models_payload(payload))


class FakeResponse:
    def __init__(self, payload: dict):
        self._body = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._body

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False


class FakeOpener:
    """urllib opener stand-in. routes: url-substring -> (status, payload)."""

    def __init__(self, routes: dict):
        self.routes = routes
        self.requests: list[urllib.request.Request] = []

    def __call__(self, req, timeout=None):
        self.requests.append(req)
        url = req.full_url
        for marker, (status, payload) in self.routes.items():
            if marker in url:
                if status >= 400:
                    body = json.dumps(payload).encode() if isinstance(payload, dict) else b"{}"
                    raise urllib.error.HTTPError(url, status, "err", {}, io.BytesIO(body))
                return FakeResponse(payload)
        raise AssertionError(f"no fake route for {url}")


class FakeHFClient:
    """Drop-in for HFClient at the service layer."""

    def __init__(self, models=None, validate_error: HFError | None = None,
                 chat_errors: dict[str, HFError] | None = None):
        self._models = models if models is not None else load_fixture_models()
        self._validate_error = validate_error
        self._chat_errors = chat_errors or {}
        self.chat_calls: list[tuple] = []

    def validate_token(self, token):
        if self._validate_error:
            raise self._validate_error
        return {"name": "Test User"}

    def list_models(self):
        return self._models

    def chat_completion(self, token, model_id, messages, **kw):
        self.chat_calls.append((model_id, messages))
        if model_id in self._chat_errors:
            raise self._chat_errors[model_id]
        return ChatResult(text=f"answer from {model_id}", model=model_id, latency_ms=42,
                          prompt_tokens=1000, completion_tokens=500)


class FakeOpenRouterClient:
    """Drop-in for OpenRouterClient at the service layer."""

    def __init__(self, models=None, validate_error: HFError | None = None,
                 chat_errors: dict[str, HFError] | None = None):
        if models is None:
            from app.core.fallback_models import build_openrouter_free_models
            models = build_openrouter_free_models()
        self._models = models
        self._validate_error = validate_error
        self._chat_errors = chat_errors or {}
        self.chat_calls: list[tuple] = []

    def validate_key(self, token):
        if self._validate_error:
            raise self._validate_error
        return {"label": "test-key"}

    def list_models(self):
        return self._models

    def chat_completion(self, token, model_id, messages, **kw):
        self.chat_calls.append((model_id, messages))
        if model_id in self._chat_errors:
            raise self._chat_errors[model_id]
        return ChatResult(text=f"answer from {model_id}", model=model_id, latency_ms=33,
                          prompt_tokens=100, completion_tokens=50)


class FakeProc:
    """Stand-in for subprocess.Popen (probe + streaming modes)."""

    def __init__(self, cmd, lines=None, returncode=0):
        self.cmd = list(cmd)
        self.stdout = io.StringIO(("\n".join(lines) + "\n") if lines else "")
        self.returncode = returncode
        self.terminated = False

    def communicate(self, timeout=None):
        # Real Popen.communicate() returns (stdout, stderr) — match that.
        joined = " ".join(self.cmd)
        if "--version" in joined:
            return "opencode 1.14.2\n", None
        if "--help" in joined:
            return "Usage: opencode run [--model] [--format] [--session] [--agent] [--auto] [--standalone]", None
        if "debug" in joined:
            return "/tmp/fake-opencode-data\n", None
        return self.stdout.getvalue(), None

    def wait(self, timeout=None):
        return self.returncode

    def terminate(self):
        self.terminated = True

    def kill(self):
        self.terminated = True


class FakePopenFactory:
    """Records every spawned process; streams `lines` for `run` commands."""

    def __init__(self, lines=None, returncode=0, run_script=None):
        self.lines = lines or []
        self.returncode = returncode
        # Optional per-run script: list of (lines, returncode) consumed in
        # order by successive `run` processes (for failover tests).
        self.run_script = list(run_script) if run_script else []
        self.procs: list[FakeProc] = []
        self.kwargs: list[dict] = []

    def __call__(self, cmd, **kwargs):
        self.kwargs.append(kwargs)
        joined = " ".join(str(c) for c in cmd)
        probing = "--version" in joined or "--help" in joined or "debug" in joined
        if probing:
            proc = FakeProc(cmd, lines=[], returncode=0)
        elif self.run_script:
            lines, rc = self.run_script.pop(0)
            proc = FakeProc(cmd, lines=lines, returncode=rc)
        else:
            proc = FakeProc(cmd, lines=self.lines, returncode=self.returncode)
        self.procs.append(proc)
        return proc

    @property
    def run_procs(self):
        return [p for p in self.procs if "run" in " ".join(p.cmd) and "--help" not in " ".join(p.cmd)]
