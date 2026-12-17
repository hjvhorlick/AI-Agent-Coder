"""Loopback HTTP server: serves the UI and a small JSON API.

Security model: binds to 127.0.0.1 only, on an ephemeral port, and every
API call must carry a fresh per-launch random key. The key is prepended
to the app.js served to loopback clients (and accepted via the URL
fragment for the desktop shell); it stops other websites/origins from
driving the API, while the loopback bind is the network boundary. The HF
token never passes through this layer beyond the one-time "save token"
request body, and is never included in any response or log.
"""
from __future__ import annotations

import json
import secrets
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from .core.service import AppService, ServiceError

UI_DIR = Path(__file__).parent / "ui"
_MAX_BODY = 1_000_000

_STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.css": ("app.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


def make_handler(service: AppService, api_key: str):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "AICodingAssistant"

        # -- plumbing ---------------------------------------------------
        def log_message(self, fmt, *args):  # keep tokens/keys out of logs
            pass

        def _send(self, status: int, body: bytes, content_type: str):
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            # The served app.js embeds this launch's key — never let a
            # browser cache it across restarts (stale key -> 401s).
            self.send_header("Cache-Control", "no-store")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; img-src 'self' data:; connect-src 'self'",
            )
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _json(self, status: int, payload: dict):
            self._send(status, json.dumps(payload).encode("utf-8"), "application/json")

        def _error(self, status: int, message: str):
            self._json(status, {"error": message})

        def _authed(self) -> bool:
            return secrets.compare_digest(self.headers.get("X-AA-Key", ""), api_key)

        def _body_json(self) -> dict:
            length = int(self.headers.get("Content-Length") or 0)
            if length > _MAX_BODY:
                raise ServiceError("Request too large.")
            raw = self.rfile.read(length) if length else b"{}"
            try:
                data = json.loads(raw.decode("utf-8") or "{}")
            except Exception:
                raise ServiceError("Invalid JSON in request.")
            return data if isinstance(data, dict) else {}

        # -- GET ----------------------------------------------------------
        def do_GET(self):
            try:
                self._dispatch_get()
            except Exception as exc:  # never drop the connection silently
                try:
                    self._error(500, f"Unexpected error: {type(exc).__name__}: {exc}")
                except Exception:
                    pass

        def _dispatch_get(self):
            parsed = urlparse(self.path)
            path = parsed.path
            query = {k: v[0] for k, v in parse_qs(parsed.query).items()}
            if path == "/api/health":
                return self._json(200, {"ok": True})
            if path in _STATIC:
                filename, ctype = _STATIC[path]
                try:
                    data = (UI_DIR / filename).read_bytes()
                except FileNotFoundError:
                    return self._error(404, "UI asset missing.")
                if path == "/app.js":
                    # Hand this launch's API key to our own page only.
                    prefix = f'window.__AA_KEY__ = "{api_key}";\n'.encode()
                    data = prefix + data
                return self._send(200, data, ctype)
            if path == "/favicon.ico":
                return self._send(204, b"", "image/x-icon")
            if not path.startswith("/api/"):
                return self._error(404, "Not found.")
            if not self._authed():
                return self._error(401, "Missing or invalid app key.")
            if path == "/api/status":
                return self._json(200, service.get_status())
            if path == "/api/models":
                try:
                    return self._json(200, service.list_models(refresh=query.get("refresh") == "1"))
                except Exception as exc:
                    return self._error(502, str(exc))
            if path == "/api/project/tree":
                try:
                    return self._json(200, service.project_tree())
                except ServiceError as exc:
                    return self._error(400, str(exc))
            if path == "/api/project/file":
                try:
                    return self._json(200, service.read_project_file(query.get("path") or ""))
                except ServiceError as exc:
                    return self._error(400, str(exc))
            if path == "/api/preview/status":
                return self._json(200, service.preview_status())
            if path == "/api/poll":
                try:
                    since = int(query.get("activity_since") or 0)
                    msg_since = int(query.get("msg_since") or 0)
                except ValueError:
                    since, msg_since = 0, 0
                return self._json(200, service.poll(since, msg_since))
            return self._error(404, "Not found.")

        # -- POST -----------------------------------------------------------
        def do_POST(self):
            path = urlparse(self.path).path
            if not path.startswith("/api/"):
                return self._error(404, "Not found.")
            if not self._authed():
                return self._error(401, "Missing or invalid app key.")
            try:
                body = self._body_json()
                if path == "/api/token":
                    return self._json(200, service.save_token(str(body.get("token") or "")))
                if path == "/api/token/remove":
                    return self._json(200, service.remove_token())
                if path == "/api/token/validate":
                    return self._json(200, service.validate_saved_token())
                if path == "/api/openrouter-token":
                    return self._json(200, service.save_openrouter_token(str(body.get("token") or "")))
                if path == "/api/openrouter-token/remove":
                    return self._json(200, service.remove_openrouter_token())
                if path == "/api/openrouter-token/validate":
                    return self._json(200, service.validate_saved_openrouter_token())
                if path == "/api/model":
                    return self._json(200, service.select_model(str(body.get("model") or "")))
                if path == "/api/project":
                    return self._json(200, service.select_project(str(body.get("path") or "")))
                if path == "/api/project/pick":
                    picked = pick_folder_dialog()
                    if picked:
                        return self._json(200, service.select_project(picked))
                    return self._json(200, {"ok": False, "cancelled": True})
                if path == "/api/task":
                    return self._json(200, service.start_task(
                        str(body.get("prompt") or ""), body.get("agent")))
                if path == "/api/task/stop":
                    return self._json(200, service.stop_task())
                if path == "/api/preview/start":
                    return self._json(200, service.preview_start())
                if path == "/api/preview/stop":
                    return self._json(200, service.preview_stop())
                if path == "/api/settings":
                    return self._json(200, service.update_settings(body))
                if path == "/api/test":
                    return self._json(200, service.test_model(
                        str(body.get("model") or ""), str(body.get("prompt") or "")))
                if path == "/api/compare":
                    models = body.get("models") or []
                    return self._json(200, service.compare_models(
                        [str(m) for m in models], str(body.get("prompt") or "")))
                if path == "/api/opencode/detect":
                    path_value = body.get("path")
                    return self._json(200, service.detect_opencode(
                        str(path_value) if path_value is not None else None))
                if path == "/api/opencode/install":
                    return self._json(200, service.install_opencode())
            except ServiceError as exc:
                return self._error(400, str(exc))
            except Exception as exc:  # generic guard; message never contains secrets
                return self._error(502, f"Unexpected error: {type(exc).__name__}: {exc}")
            return self._error(404, "Not found.")

    return Handler


def pick_folder_dialog() -> str | None:
    """Native folder picker (Windows desktop). None if cancelled/unavailable."""
    try:
        import tkinter as tk
        from tkinter import filedialog

        root = tk.Tk()
        root.withdraw()
        root.call("wm", "attributes", ".", "-topmost", True)
        picked = filedialog.askdirectory(title="Choose your project folder")
        root.destroy()
        return picked or None
    except Exception:
        return None


class AppServer:
    def __init__(self, service: AppService, host: str = "127.0.0.1", port: int = 0):
        self._key = secrets.token_urlsafe(32)
        handler = make_handler(service, self._key)
        self._httpd = ThreadingHTTPServer((host, port), handler)
        self._httpd.daemon_threads = True
        self._thread: threading.Thread | None = None

    @property
    def port(self) -> int:
        return self._httpd.server_address[1]

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.port}/#k={self._key}"

    def start(self) -> None:
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def serve_forever(self) -> None:
        try:
            self._httpd.serve_forever()
        except KeyboardInterrupt:
            pass

    def shutdown(self) -> None:
        self._httpd.shutdown()
        self._httpd.server_close()


def create_server(service: AppService, port: int = 0, host: str = "127.0.0.1") -> AppServer:
    return AppServer(service, host=host, port=port)
