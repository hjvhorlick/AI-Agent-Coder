"""PyInstaller entry point (packaged builds).

Kept at repo root so the app package imports work in the frozen exe.
Source runs use ``python -m app`` instead.
"""
import sys

from app.__main__ import main

if __name__ == "__main__":
    sys.exit(main())
