"""Application service: the single facade the UI talks to.

Owns chat/model/project state, the activity log, background coding runs
(OpenCode subprocesses) and model tests (direct HF chat calls). The HTTP
server and the desktop shell are thin transports over this class, which
keeps all interesting behaviour unit-testable without any UI.
"""
from __future__ import annotations

import shutil
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from . import fallback_models
from .hf_client import HFClient, HFError, ModelInfo, rank_models
from .opencode_runner import OpenCodeInfo, OpenCodeRunner, wrap_windows_cmd
from .openrouter_client import OpenRouterClient
from .preview_runner import PreviewRunner
from .redact import redact
from .secret_store import OPENROUTER_KEY, SecretStore
from .settings import SettingsStore

MODEL_CACHE_TTL = 600  # seconds
MAX_ACTIVITY = 500
TEST_SYSTEM_PROMPT = (
    "You are a helpful coding assistant. Answer concisely and practically."
)


class ServiceError(Exception):
    """User-facing error (message safe to show in the UI)."""


class AppService:
    def __init__(self, settings_store: SettingsStore, secret_store: SecretStore,
                 hf_client: HFClient | None = None,
                 runner: OpenCodeRunner | None = None,
                 openrouter_client: OpenRouterClient | None = None,
                 preview_runner: PreviewRunner | None = None,
                 preview_host: str = "127.0.0.1"):
        self._settings_store = settings_store
        self._secrets = secret_store
        self._hf = hf_client or HFClient()
        self._or = openrouter_client or OpenRouterClient()
        self._runner = runner or OpenCodeRunner()
        self._preview = preview_runner or PreviewRunner(host=preview_host)
        self._lock = threading.RLock()

        self._activity: list[dict] = []
        self._activity_seq = 0
        self._messages: list[dict] = []
        self._msg_seq = 0
        self._running = False
        self._run_id = 0
        self._handle = None
        self._last_run: dict | None = None
        self._session_id = ""
        self._session_key: tuple[str, str] | None = None
        self._last_auto_spec: str | None = None  # last free model that worked (preferred)
        self._installing = False

        self._model_cache: dict | None = None
        # Tokens are read once into memory; never sent back to the frontend.
        try:
            self._token: str | None = secret_store.get()
        except Exception:
            self._token = None
        try:
            self._or_token: str | None = secret_store.get(OPENROUTER_KEY)
        except Exception:
            self._or_token = None

        # Locate OpenCode now (cheap), probe it in the background (slow-ish).
        settings = settings_store.get()
        self._opencode_exe = self._find_exe(settings.opencode_path)
        self._opencode_info = OpenCodeInfo(
            found=False, path=self._opencode_exe or "",
            error="" if self._opencode_exe else "OpenCode executable not found.")
        self._opencode_detected = False
        self._detect_gen = 0  # guards the background probe against clobbering explicit detects
        threading.Thread(target=self._detect_background, daemon=True).start()
        if (self._token or self._or_token) and self._opencode_exe:
            threading.Thread(target=self._sync_opencode_auth, daemon=True).start()

    # -- internal helpers ---------------------------------------------------
    def _find_exe(self, override: str) -> str:
        from .opencode_runner import find_opencode
        return find_opencode(override) or ""

    def _detect_background(self) -> None:
        with self._lock:
            gen, exe = self._detect_gen, self._opencode_exe
            initial = self._opencode_info
        info = self._runner.detect(exe) if exe else initial
        with self._lock:
            if gen != self._detect_gen:
                return  # an explicit detect superseded this probe
            self._opencode_info = info
            self._opencode_detected = True

    def _sync_opencode_auth(self) -> None:
        with self._lock:
            info, token, or_token = self._opencode_info, self._token, self._or_token
        if not info.found:
            return
        for tok, provider in ((token, "huggingface"), (or_token, "openrouter")):
            if tok:
                try:
                    self._runner.ensure_auth(info, tok, provider=provider)
                except Exception:
                    pass

    def _all_secrets(self) -> list[str]:
        with self._lock:
            return [t for t in (self._token, self._or_token) if t]

    def _append_activity(self, kind: str, text: str, tool: str = "") -> dict:
        with self._lock:
            self._activity_seq += 1
            entry = {
                "seq": self._activity_seq,
                "ts": time.time(),
                "kind": kind,
                "text": redact(text, self._all_secrets()),
                "tool": tool,
            }
            self._activity.append(entry)
            if len(self._activity) > MAX_ACTIVITY:
                self._activity = self._activity[-MAX_ACTIVITY:]
            return entry

    def _append_message(self, role: str, text: str, error: bool = False) -> dict:
        with self._lock:
            self._msg_seq += 1
            msg = {
                "seq": self._msg_seq,
                "id": self._msg_seq,
                "role": role,
                "text": redact(text, self._all_secrets()),
                "ts": time.time(),
                "error": error,
            }
            self._messages.append(msg)
            return msg

    _KNOWN_PROVIDERS = ("huggingface", "opencode", "openrouter", "auto")
    AUTO_FREE_SPEC = "auto/free"  # sentinel: app auto-picks an available FREE model

    @classmethod
    def _model_key(cls, value: str) -> str:
        """Normalize a stored/passed model value to a full OpenCode spec.
        Bare ids are legacy Hugging Face ids: 'org/model' -> 'huggingface/org/model'."""
        v = (value or "").strip()
        if not v:
            return ""
        head = v.split("/", 1)[0]
        return v if head in cls._KNOWN_PROVIDERS else f"huggingface/{v}"

    @classmethod
    def _provider_of(cls, value: str) -> str:
        key = cls._model_key(value)
        return key.split("/", 1)[0] if "/" in key else "huggingface"

    def resolve_auto_model(self, exclude: frozenset[str] | set[str] = frozenset()) -> ModelInfo | None:
        """Pick the best currently-available FREE coding model for Auto mode.

        Order: OpenCode built-in free (no key) → OpenRouter :free (needs
        the free key) → Hugging Face FREE promos (needs the HF token).
        Only tool-capable models qualify (OpenCode coding needs tools).
        The last model that completed a run successfully is preferred, so
        consecutive tasks stick with what works until it doesn't.
        """
        with self._lock:
            cache = self._model_cache
            hf_token, or_token = self._token, self._or_token
            last = self._last_auto_spec
        if cache is None:
            self.list_models()
            with self._lock:
                cache = self._model_cache
        if not cache:
            return None
        rank = {"opencode": 0, "openrouter": 1, "huggingface": 2}
        candidates: list[ModelInfo] = []
        for m in cache["models"]:
            if not m.is_free or not m.supports_tools:
                continue
            if m.opencode_spec in exclude:
                continue
            if m.provider == "openrouter" and not or_token:
                continue
            if m.provider == "huggingface" and not hf_token:
                continue
            candidates.append(m)
        if not candidates:
            return None
        # Stable sort by provider preference only: within a provider the
        # catalogue order already encodes suitability (curated coding
        # models first for OpenCode free; price/throughput for HF).
        candidates.sort(key=lambda m: rank.get(m.provider, 3))
        if last:
            for i, m in enumerate(candidates):
                if m.opencode_spec == last:
                    candidates.insert(0, candidates.pop(i))
                    break
        return candidates[0]

    def _info(self) -> OpenCodeInfo:
        with self._lock:
            return self._opencode_info

    def _require_opencode(self) -> OpenCodeInfo:
        info = self._info()
        if not info.found:
            if info.path:
                self.detect_opencode(refresh=True)
                info = self._info()
            if not info.found:
                raise ServiceError(
                    "OpenCode was not found on this computer. Open Settings → "
                    "OpenCode to install it or set its path.")
        return info

    # -- status ---------------------------------------------------------------
    def get_status(self) -> dict:
        with self._lock:
            settings = self._settings_store.get()
            info = self._opencode_info
            detected = self._opencode_detected
            installing = self._installing
            models_meta = None
            if self._model_cache:
                models_meta = {
                    "source": self._model_cache["source"],
                    "fetched_at": self._model_cache.get("fetched_at_ts"),
                    "error": self._model_cache.get("error"),
                    "count": len(self._model_cache["models"]),
                    "free_count": sum(1 for m in self._model_cache["models"] if m.is_free),
                }
            settings_dict = settings.to_dict()
            if settings_dict.get("hf_model"):
                settings_dict["hf_model"] = self._model_key(settings_dict["hf_model"])
            return {
                "has_token": self._token is not None,
                "has_openrouter_token": self._or_token is not None,
                "token_storage": self._secrets.description,
                "settings": settings_dict,
                "opencode": {**info.to_dict(), "pending": not detected},
                "opencode_installing": installing,
                "running": self._running,
                "models_meta": models_meta,
                "onboarding": {
                    # Step 1 is optional in Auto mode: built-in free models
                    # need no key, so the step counts as satisfied then too.
                    "token": (self._token is not None or self._or_token is not None
                              or self._provider_of(settings_dict.get("hf_model") or "") in ("auto", "opencode")),
                    "model": bool(settings.hf_model),
                    "project": bool(settings.project_dir),
                    "opencode": info.found,
                },
            }

    def detect_opencode(self, path: str | None = None, refresh: bool = True) -> dict:
        with self._lock:
            self._detect_gen += 1  # supersede any in-flight background probe
            if path is not None:
                self._settings_store.update(opencode_path=path)
                self._opencode_exe = self._find_exe(path)
            exe = self._opencode_exe
        if not exe:
            info = OpenCodeInfo(found=False, error="OpenCode executable not found.")
        else:
            info = self._runner.detect(exe, refresh=refresh)
        with self._lock:
            self._opencode_info = info
            self._opencode_detected = True
        if info.found and self._token:
            self._runner.ensure_auth(info, self._token)
        return {**info.to_dict(), "pending": False}

    # -- token ------------------------------------------------------------------
    def save_token(self, token: str) -> dict:
        token = (token or "").strip()
        if not token:
            raise ServiceError("Paste your Hugging Face token first.")
        verified = False
        user = None
        warning = None
        try:
            user = self._hf.validate_token(token)["name"]
            verified = True
        except HFError as exc:
            if exc.status in (401, 403):
                raise ServiceError(exc.message) from exc
            warning = ("Saved, but we couldn't verify it right now "
                       f"({exc.message}) You can check it again later in Settings.")
        self._secrets.set(token)
        with self._lock:
            self._token = token
        self._append_activity("info", f"Hugging Face token saved ({self._secrets.description}).")
        info = self._info()
        if info.found:
            for w in self._runner.ensure_auth(info, token):
                self._append_activity("info", w)
        return {
            "ok": True,
            "verified": verified,
            "user": user,
            "warning": warning,
            "has_token": True,
            "token_storage": self._secrets.description,
        }

    def remove_token(self) -> dict:
        self._secrets.delete()
        with self._lock:
            self._token = None
        info = self._info()
        if info.found:
            try:
                self._runner.remove_auth(info)
            except Exception:
                pass
        self._append_activity("info", "Hugging Face token removed from this app and from OpenCode.")
        return {"ok": True, "has_token": False}

    def validate_saved_token(self) -> dict:
        with self._lock:
            token = self._token
        if not token:
            raise ServiceError("No token saved yet.")
        try:
            user = self._hf.validate_token(token)["name"]
            return {"ok": True, "user": user}
        except HFError as exc:
            raise ServiceError(exc.message) from exc

    # -- OpenRouter key (free models) --------------------------------------------
    def save_openrouter_token(self, token: str) -> dict:
        token = (token or "").strip()
        if not token:
            raise ServiceError("Paste your OpenRouter API key first.")
        verified = False
        label = None
        warning = None
        try:
            label = self._or.validate_key(token)["label"]
            verified = True
        except HFError as exc:
            if exc.status in (401, 403):
                raise ServiceError(
                    "OpenRouter rejected that key (401). Create a free key at "
                    "openrouter.ai/settings/keys and copy the full value.") from exc
            warning = ("Saved, but we couldn't verify it right now "
                       f"({exc.message}) You can check it again later in Settings.")
        self._secrets.set(token, key=OPENROUTER_KEY)
        with self._lock:
            self._or_token = token
        self._append_activity("info", "OpenRouter key saved for its free models.")
        info = self._info()
        if info.found:
            for w in self._runner.ensure_auth(info, token, provider="openrouter"):
                self._append_activity("info", w)
        return {
            "ok": True,
            "verified": verified,
            "label": label,
            "warning": warning,
            "has_openrouter_token": True,
        }

    def remove_openrouter_token(self) -> dict:
        self._secrets.delete(key=OPENROUTER_KEY)
        with self._lock:
            self._or_token = None
        info = self._info()
        if info.found:
            try:
                self._runner.remove_auth(info, provider="openrouter")
            except Exception:
                pass
        self._append_activity("info", "OpenRouter key removed from this app and from OpenCode.")
        return {"ok": True, "has_openrouter_token": False}

    def validate_saved_openrouter_token(self) -> dict:
        with self._lock:
            token = self._or_token
        if not token:
            raise ServiceError("No OpenRouter key saved yet.")
        try:
            label = self._or.validate_key(token)["label"]
            return {"ok": True, "label": label}
        except HFError as exc:
            raise ServiceError(exc.message) from exc

    # -- models -------------------------------------------------------------------
    def list_models(self, refresh: bool = False) -> dict:
        with self._lock:
            cache = self._model_cache
        fresh = cache and (time.time() - cache["fetched_at_ts"] < MODEL_CACHE_TTL)
        if fresh and not refresh:
            return self._models_payload(cache)
        try:
            models = self._hf.list_models()
            payload = {"models": models, "source": "live", "error": None}
        except HFError as exc:
            if cache:
                payload = {**cache, "models": cache["models"], "source": cache["source"],
                           "error": f"Refresh failed ({exc.message}) Showing the previous list."}
                return self._models_payload(payload, keep_ts=True)
            payload = {
                # Curated order preserved: first entry is the offline default.
                "models": [ModelInfo(id=i) for i in fallback_models.fallback_model_ids()],
                "source": "fallback",
                "error": f"Couldn't fetch the live model list ({exc.message}) Showing a built-in offline list.",
            }
        payload["fetched_at_ts"] = time.time()
        # FREE routes lead the list: OpenCode's built-in free models (no
        # key), then OpenRouter's :free variants (free key, daily cap),
        # then the Hugging Face catalogue (ranked, FREE promos first).
        try:
            or_models = self._or.list_models()
            if not or_models:
                raise HFError("OpenRouter returned no free models right now")
        except Exception:
            or_models = fallback_models.build_openrouter_free_models()
        merged: list[ModelInfo] = []
        seen: set[str] = set()
        for m in (fallback_models.build_opencode_free_models()
                  + list(or_models) + list(payload["models"])):
            if m.opencode_spec not in seen:
                seen.add(m.opencode_spec)
                merged.append(m)
        payload = {**payload, "models": merged}
        with self._lock:
            self._model_cache = payload
            selected = self._model_key(self._settings_store.get().hf_model)
            specs = {m.opencode_spec for m in merged}
        if selected != self.AUTO_FREE_SPEC and selected not in specs:
            # No (valid) explicit choice yet: default to Auto FREE mode so
            # the app picks an available free model per task.
            self._apply_model(self.AUTO_FREE_SPEC, configure=False)
        return self._models_payload(payload)

    def _models_payload(self, cache: dict, keep_ts: bool = False) -> dict:
        return {
            "source": cache["source"],
            "error": cache.get("error"),
            "fetched_at": cache.get("fetched_at_ts"),
            "models": [m.to_dict() for m in cache["models"]],
        }

    def _apply_model(self, model_id: str, configure: bool = True) -> None:
        spec = self._model_key(model_id)
        self._settings_store.update(hf_model=spec)
        with self._lock:
            key = (self._settings_store.get().project_dir, spec)
            if self._session_key != key:
                self._session_key = key
                if configure:
                    self._session_id = ""
        info = self._info()
        # Only Hugging Face models get registered in OpenCode's config;
        # built-in opencode free models are already in its catalogue.
        if configure and info.found and spec and self._provider_of(spec) == "huggingface":
            bare_id = spec.split("/", 1)[1]
            try:
                for w in self._runner.ensure_model_config(
                        info, bare_id, self._settings_store.get().bill_to_org):
                    self._append_activity("info", w)
            except Exception:
                pass

    def select_model(self, model_id: str) -> dict:
        spec = self._model_key(model_id)
        if not spec:
            raise ServiceError("Choose a model first.")
        # Reject typos that aren't in the (possibly cached) catalogue.
        with self._lock:
            cache = self._model_cache
        if cache and spec != self.AUTO_FREE_SPEC:
            known = {m.opencode_spec for m in cache["models"]} | {m.id for m in cache["models"]}
            if spec not in known and (model_id or "").strip() not in known:
                raise ServiceError(f"Unknown model '{model_id}'. Refresh the model list and try again.")
        self._apply_model(spec, configure=True)
        self._append_activity("info", f"Model set to {spec} (applies to the next message).")
        return {"ok": True, "model": spec}

    # -- settings -----------------------------------------------------------------------
    def update_settings(self, body: dict) -> dict:
        changes: dict = {}
        if "bill_to_org" in body:
            changes["bill_to_org"] = str(body.get("bill_to_org") or "").strip()
        if "auto_approve" in body:
            changes["auto_approve"] = bool(body.get("auto_approve"))
        if "agent" in body and body.get("agent") in ("build", "plan"):
            changes["agent"] = body["agent"]
        if changes:
            self._settings_store.update(**changes)
        return {"ok": True, "settings": self.get_status()["settings"]}

    # -- project ----------------------------------------------------------------------
    def select_project(self, path: str) -> dict:
        p = Path(path or "").expanduser()
        if not str(p) or not p.is_dir():
            raise ServiceError(f"'{path}' is not an existing folder. Use Browse to pick a project folder.")
        resolved = str(p.resolve())
        self._settings_store.update(project_dir=resolved)
        with self._lock:
            key = (resolved, self._model_key(self._settings_store.get().hf_model))
            if self._session_key != key:
                self._session_key = key
                self._session_id = ""
        self._append_activity("info", f"Project folder: {resolved}")
        return {"ok": True, "project_dir": resolved}

    # -- project explorer + preview -------------------------------------------
    _IGNORED_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv",
                     "dist", "build", ".next", ".cache", "target"}

    def _project_root(self) -> Path:
        root = Path(self._settings_store.get().project_dir or "").expanduser()
        if not root.is_dir():
            raise ServiceError("Choose a project folder first.")
        return root.resolve()

    def project_tree(self) -> dict:
        root = self._project_root()
        counter = [0]

        def build(directory: Path, depth: int) -> list[dict]:
            if depth > 4 or counter[0] > 600:
                return []
            try:
                entries = sorted(directory.iterdir(),
                                   key=lambda p: (not p.is_dir(), p.name.lower()))
            except OSError:
                return []
            nodes = []
            for entry in entries:
                if entry.is_dir() and (entry.name in self._IGNORED_DIRS
                                       or entry.name.startswith(".")):
                    continue
                if entry.name == ".env":
                    continue  # never surface secrets in the explorer
                counter[0] += 1
                if counter[0] > 600:
                    break
                rel = str(entry.relative_to(root))
                if entry.is_dir():
                    nodes.append({"name": entry.name, "path": rel, "type": "dir",
                                  "children": build(entry, depth + 1)})
                else:
                    nodes.append({"name": entry.name, "path": rel, "type": "file"})
            return nodes

        return {"root": str(root), "name": root.name, "children": build(root, 0)}

    def read_project_file(self, rel_path: str) -> dict:
        root = self._project_root()
        target = (root / (rel_path or "")).resolve()
        if root not in target.parents and target != root:
            raise ServiceError("That file is outside the project folder.")
        if not target.is_file():
            raise ServiceError("File not found in this project.")
        if target.stat().st_size > 512_000:
            raise ServiceError("File is too large to display (over 512 KB).")
        try:
            content = target.read_text(encoding="utf-8")
        except (UnicodeDecodeError, ValueError):
            raise ServiceError("This looks like a binary file — it can't be shown as text.")
        if "\x00" in content:
            raise ServiceError("This looks like a binary file — it can't be shown as text.")
        return {"path": str(target.relative_to(root)), "content": content}

    def preview_start(self) -> dict:
        root = self._project_root()
        status = self._preview.start(str(root))
        if status["state"] == "running":
            self._append_activity("info", f"Preview ({status['mode']}) running at {status['url']}")
        elif status["error"]:
            self._append_activity("error", f"Preview: {status['error']}")
        return status

    def preview_status(self) -> dict:
        return self._preview.status()

    def preview_stop(self) -> dict:
        status = self._preview.stop()
        self._append_activity("info", "Preview stopped.")
        return status

    # -- coding runs ---------------------------------------------------------------
    def start_task(self, prompt: str, agent: str | None = None) -> dict:
        prompt = (prompt or "").strip()
        if not prompt:
            raise ServiceError("Describe what you want the coding agent to do.")
        with self._lock:
            if self._running:
                raise ServiceError("A task is already running. Stop it before sending another.")
            settings = self._settings_store.get()
            token = self._token
            or_token = self._or_token
        model_spec = self._model_key(settings.hf_model)
        provider = self._provider_of(model_spec)
        auto_mode = provider == "auto"
        effective_spec = model_spec
        if auto_mode:
            resolved = self.resolve_auto_model()
            if resolved is None:
                raise ServiceError(
                    "Auto mode couldn't find any available FREE coding model right now. "
                    "Check your connection (or add the free OpenRouter key in Settings), then try again.")
            effective_spec = resolved.opencode_spec
        eff_provider = self._provider_of(effective_spec) if effective_spec else provider
        # OpenCode's built-in free models need no token at all; Hugging
        # Face models need the saved HF token; OpenRouter models need a
        # (free) OpenRouter key.
        if eff_provider == "huggingface" and not token:
            raise ServiceError("Add your Hugging Face token in Settings first "
                               "(or pick an OpenCode FREE model, which needs no token).")
        if eff_provider == "openrouter" and not or_token:
            raise ServiceError("Add your free OpenRouter key in Settings first "
                               "(free at openrouter.ai/settings/keys, no card needed), "
                               "or pick an OpenCode FREE model.")
        if agent is None:
            agent = settings.agent
        if agent not in ("build", "plan"):
            raise ServiceError("Agent must be 'build' or 'plan'.")
        if not model_spec:
            raise ServiceError("Choose a model first.")
        if not settings.project_dir or not Path(settings.project_dir).is_dir():
            raise ServiceError("Choose a project folder first.")
        info = self._require_opencode()

        with self._lock:
            self._run_id += 1
            run_id = self._run_id
            self._running = True

        self._append_message("user", prompt)
        if auto_mode:
            self._append_activity(
                "info",
                f"Auto FREE mode: using {effective_spec} for this task "
                "— if it is unavailable, the app switches to the next free model.")
        self._append_activity(
            "info",
            f"Started OpenCode ({agent} agent) with {effective_spec} in {settings.project_dir}")

        def worker():
            result_reply = ""
            result = None
            attempts = 0
            eff_spec = effective_spec
            try:
                def _on_event(ev):
                    # Prose goes to the chat log; the Activity panel is
                    # reserved for tools/steps/errors so it stays readable.
                    if ev.kind != "text":
                        self._append_activity(ev.kind, ev.text, ev.tool)

                excluded: set[str] = set()
                while True:
                    attempts += 1
                    eff_provider = self._provider_of(eff_spec)
                    with self._lock:
                        skey = (settings.project_dir, eff_spec)
                        if self._session_key != skey:
                            self._session_key = skey
                            self._session_id = ""
                        cur_session = self._session_id
                    # Keep OpenCode's credential/config in sync per attempt.
                    if eff_provider == "huggingface":
                        for w in self._runner.ensure_auth(info, token):
                            self._append_activity("info", w)
                        bare = eff_spec.split("/", 1)[1]
                        for w in self._runner.ensure_model_config(info, bare, settings.bill_to_org):
                            self._append_activity("info", w)
                    elif eff_provider == "openrouter":
                        for w in self._runner.ensure_auth(info, or_token, provider="openrouter"):
                            self._append_activity("info", w)
                    handle = self._runner.start(
                        info, settings.project_dir, prompt,
                        model_id=eff_spec, agent=agent,
                        session_id=cur_session,
                        token=token if eff_provider == "huggingface" else "",
                        auto_approve=settings.auto_approve,
                        extra_env=({"OPENROUTER_API_KEY": or_token}
                                   if eff_provider == "openrouter" and or_token else None),
                        extra_secrets=[or_token] if eff_provider == "openrouter" and or_token else None)
                    with self._lock:
                        self._handle = handle
                    result = handle.stream(_on_event)
                    with self._lock:
                        if result.session_id:
                            self._session_id = result.session_id
                        self._last_run = {
                            "run_id": run_id,
                            "model": eff_spec,
                            "attempts": attempts,
                            "returncode": result.returncode,
                            "tool_calls": result.tool_calls,
                            "stopped": result.stopped,
                            "session_id": result.session_id,
                        }
                    failed = (not result.stopped
                              and result.returncode not in (0, None))
                    if auto_mode and failed and attempts < 3:
                        excluded.add(eff_spec)
                        nxt = self.resolve_auto_model(exclude=excluded)
                        if nxt is not None:
                            self._append_activity(
                                "error",
                                f"{eff_spec} isn't available right now — switching to "
                                f"FREE model {nxt.opencode_spec} and continuing.")
                            eff_spec = nxt.opencode_spec
                            continue
                    break
                if auto_mode and result is not None and not result.stopped \
                        and result.returncode in (0, None):
                    with self._lock:
                        self._last_auto_spec = eff_spec
                if result.reply:
                    result_reply = result.reply
                    self._append_message("assistant", result.reply)
                if result.stopped:
                    self._append_activity("info", "Run stopped.")
                    if not result.reply:
                        self._append_message("assistant", "Stopped.", error=True)
                elif result.returncode not in (0, None):
                    tail = "\n".join(result.tail[-3:])
                    msg = f"OpenCode ended with exit code {result.returncode}."
                    if auto_mode and attempts > 1:
                        msg += f" Auto mode tried {attempts} free models; all failed — try again shortly."
                    if tail:
                        msg += f"\n\nLast activity:\n{tail}"
                    if not result.reply:
                        self._append_message("assistant", msg, error=True)
                    else:
                        self._append_activity("error", msg)
                else:
                    self._append_activity("info", "Done.")
                    if not result.reply:
                        self._append_message(
                            "assistant",
                            "(OpenCode finished without a text reply — see the Activity panel.)")
            except Exception as exc:  # never leave the UI spinning forever
                self._append_message("assistant", f"Something went wrong: {redact(str(exc), self._all_secrets())}",
                                     error=True)
                self._append_activity("error", f"Run failed: {exc}")
            finally:
                with self._lock:
                    self._running = False
                    self._handle = None

        threading.Thread(target=worker, daemon=True).start()
        return {"ok": True, "run_id": run_id, "agent": agent}

    def stop_task(self) -> dict:
        with self._lock:
            handle, running = self._handle, self._running
        if not running:
            return {"ok": True, "running": False}
        self._append_activity("info", "Stop requested…")
        if handle is not None:
            handle.stop()
        return {"ok": True, "running": True}

    def poll(self, activity_since: int = 0, msg_since: int = 0) -> dict:
        with self._lock:
            return {
                "activity": [a for a in self._activity if a["seq"] > activity_since],
                "activity_seq": self._activity_seq,
                "messages": [m for m in self._messages if m["seq"] > msg_since],
                "messages_seq": self._msg_seq,
                "running": self._running,
                "last_run": self._last_run,
                "opencode_installing": self._installing,
            }

    # -- direct model tests ---------------------------------------------------------
    def _model_info(self, model_id: str) -> ModelInfo | None:
        with self._lock:
            cache = self._model_cache
        if cache:
            for m in cache["models"]:
                if m.id == model_id or m.opencode_spec == self._model_key(model_id):
                    return m
        return None

    def test_model(self, model_id: str, prompt: str) -> dict:
        provider = self._provider_of(model_id)
        prefix = f"{provider}/"
        bare_id = model_id[len(prefix):] if model_id.startswith(prefix) else model_id
        if provider == "huggingface":
            with self._lock:
                token = self._token
            if not token:
                raise ServiceError("Add your Hugging Face token in Settings first.")
            client = self._hf
        elif provider == "openrouter":
            with self._lock:
                token = self._or_token
            if not token:
                raise ServiceError("Add your free OpenRouter key in Settings first.")
            client = self._or
        else:
            raise ServiceError(
                "OpenCode built-in free models run through OpenCode, not the direct "
                "test API — use them from the Chat view instead.")
        prompt = (prompt or "").strip()
        if not prompt:
            raise ServiceError("Type a test prompt first.")
        messages = [
            {"role": "system", "content": TEST_SYSTEM_PROMPT},
            {"role": "user", "content": prompt},
        ]
        result = client.chat_completion(token, bare_id, messages)
        info = self._model_info(model_id)
        return {
            "model": model_id,
            "ok": True,
            "text": redact(result.text, [token]),
            "latency_ms": result.latency_ms,
            "prompt_tokens": result.prompt_tokens,
            "completion_tokens": result.completion_tokens,
            "approx_cost_usd": result.approx_cost_usd(info),
            "is_free": info.is_free if info else None,
        }

    def compare_models(self, model_ids: list[str], prompt: str) -> dict:
        ids = [m.strip() for m in (model_ids or []) if m and m.strip()]
        if not ids:
            raise ServiceError("Pick at least one model to test.")
        if len(ids) > 3:
            ids = ids[:3]
        self._append_activity("info", f"Testing {len(ids)} model(s) directly (no file access).")

        def one(model_id: str) -> dict:
            try:
                return self.test_model(model_id, prompt)
            except HFError as exc:
                return {"model": model_id, "ok": False, "error": exc.message,
                        "status": exc.status, "text": "", "latency_ms": None}
            except ServiceError as exc:
                return {"model": model_id, "ok": False, "error": str(exc),
                        "text": "", "latency_ms": None}

        with ThreadPoolExecutor(max_workers=len(ids)) as pool:
            results = list(pool.map(one, ids))
        return {"results": results}

    # -- OpenCode install ---------------------------------------------------------------
    def install_opencode(self) -> dict:
        npm = shutil.which("npm")
        if not npm:
            raise ServiceError(
                "Node.js (npm) wasn't found, which OpenCode needs for this install. "
                "Install Node.js LTS from nodejs.org, or download OpenCode from "
                "opencode.ai and set its path in Settings.")
        with self._lock:
            if self._installing:
                raise ServiceError("OpenCode installation is already running.")
            self._installing = True
        self._append_activity("info", "Installing OpenCode via npm (this can take a minute)…")

        def worker():
            try:
                cmd = wrap_windows_cmd(npm, ["install", "-g", "opencode-ai"])
                kwargs: dict = {}
                if self._runner._popen is subprocess.Popen and hasattr(subprocess, "CREATE_NO_WINDOW"):
                    kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
                proc = subprocess.Popen(
                    cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    universal_newlines=True, encoding="utf-8", errors="replace", **kwargs)
                assert proc.stdout is not None
                for line in proc.stdout:
                    line = line.strip()
                    if line:
                        self._append_activity("info", f"npm: {line[:200]}")
                proc.wait()
                if proc.returncode == 0:
                    self._append_activity("info", "OpenCode installed.")
                else:
                    self._append_activity("error", f"npm install failed (exit {proc.returncode}). "
                                                   "See Settings for manual install steps.")
            except Exception as exc:
                self._append_activity("error", f"OpenCode install failed: {exc}")
            finally:
                with self._lock:
                    self._installing = False
                    self._opencode_exe = self._find_exe(self._settings_store.get().opencode_path)
                self.detect_opencode(refresh=True)

        threading.Thread(target=worker, daemon=True).start()
        return {"ok": True, "installing": True}
