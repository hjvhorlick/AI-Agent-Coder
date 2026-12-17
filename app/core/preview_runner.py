"""Live preview runner for the user's project.

Two modes, chosen automatically:
* **static** — the project (or its ``public/`` / ``dist/`` folder) contains
  an ``index.html``: serve that folder on a loopback port.
* **npm** — ``package.json`` has a ``dev`` / ``start`` / ``preview`` script:
  run it and watch its output for the URL it prints (Vite/Next/etc.).

The UI polls ``status()``; logs are kept (capped) for the Activity strip
so the user can see exactly what the preview server is doing.
"""
from __future__ import annotations

import functools
import json
import re
import shutil
import subprocess
import threading
import time
from collections import deque
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from .opencode_runner import wrap_windows_cmd

_URL_RE = re.compile(r"https?://(?:localhost|127\.0\.0\.1)(?::\d+)?[^\s\"'<>]*")
_START_TIMEOUT = 60.0
_MAX_LOGS = 100


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


class PreviewRunner:
    def __init__(self, popen_factory=subprocess.Popen, host: str = "127.0.0.1"):
        self._popen = popen_factory
        self._host = host
        self._lock = threading.Lock()
        self._state = "idle"  # idle|starting|running|error|stopped
        self._mode = ""
        self._url = ""
        self._error = ""
        self._project = ""
        self._logs: deque[str] = deque(maxlen=_MAX_LOGS)
        self._proc = None
        self._server: ThreadingHTTPServer | None = None
        self._started_at = 0.0

    # -- lifecycle --------------------------------------------------------
    def start(self, project_dir: str) -> dict:
        self.stop()
        project = Path(project_dir)
        with self._lock:
            self._project = str(project)
            self._logs.clear()
            self._url = ""
            self._error = ""
            self._started_at = time.monotonic()

        static_root = self._find_static_root(project)
        if static_root is not None:
            return self._start_static(static_root)

        script = self._npm_script(project)
        if script is not None:
            return self._start_npm(project, script)

        with self._lock:
            self._state = "error"
            self._error = (
                "No preview found in this project. Add an index.html, or a "
                "package.json with a \"dev\"/\"start\" script, then try again.")
        return self.status()

    def stop(self) -> dict:
        with self._lock:
            proc, server = self._proc, self._server
            self._proc = self._server = None
            if self._state in ("starting", "running"):
                self._state = "stopped"
        if proc is not None:
            try:
                proc.terminate()
            except Exception:
                pass
        if server is not None:
            try:
                server.shutdown()
                server.server_close()
            except Exception:
                pass
        return self.status()

    def status(self) -> dict:
        with self._lock:
            if (self._state == "starting"
                    and time.monotonic() - self._started_at > _START_TIMEOUT):
                self._state = "error"
                self._error = ("Preview didn't start within 60 seconds — "
                               "see the log below for details.")
            return {
                "state": self._state,
                "mode": self._mode,
                "url": self._url,
                "error": self._error,
                "project": self._project,
                "logs": list(self._logs),
            }

    # -- modes --------------------------------------------------------------
    @staticmethod
    def _find_static_root(project: Path) -> Path | None:
        for cand in (project, project / "public", project / "dist"):
            if (cand / "index.html").is_file():
                return cand
        return None

    @staticmethod
    def _npm_script(project: Path) -> str | None:
        pkg = project / "package.json"
        if not pkg.is_file():
            return None
        try:
            scripts = (json.loads(pkg.read_text(encoding="utf-8")) or {}).get("scripts") or {}
        except Exception:
            return None
        for name in ("dev", "start", "preview", "serve"):
            if name in scripts:
                return name
        return None

    def _start_static(self, root: Path) -> dict:
        handler = functools.partial(_QuietHandler, directory=str(root))
        server = ThreadingHTTPServer((self._host, 0), handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        display_host = "127.0.0.1"  # URL host hint; UI may rewrite for proxied previews
        with self._lock:
            self._server = server
            self._state = "running"
            self._mode = "static"
            self._url = f"http://{display_host}:{port}/"
            self._logs.append(f"Serving {root} at {self._url}")
        return self.status()

    def _start_npm(self, project: Path, script: str) -> dict:
        npm = shutil.which("npm")
        if not npm:
            with self._lock:
                self._state = "error"
                self._error = ("Found package.json but Node.js/npm is not installed. "
                               "Install Node.js LTS from nodejs.org, then try again.")
            return self.status()
        cmd = wrap_windows_cmd(npm, ["run", script])
        kwargs: dict = {}
        import os
        if os.name == "nt":
            kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        try:
            proc = self._popen(
                cmd, cwd=str(project), stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, universal_newlines=True,
                encoding="utf-8", errors="replace", **kwargs)
        except Exception as exc:
            with self._lock:
                self._state = "error"
                self._error = f"Could not start '{script}': {type(exc).__name__}"
            return self.status()
        with self._lock:
            self._proc = proc
            self._state = "starting"
            self._mode = f"npm:{script}"
            self._logs.append(f"Running: npm run {script}")
        threading.Thread(target=self._pump, args=(proc,), daemon=True).start()
        return self.status()

    def _pump(self, proc) -> None:
        try:
            if proc.stdout is not None:
                for line in proc.stdout:
                    line = line.rstrip()
                    if not line:
                        continue
                    with self._lock:
                        self._logs.append(line)
                        if not self._url:
                            m = _URL_RE.search(line)
                            if m:
                                self._url = m.group(0)
                                self._state = "running"
            rc = proc.wait()
        except Exception:
            rc = -1
        with self._lock:
            if self._proc is proc and self._state in ("starting", "running") and not self._url:
                self._state = "error"
                self._error = f"Preview process exited (code {rc}) before serving a URL. See log."
            elif self._proc is proc:
                self._proc = None
