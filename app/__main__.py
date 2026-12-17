"""Entry point.

    python -m app                # desktop window if available, else browser
    python -m app --browser      # serve UI, open default browser
    python -m app --no-browser   # serve UI only (dev/sandbox; URL printed)
    python -m app --port 8765    # fixed port (default: ephemeral)

On Windows the packaged build runs this with --desktop inside a windowed
(PyInstaller) process, so end users never touch a terminal.
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .core.secret_store import default_store
from .core.service import AppService
from .core.settings import SettingsStore, app_data_dir
from .server import create_server
from .desktop import open_browser, run_desktop


def build_service(data_dir: Path | None = None, host: str = "127.0.0.1") -> AppService:
    data_dir = Path(data_dir) if data_dir else app_data_dir()
    return AppService(
        settings_store=SettingsStore(data_dir=data_dir),
        secret_store=default_store(data_dir),
        preview_host=host,
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="ai-coding-assistant",
                                     description="AI Coding Assistant (OpenCode + Hugging Face)")
    parser.add_argument("--browser", action="store_true", help="open in the default browser")
    parser.add_argument("--desktop", action="store_true", help="force desktop window (PyWebView)")
    parser.add_argument("--no-browser", action="store_true", help="serve only; print the URL")
    parser.add_argument("--port", type=int, default=0, help="port to bind (default: random free port)")
    parser.add_argument("--host", default="127.0.0.1",
                        help="address to bind (default loopback only; use 0.0.0.0 only for a trusted preview/dev host)")
    parser.add_argument("--data-dir", default="", help="override per-user data directory")
    args = parser.parse_args(argv)

    data_dir = Path(args.data_dir).expanduser() if args.data_dir else None
    service = build_service(data_dir, host=args.host)
    server = create_server(service, port=args.port, host=args.host)
    server.start()

    print(f"AI Coding Assistant running at {server.url}", flush=True)

    if args.no_browser:
        server.serve_forever()
        return 0

    if args.desktop or not args.browser:
        if run_desktop(server.url):
            server.shutdown()
            return 0
        # PyWebView/WebView2 unavailable — fall back to the browser.
        print("Desktop window unavailable; opening in your browser instead.", flush=True)
    open_browser(server.url)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    sys.exit(main())
