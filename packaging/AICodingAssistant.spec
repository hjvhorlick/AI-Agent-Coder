# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller spec: builds dist/AICodingAssistant/AICodingAssistant.exe.

Run from the repo root on Windows:  pyinstaller packaging\AICodingAssistant.spec
(see build_windows.bat, which does this for you.)
"""
import os

from PyInstaller.utils.hooks import collect_all

ROOT = os.path.abspath(os.path.join(SPECPATH, ".."))  # noqa: F821 - SPECPATH is injected by PyInstaller

datas = [(os.path.join(ROOT, "app", "ui"), os.path.join("app", "ui"))]
binaries = []
hiddenimports = []

# Bundle PyWebView (desktop window) and its platform backends.
try:
    w_datas, w_binaries, w_hidden = collect_all("webview")
    datas += w_datas
    binaries += w_binaries
    hiddenimports += w_hidden
except Exception:
    hiddenimports += ["webview", "webview.platforms.edgechromium", "webview.platforms.winforms"]

a = Analysis(
    [os.path.join(ROOT, "launcher.py")],
    pathex=[ROOT],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=["tkinter.test", "test", "unittest"],
    noarchive=False,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="AICodingAssistant",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,  # windowed: end users never see a terminal
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="AICodingAssistant",
)
