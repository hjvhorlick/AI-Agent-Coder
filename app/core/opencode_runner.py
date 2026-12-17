"""OpenCode integration: detection, auth/config wiring, task execution.

OpenCode (https://opencode.ai) is the coding engine — this app does not
reimplement it. We drive it non-interactively:

    opencode run --model huggingface/<model-id> --format json "<prompt>"

run inside the user's project folder. OpenCode natively supports
Hugging Face Inference Providers (provider id ``huggingface``), so the
token is supplied the same ways OpenCode itself supports them:

1. Environment variable ``HF_TOKEN`` in the child process (primary path,
   and the documented CI pattern), and
2. Merged into OpenCode's own ``auth.json`` — exactly what
   ``opencode auth login`` would write — so a token saved here also works
   if the user later opens OpenCode directly.

Because flags differ between OpenCode v1 (``opencode-ai`` npm package)
and v2 (``@opencode/cli``), we probe ``opencode run --help`` once and
only pass flags the installed binary actually supports.

All output lines are parsed defensively: the JSON event shapes have
shifted between versions, so unknown events degrade to readable
activity lines instead of errors.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

from .redact import redact

HF_PROVIDER_ID = "huggingface"


# ---------------------------------------------------------------------------
# Discovery
# ---------------------------------------------------------------------------

@dataclass
class OpenCodeInfo:
    found: bool
    path: str = ""
    version: str = ""
    major: int = 0
    flags: set[str] = field(default_factory=set)
    data_dir: str = ""
    config_dir: str = ""
    error: str = ""

    def supports(self, flag: str) -> bool:
        return flag in self.flags

    def to_dict(self) -> dict:
        return {
            "found": self.found,
            "path": self.path,
            "version": self.version,
            "major": self.major,
            "data_dir": self.data_dir,
            "config_dir": self.config_dir,
            "error": self.error,
        }


def default_data_dir(env: dict | None = None) -> Path:
    env = env or os.environ
    xdg = env.get("XDG_DATA_HOME")
    if xdg:
        return Path(xdg) / "opencode"
    return Path.home() / ".local" / "share" / "opencode"


def default_config_dir(env: dict | None = None) -> Path:
    env = env or os.environ
    xdg = env.get("XDG_CONFIG_HOME")
    if xdg:
        return Path(xdg) / "opencode"
    return Path.home() / ".config" / "opencode"


def candidate_paths(override: str = "", platform: str | None = None,
                    env: dict | None = None, which=None) -> list[str]:
    """Executable candidates in preference order (native builds first)."""
    platform = platform or sys.platform
    env = env or os.environ
    which = which or shutil.which
    out: list[str] = []
    if override:
        out.append(override)
    home = Path.home()
    if platform == "win32":
        out.append(str(home / ".opencode" / "bin" / "opencode.exe"))
        found = which("opencode")
        if found:
            out.append(found)
        appdata = env.get("APPDATA")
        if appdata:
            out.append(str(Path(appdata) / "npm" / "opencode.cmd"))
    else:
        found = which("opencode")
        if found:
            out.append(found)
        out.append(str(home / ".opencode" / "bin" / "opencode"))
        out.append(str(home / ".local" / "bin" / "opencode"))
    # de-dup, keep order
    seen: set[str] = set()
    result: list[str] = []
    for p in out:
        if p and p not in seen:
            seen.add(p)
            result.append(p)
    return result


def find_opencode(override: str = "", **kw) -> str | None:
    for cand in candidate_paths(override, **kw):
        if Path(cand).is_file():
            return cand
        # shutil.which results are already resolved by the OS lookup
        if cand == shutil.which("opencode") and cand:
            return cand
    return override or None


def wrap_windows_cmd(exe: str, args: list[str]) -> list[str]:
    """Batch shims (npm's opencode.cmd) need cmd /c on Windows."""
    if os.name == "nt" and str(exe).lower().endswith((".cmd", ".bat")):
        return ["cmd", "/c", str(exe), *args]
    return [str(exe), *args]


_VERSION_RE = re.compile(r"\b(\d+)\.(\d+)\.(\d+)\b")
_KNOWN_FLAGS = ["--auto", "--standalone", "--format", "--session", "--agent", "--model", "--dir", "--continue"]


class OpenCodeRunner:
    def __init__(self, popen_factory=subprocess.Popen):
        self._popen = popen_factory
        self._detect_cache: dict[str, OpenCodeInfo] = {}

    # -- probing ---------------------------------------------------------
    def _run_capture(self, exe: str, args: list[str], timeout: float = 20,
                     cwd: str | None = None) -> tuple[int, str]:
        cmd = wrap_windows_cmd(exe, args)
        kwargs: dict = {}
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = self._popen(
            cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            universal_newlines=True, encoding="utf-8", errors="replace", **kwargs,
        )
        try:
            out, _ = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            proc.kill()
            out, _ = proc.communicate()
            return proc.returncode or -1, out or ""
        return proc.returncode or 0, out or ""

    def detect(self, exe: str, refresh: bool = False) -> OpenCodeInfo:
        if not refresh and exe in self._detect_cache:
            return self._detect_cache[exe]
        info = OpenCodeInfo(found=False, path=exe,
                            data_dir=str(default_data_dir()),
                            config_dir=str(default_config_dir()))
        if not exe or not Path(exe).exists():
            info.error = "OpenCode executable not found."
            self._detect_cache[exe] = info
            return info
        try:
            rc, out = self._run_capture(exe, ["--version"])
            m = _VERSION_RE.search(out or "")
            if m:
                info.version = m.group(0)
                info.major = int(m.group(1))
            info.found = rc == 0 and bool(m)
            if not info.found:
                info.error = "OpenCode did not respond to --version."
        except Exception as exc:
            info.error = f"Could not run OpenCode ({type(exc).__name__})."
            self._detect_cache[exe] = info
            return info

        # Probe supported `run` flags so command lines adapt to v1/v2.
        try:
            _, help_out = self._run_capture(exe, ["run", "--help"])
            for flag in _KNOWN_FLAGS:
                if flag in help_out:
                    info.flags.add(flag)
        except Exception:
            pass
        # Model + format are core to our usage; assume present if help failed.
        info.flags.update({"--model", "--format"})

        # Ask the binary where it keeps data/config (v2); fall back to defaults.
        for sub, attr in (("data", "data_dir"), ("config", "config_dir")):
            try:
                rc, out = self._run_capture(exe, ["debug", "paths", sub], timeout=10)
                text = (out or "").strip().splitlines()
                if rc == 0 and text and Path(text[-1].strip()).is_absolute():
                    setattr(info, attr, text[-1].strip())
            except Exception:
                pass
        self._detect_cache[exe] = info
        return info

    # -- auth.json / opencode.json wiring --------------------------------
    @staticmethod
    def _load_json(path: Path) -> dict | None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            return data if isinstance(data, dict) else None
        except FileNotFoundError:
            return {}
        except Exception:
            return None  # e.g. JSONC with comments — leave untouched

    @staticmethod
    def _save_json(path: Path, data: dict) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)

    def ensure_auth(self, info: OpenCodeInfo, token: str,
                    provider: str = HF_PROVIDER_ID) -> list[str]:
        """Merge a provider credential into OpenCode's auth.json. Returns warnings."""
        if not token:
            return []
        path = Path(info.data_dir) / "auth.json"
        data = self._load_json(path)
        if data is None:
            return [f"OpenCode's {path.name} uses a format we can't safely edit; "
                    "the token is still passed to OpenCode via its environment."]
        data[provider] = {"type": "api", "key": token}
        self._save_json(path, data)
        return []

    def remove_auth(self, info: OpenCodeInfo, provider: str = HF_PROVIDER_ID) -> None:
        path = Path(info.data_dir) / "auth.json"
        data = self._load_json(path)
        if data is None or provider not in data:
            return
        del data[provider]
        if data:
            self._save_json(path, data)
        else:
            try:
                path.unlink()
            except FileNotFoundError:
                pass

    def ensure_model_config(self, info: OpenCodeInfo, model_id: str,
                            bill_to_org: str = "") -> list[str]:
        """Register the chosen model in OpenCode's global config.

        Built-in provider entries merge with the catalog on both v1
        (``provider``) and v2 (``providers``), so any Inference Providers
        model id becomes selectable even before it reaches models.dev.
        Only ever adds/updates our provider's entries; everything else in
        the user's config is preserved. Best-effort: warnings, never throws.
        """
        warnings: list[str] = []
        if not model_id:
            return warnings
        path = Path(info.config_dir) / "opencode.json"
        data = self._load_json(path)
        if data is None:
            return [f"OpenCode's {path.name} uses a format we can't safely edit; "
                    "the selected model is passed on the command line instead."]
        key = "providers" if info.major >= 2 else "provider"
        before = json.dumps(data, sort_keys=True)
        provider_cfg = data.setdefault(key, {}).setdefault(HF_PROVIDER_ID, {})
        models = provider_cfg.setdefault("models", {})
        if model_id not in models:
            models[model_id] = {"name": model_id.rsplit("/", 1)[-1]}
        if bill_to_org:
            if info.major >= 2:
                headers = provider_cfg.setdefault("headers", {})
            else:
                headers = provider_cfg.setdefault("options", {}).setdefault("headers", {})
            headers["X-HF-Bill-To"] = bill_to_org
        if json.dumps(data, sort_keys=True) != before:
            self._save_json(path, data)
        return warnings

    # -- command construction ---------------------------------------------
    def build_command(self, info: OpenCodeInfo, prompt: str, model_id: str = "",
                      agent: str = "build", session_id: str = "",
                      auto_approve: bool = True) -> list[str]:
        args: list[str] = [info.path, "run"]
        if info.supports("--standalone"):
            args.append("--standalone")
        if model_id and info.supports("--model"):
            # Accept a bare HF model id ("org/model") or a full OpenCode
            # spec ("huggingface/org/model", "opencode/big-pickle").
            known = (f"{HF_PROVIDER_ID}/", "opencode/", "openrouter/")
            spec = model_id if model_id.startswith(known) else f"{HF_PROVIDER_ID}/{model_id}"
            args += ["--model", spec]
        if agent and info.supports("--agent"):
            args += ["--agent", agent]
        if info.supports("--format"):
            args += ["--format", "json"]
        if session_id and info.supports("--session"):
            args += ["--session", session_id]
        if auto_approve and agent == "build" and info.supports("--auto"):
            args.append("--auto")
        args.append(prompt)
        return args

    def start(self, info: OpenCodeInfo, project_dir: str, prompt: str, *,
              model_id: str = "", agent: str = "build", session_id: str = "",
              token: str = "", auto_approve: bool = True,
              extra_env: dict | None = None,
              extra_secrets: list[str] | None = None) -> "RunHandle":
        cmd = self.build_command(info, prompt, model_id, agent, session_id, auto_approve)
        cmd = wrap_windows_cmd(cmd[0], cmd[1:])
        env = dict(os.environ)
        if token:
            env["HF_TOKEN"] = token
            env["HUGGING_FACE_HUB_TOKEN"] = token
        if extra_env:
            env.update(extra_env)
        kwargs: dict = {}
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = self._popen(
            cmd, cwd=project_dir, env=env, shell=False,
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            universal_newlines=True, encoding="utf-8", errors="replace", **kwargs,
        )
        secrets = ([token] if token else []) + list(extra_secrets or [])
        return RunHandle(proc, secrets=secrets)


