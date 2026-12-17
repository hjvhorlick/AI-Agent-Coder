import io
import json
import sys
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from fake_doubles import FakeHFClient, FakeOpenRouterClient, FakePopenFactory  # noqa: E402
from app.core.opencode_runner import OpenCodeRunner  # noqa: E402
from app.core.preview_runner import PreviewRunner  # noqa: E402
from app.core.secret_store import MemorySecretStore  # noqa: E402
from app.core.service import AppService, ServiceError  # noqa: E402
from app.core.settings import SettingsStore  # noqa: E402


def wait_until(predicate, timeout=6.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.05)
    return predicate()


class FakeNpmProc:
    def __init__(self, lines):
        self.stdout = io.StringIO("\n".join(lines) + "\n")
        self.returncode = 0
        self.terminated = False

    def wait(self):
        return 0

    def terminate(self):
        self.terminated = True


class TestPreviewRunner(unittest.TestCase):
    def test_static_preview_serves_index(self):
        with tempfile.TemporaryDirectory() as td:
            Path(td, "index.html").write_text("<h1>hello preview</h1>", encoding="utf-8")
            runner = PreviewRunner()
            status = runner.start(td)
            try:
                self.assertEqual(status["state"], "running")
                self.assertEqual(status["mode"], "static")
                with urllib.request.urlopen(status["url"], timeout=5) as resp:
                    self.assertIn("hello preview", resp.read().decode())
            finally:
                runner.stop()
            self.assertEqual(runner.status()["state"], "stopped")

    def test_no_preview_found(self):
        with tempfile.TemporaryDirectory() as td:
            runner = PreviewRunner()
            status = runner.start(td)
            self.assertEqual(status["state"], "error")
            self.assertIn("No preview found", status["error"])

    def test_npm_preview_parses_url_from_output(self):
        with tempfile.TemporaryDirectory() as td:
            Path(td, "package.json").write_text(
                json.dumps({"scripts": {"dev": "vite"}}), encoding="utf-8")
            proc = FakeNpmProc(["  VITE ready", "  ➜  Local:   http://localhost:5173/"])
            runner = PreviewRunner(popen_factory=lambda cmd, **kw: proc)
            # which('npm') may or may not exist in the test env; the runner
            # checks it before spawning, so skip when npm is truly absent.
            import shutil
            if shutil.which("npm") is None:
                self.skipTest("npm not installed in this environment")
            status = runner.start(td)
            self.assertTrue(wait_until(lambda: runner.status()["url"] == "http://localhost:5173/"))
            self.assertEqual(runner.status()["state"], "running")


class TestProjectExplorer(unittest.TestCase):
    def make_service(self, td):
        tmp = Path(td)
        project = tmp / "proj"
        (project / "src").mkdir(parents=True)
        (project / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
        (project / "index.html").write_text("<p>home</p>", encoding="utf-8")
        (project / "node_modules").mkdir()
        (project / "node_modules" / "junk.js").write_text("x", encoding="utf-8")
        (project / ".env").write_text("SECRET=1", encoding="utf-8")
        (project / "bin.dat").write_bytes(b"\x00\x01\x02")
        exe = tmp / "opencode"
        exe.write_text("#!/bin/sh\n", encoding="utf-8")
        service = AppService(
            settings_store=SettingsStore(data_dir=tmp),
            secret_store=MemorySecretStore(),
            hf_client=FakeHFClient(),
            openrouter_client=FakeOpenRouterClient(),
            runner=OpenCodeRunner(popen_factory=FakePopenFactory()),
        )
        service.detect_opencode(path=str(exe), refresh=True)
        service.select_project(str(project))
        return service, project

    def test_tree_skips_noise_and_secrets(self):
        with tempfile.TemporaryDirectory() as td:
            service, _ = self.make_service(td)
            tree = service.project_tree()
            flat = json.dumps(tree)
            self.assertIn("main.py", flat)
            self.assertIn("index.html", flat)
            self.assertNotIn("node_modules", flat)
            self.assertNotIn(".env", flat)

    def test_read_file_and_traversal_guard(self):
        with tempfile.TemporaryDirectory() as td:
            service, _ = self.make_service(td)
            data = service.read_project_file("src/main.py")
            self.assertEqual(data["content"], "print('hi')\n")
            with self.assertRaises(ServiceError):
                service.read_project_file("../outside.txt")
            with self.assertRaises(ServiceError):
                service.read_project_file("bin.dat")  # binary / null bytes

    def test_preview_start_static_via_service(self):
        with tempfile.TemporaryDirectory() as td:
            service, _ = self.make_service(td)
            status = service.preview_start()
            try:
                self.assertEqual(status["state"], "running")
                self.assertEqual(status["mode"], "static")
            finally:
                service.preview_stop()


if __name__ == "__main__":
    unittest.main()
