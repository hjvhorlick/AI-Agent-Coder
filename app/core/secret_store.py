"""Secure storage for the Hugging Face access token.

Preference order:
1. Windows DPAPI (CryptProtectData) — encrypted with the current Windows
   user's keys, stdlib ctypes only, works in the packaged exe with no
   extra service. This is what real Windows users get.
2. OS keychain via the optional ``keyring`` package (macOS/Linux dev).
3. A plain file with owner-only permissions — DEVELOPMENT ONLY fallback
   for machines with neither DPAPI nor keyring. The UI warns in this case.

The token itself is never returned to the frontend by the server; the
store is only used inside the Python backend.
"""
from __future__ import annotations

import base64
import ctypes
import os
import sys
from pathlib import Path
from typing import Protocol

if sys.platform == "win32":  # pragma: no cover - exercised on Windows
    from ctypes import wintypes

    class _DataBlob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD),
                    ("pbData", ctypes.POINTER(ctypes.c_byte))]
else:  # keep the name defined for type checkers on other platforms
    _DataBlob = None  # type: ignore[assignment]


DEFAULT_KEY = "hf-token"
OPENROUTER_KEY = "openrouter"


class SecretStore(Protocol):
    """Named secret slots (default: the Hugging Face token)."""
    def get(self, key: str = DEFAULT_KEY) -> str | None: ...
    def set(self, value: str, key: str = DEFAULT_KEY) -> None: ...
    def delete(self, key: str = DEFAULT_KEY) -> None: ...
    def has(self, key: str = DEFAULT_KEY) -> bool: ...
    @property
    def description(self) -> str: ...


class MemorySecretStore:
    """For tests and ephemeral sessions."""

    def __init__(self):
        self._values: dict[str, str] = {}

    def get(self, key: str = DEFAULT_KEY):
        return self._values.get(key)

    def set(self, value: str, key: str = DEFAULT_KEY) -> None:
        self._values[key] = value

    def delete(self, key: str = DEFAULT_KEY) -> None:
        self._values.pop(key, None)

    def has(self, key: str = DEFAULT_KEY) -> bool:
        return key in self._values

    @property
    def description(self) -> str:
        return "kept in memory only (this session)"