# ---------------------------------------------------------------------------
# Event parsing
# ---------------------------------------------------------------------------

@dataclass
class RunEvent:
    kind: str  # text | tool | step | error | info
    text: str = ""
    tool: str = ""
    session_id: str = ""
    call_id: str = ""


def _dig_session(obj: dict, part: dict) -> str:
    for src in (obj, part):
        for key in ("sessionID", "sessionId", "session_id"):
            if src.get(key):
                return str(src[key])
    return ""


def _summarize_tool(tool: str, inp: dict) -> str:
    """One-line human summary of a tool call for the Activity panel."""
    if not isinstance(inp, dict):
        inp = {}
    def pick(*keys):
        for k in keys:
            v = inp.get(k)
            if v:
                return str(v)
        return ""
    if tool == "read":
        extra = ""
        if inp.get("offset"):
            extra += f" from line {inp['offset']}"
        if inp.get("limit"):
            extra += f" ({inp['limit']} lines)"
        return f"Read {pick('filePath', 'path', 'file')}{extra}".strip()
    if tool in ("edit", "write", "patch"):
        verb = "Wrote" if tool == "write" else "Edited"
        return f"{verb} {pick('filePath', 'path', 'file')}".strip()
    if tool == "bash":
        cmd = pick("command").replace("\n", " ")
        return f"Ran: {cmd[:140]}" + ("…" if len(cmd) > 140 else "")
    if tool == "grep":
        return f"Searched for '{pick('pattern')}'" + (f" in {pick('path')}" if pick("path") else "")
    if tool == "glob":
        return f"Found files matching '{pick('pattern')}'"
    if tool in ("list", "ls"):
        return f"Listed {pick('path') or '.'}"
    if tool == "task":
        return f"Sub-agent: {pick('description', 'prompt')[:100]}".strip()
    if tool == "webfetch":
        return f"Fetched {pick('url')[:120]}"
    # generic: tool name plus first useful string values
    bits = [str(v).replace("\n", " ")[:60] for v in inp.values()
            if isinstance(v, (str, int, float)) and str(v).strip()]
    return f"{tool}" + (f" {', '.join(bits[:2])}" if bits else "")


