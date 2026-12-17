"""Non-secret settings persistence (model, project, toggles).

Secrets never live here — see secret_store.py. Written atomically.
"""
from __future__ import annotations

import json
import os
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path


def app_data_dir(platform: str | None = None, env: dict | None = None) -> Path:
    """Per-user app data directory for the current platform."""
    platform = platform or sys.platform
    env = env if env is not None else os.environ
    if platform == "win32":
        base = env.get("APPDATA") or str(Path.home() / "AppData" / "Roaming")
        return Path(base) / "AICodingAssistant"
    if platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "AICodingAssistant"
    base = env.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(base) / "ai-coding-assistant"


@dataclass
class Settings:
    hf_model: str = "auto/free"  # sentinel: app auto-picks an available FREE model per task
    project_dir: str = ""
    agent: str = "build"  # "build" (edits files) | "plan" (read-only)
    bill_to_org: str = ""  # optional X-HF-Bill-To organisation
    opencode_path: str = ""  # optional explicit opencode executable
    auto_approve: bool = True  # pass --auto when OpenCode supports it

    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict) -> "Settings":
        known = {f for f in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in (data or {}).items() if k in known})


class SettingsStore:
    def __init__(self, path: Path | None = None, data_dir: Path | None = None):
        self._path = Path(path) if path else (Path(data_dir) / "settings.json" if data_dir else app_data_dir() / "settings.json")
        self._settings = self._load()

    @property
    def path(self) -> Path:
        return self._path

    def _load(self) -> Settings:
        try:
            data = json.loads(self._path.read_text(encoding="utf-8"))
            settings = Settings.from_dict(data if isinstance(data, dict) else {})
        except Exception:
            settings = Settings()
        if not settings.hf_model:
            # Fresh/legacy stores: Auto FREE mode is the intended default.
            settings.hf_model = "auto/free"
        return settings

    def get(self) -> Settings:
        return self._settings

    def update(self, **changes) -> Settings:
        for key, value in changes.items():
            if hasattr(self._settings, key):
                setattr(self._settings, key, value)
        self.save()
        return self._settings

    def save(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".tmp")
        tmp.write_text(json.dumps(self._settings.to_dict(), indent=2), encoding="utf-8")
        os.replace(tmp, self._path)