class DpapiSecretStore:  # pragma: no cover - Windows only
    """Encrypts the token with Windows DPAPI (per-user)."""

    def __init__(self, path: Path):
        self._path = Path(path)  # default slot file (hf-token.dpapi)
        self._crypt32 = ctypes.windll.crypt32  # type: ignore[attr-defined]
        self._kernel32 = ctypes.windll.kernel32  # type: ignore[attr-defined]
        # Explicit signatures matter: without them ctypes passes the
        # description string as ANSI bytes, but the API expects LPCWSTR.
        blob_ptr = ctypes.POINTER(_DataBlob)
        self._crypt32.CryptProtectData.argtypes = [
            blob_ptr, ctypes.c_wchar_p, blob_ptr, ctypes.c_void_p,
            ctypes.c_void_p, wintypes.DWORD, blob_ptr,
        ]
        self._crypt32.CryptProtectData.restype = wintypes.BOOL
        self._crypt32.CryptUnprotectData.argtypes = [
            blob_ptr, ctypes.POINTER(ctypes.c_wchar_p), blob_ptr,
            ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, blob_ptr,
        ]
        self._crypt32.CryptUnprotectData.restype = wintypes.BOOL
        self._kernel32.LocalFree.argtypes = [ctypes.c_void_p]
        self._kernel32.LocalFree.restype = ctypes.c_void_p

    @property
    def description(self) -> str:
        return "encrypted with Windows DPAPI (tied to your Windows login)"

    @staticmethod
    def _blob(data: bytes):
        # Caller must keep the buffer alive while the blob is in use.
        buf = (ctypes.c_byte * len(data)).from_buffer_copy(data)
        blob = _DataBlob(len(data), ctypes.cast(buf, ctypes.POINTER(ctypes.c_byte)))
        return blob, buf

    def _protect(self, data: bytes) -> bytes:
        blob_in, _buf = self._blob(data)
        blob_out = _DataBlob()
        ok = self._crypt32.CryptProtectData(
            ctypes.byref(blob_in), "AI Coding Assistant HF token", None, None, None, 0, ctypes.byref(blob_out)
        )
        if not ok:
            raise OSError("Windows DPAPI encryption failed")
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            self._kernel32.LocalFree(blob_out.pbData)

    def _unprotect(self, data: bytes) -> bytes:
        blob_in, _buf = self._blob(data)
        blob_out = _DataBlob()
        ok = self._crypt32.CryptUnprotectData(
            ctypes.byref(blob_in), None, None, None, None, 0, ctypes.byref(blob_out)
        )
        if not ok:
            raise OSError("Windows DPAPI decryption failed (token may belong to another Windows user)")
        try:
            return ctypes.string_at(blob_out.pbData, blob_out.cbData)
        finally:
            self._kernel32.LocalFree(blob_out.pbData)

    def _path_for(self, key: str) -> Path:
        if key == DEFAULT_KEY:
            return self._path
        safe = "".join(c if c.isalnum() or c in "-_" else "-" for c in key)
        return self._path.parent / f"{safe}.dpapi"

    def get(self, key: str = DEFAULT_KEY) -> str | None:
        path = self._path_for(key)
        if not path.exists():
            return None
        raw = base64.b64decode(path.read_bytes())
        return self._unprotect(raw).decode("utf-8")

    def set(self, value: str, key: str = DEFAULT_KEY) -> None:
        path = self._path_for(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        blob = base64.b64encode(self._protect(value.encode("utf-8")))
        tmp = path.with_suffix(".tmp")
        tmp.write_bytes(blob)
        os.replace(tmp, path)

    def delete(self, key: str = DEFAULT_KEY) -> None:
        try:
            self._path_for(key).unlink()
        except FileNotFoundError:
            pass

    def has(self, key: str = DEFAULT_KEY) -> bool:
        return self._path_for(key).exists()


class KeyringSecretStore:
    """OS keychain via the optional keyring package."""

    SERVICE = "ai-coding-assistant"

    def __init__(self):
        import keyring  # lazy: optional dependency
        self._keyring = keyring

    @property
    def description(self) -> str:
        return "your operating system's credential store"

    def get(self, key: str = DEFAULT_KEY):
        return self._keyring.get_password(self.SERVICE, key)

    def set(self, value: str, key: str = DEFAULT_KEY) -> None:
        self._keyring.set_password(self.SERVICE, key, value)

    def delete(self, key: str = DEFAULT_KEY) -> None:
        try:
            self._keyring.delete_password(self.SERVICE, key)
        except Exception:
            pass

    def has(self, key: str = DEFAULT_KEY) -> bool:
        return self.get(key) is not None


class PlainFileSecretStore:
    """Last resort for development machines. NOT encrypted."""

    def __init__(self, path: Path):
        self._path = Path(path)

    @property
    def description(self) -> str:
        return "development fallback file (NOT encrypted — use Windows DPAPI on Windows)"

    def _path_for(self, key: str) -> Path:
        if key == DEFAULT_KEY:
            return self._path
        safe = "".join(c if c.isalnum() or c in "-_" else "-" for c in key)
        return self._path.parent / f"{safe}.txt"

    def get(self, key: str = DEFAULT_KEY):
        path = self._path_for(key)
        if not path.exists():
            return None
        return path.read_text(encoding="utf-8").strip() or None

    def set(self, value: str, key: str = DEFAULT_KEY) -> None:
        path = self._path_for(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(value, encoding="utf-8")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)

    def delete(self, key: str = DEFAULT_KEY) -> None:
        try:
            self._path_for(key).unlink()
        except FileNotFoundError:
            pass

    def has(self, key: str = DEFAULT_KEY) -> bool:
        return self._path_for(key).exists()


def default_store(data_dir: Path, platform: str | None = None) -> SecretStore:
    """Pick the best available store for this platform."""
    platform = platform or sys.platform
    if platform == "win32":
        return DpapiSecretStore(Path(data_dir) / "hf-token.dpapi")
    try:
        return KeyringSecretStore()
    except Exception:
        return PlainFileSecretStore(Path(data_dir) / "hf-token.txt")