def parse_event_line(line: str) -> RunEvent | None:
    """Parse one line of `opencode run --format json` output. Tolerant by design."""
    line = (line or "").strip()
    if not line:
        return None
    try:
        obj = json.loads(line)
    except Exception:
        low = line.lower()
        kind = "error" if ("error" in low or "failed" in low) else "info"
        return RunEvent(kind=kind, text=line[:300])
    if not isinstance(obj, dict):
        return RunEvent(kind="info", text=str(obj)[:300])
    part = obj.get("part") if isinstance(obj.get("part"), dict) else {}
    etype = str(obj.get("type") or part.get("type") or "")
    ptype = str(part.get("type") or "")
    session_id = _dig_session(obj, part)

    if ptype == "text" and part.get("text"):
        return RunEvent("text", text=str(part["text"]), session_id=session_id)
    if ptype == "tool" or etype == "tool_use":
        tool = str(part.get("tool") or obj.get("tool") or "tool")
        state = part.get("state") if isinstance(part.get("state"), dict) else {}
        status = str(state.get("status") or "")
        text = _summarize_tool(tool, state.get("input") if isinstance(state.get("input"), dict) else {})
        if status == "error":
            text += " — failed"
        return RunEvent("tool", text=text, tool=tool, session_id=session_id,
                        call_id=str(part.get("callID") or state.get("callID") or f"{tool}:{status}"))
    if etype.startswith("step") or ptype.startswith("step"):
        step = part.get("step") or obj.get("step") or ""
        return RunEvent("step", text=f"Step {step}…" if step else "Working…",
                        session_id=session_id)
    if etype == "error" or ptype == "error":
        err = obj.get("error") or part.get("error") or {}
        msg = ""
        if isinstance(err, dict):
            msg = str((err.get("data") or {}).get("message") or err.get("message") or err.get("name") or "")
        return RunEvent("error", text=msg or "OpenCode reported an error.", session_id=session_id)
    if etype:
        return RunEvent("info", text=etype.replace("_", " "), session_id=session_id)
    return None


