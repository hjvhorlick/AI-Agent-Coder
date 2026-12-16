"""Desktop shell (Windows): a native window hosting the local UI.

Uses PyWebView, which renders with Microsoft Edge WebView2 — preinstalled
on Windows 10/11 — instead of shipping a whole browser engine like
Electron does. That's what keeps the app lightweight. If PyWebView (or
WebView2) is unavailable we fall back to opening the same UI in the
user's default browser.
"""
from __future__ import annotations

import webbrowser


def run_desktop(url: str, title: str = "AI Coding Assistant") -> bool:
    """Show the window. Returns False if the desktop shell is unavailable."""
    try:
        import webview  # pywebview
    except Exception:
        return False
    try:
        window = webview.create_window(
            title,
            url=url,
            width=1280,
            height=840,
            min_size=(900, 600),
            background_color="#0f1115",
        )
        webview.start(gui="edgechromium" if _is_windows() else None)
        return window is not None
    except Exception:
        return False


def _is_windows() -> bool:
    import sys
    return sys.platform == "win32"


def open_browser(url: str) -> None:
    webbrowser.open(url)