@dataclass
class RunResult:
    reply: str = ""
    session_id: str = ""
    returncode: int | None = None
    tool_calls: int = 0
    stopped: bool = False
    tail: list[str] = field(default_factory=list)  # last raw lines, for error display


class RunHandle:
    def __init__(self, proc, secrets: list[str] | None = None):
        self._proc = proc
        self._secrets = secrets or []
        self._stopped = False

    @property
    def proc(self):
        return self._proc

    def stop(self) -> None:
        self._stopped = True
        try:
            self._proc.terminate()
        except Exception:
            pass

    def stream(self, on_event) -> RunResult:
        """Read stdout line-by-line, emitting RunEvents. Blocks until exit."""
        result = RunResult()
        texts: list[str] = []
        seen_tools: set[str] = set()
        stdout = self._proc.stdout
        lines = stdout if stdout is not None else []
        for raw in lines:
            ev = parse_event_line(raw)
            if ev is None:
                continue
            ev.text = redact(ev.text, self._secrets)
            if ev.session_id:
                result.session_id = ev.session_id
            if ev.kind == "text":
                texts.append(ev.text)
            elif ev.kind == "tool":
                # OpenCode may re-emit a call on completion; show each once.
                key = ev.call_id or ev.text
                if key in seen_tools:
                    continue
                seen_tools.add(key)
                result.tool_calls += 1
            result.tail.append(ev.text)
            result.tail = result.tail[-20:]
            try:
                on_event(ev)
            except Exception:
                pass  # a broken UI callback must never kill a coding run
        try:
            rc = self._proc.wait()
        except Exception:
            rc = self._proc.returncode
        result.returncode = rc
        result.stopped = self._stopped or rc in (-15, 143)
        result.reply = "".join(texts).strip()
        return result
