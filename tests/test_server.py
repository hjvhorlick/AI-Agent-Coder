import json
import sys
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from fake_doubles import FakeHFClient, FakeOpenRouterClient, FakePopenFactory  # noqa: E402
from app.core.opencode_runner import OpenCodeRunner  # noqa: E402
from app.core.secret_store import MemorySecretStore  # noqa: E402
from app.core.service import AppService  # noqa: E402
from app.core.settings import SettingsStore  # noqa: E402
from app.server import create_server  # noqa: E402


class TestServer(unittest.TestCase):
    def setUp(self):
        self._td = tempfile.TemporaryDirectory()
        tmp = Path(self._td.name)
        exe = tmp / "opencode"
        exe.write_text("#!/bin/sh\n", encoding="utf-8")
        self.service = AppService(
            settings_store=SettingsStore(data_dir=tmp),
            secret_store=MemorySecretStore(),
            hf_client=FakeHFClient(),
            openrouter_client=FakeOpenRouterClient(),
            runner=OpenCodeRunner(popen_factory=FakePopenFactory()),
        )
        self.service.detect_opencode(path=str(exe), refresh=True)
        self.server = create_server(self.service, port=0)
        self.server.start()
        self.base = f"http://127.0.0.1:{self.server.port}"
        self.key = self.server.url.split("#k=")[1]

    def tearDown(self):
        self.server.shutdown()
        self._td.cleanup()

    def call(self, method, path, body=None, key=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.base + path, data=data, method=method)
        req.add_header("Content-Type", "application/json")
        if key:
            req.add_header("X-AA-Key", key)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                return resp.status, resp.read().decode()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode()

    def test_health_needs_no_key(self):
        status, body = self.call("GET", "/api/health")
        self.assertEqual(status, 200)

    def test_api_requires_key(self):
        status, _ = self.call("GET", "/api/status")
        self.assertEqual(status, 401)
        status, _ = self.call("GET", "/api/status", key="wrong-key")
        self.assertEqual(status, 401)

    def test_status_with_key(self):
        status, body = self.call("GET", "/api/status", key=self.key)
        self.assertEqual(status, 200)
        data = json.loads(body)
        self.assertFalse(data["has_token"])

    def test_models_endpoint_after_load_status_still_works(self):
        # Regression guard: status must keep working once the model cache exists.
        status, body = self.call("GET", "/api/models", key=self.key)
        self.assertEqual(status, 200)
        self.assertIn("openai/gpt-oss-120b", body)
        status, body = self.call("GET", "/api/status", key=self.key)
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["settings"]["hf_model"], "opencode/big-pickle")

    def test_token_save_never_echoes_token(self):
        status, body = self.call("POST", "/api/token", {"token": "hf_topsecret999"}, key=self.key)
        self.assertEqual(status, 200)
        self.assertNotIn("hf_topsecret999", body)
        status, body = self.call("GET", "/api/status", key=self.key)
        self.assertNotIn("hf_topsecret999", body)

    def test_openrouter_token_save_never_echoes_key(self):
        status, body = self.call("POST", "/api/openrouter-token",
                                 {"token": "sk-or-topsecret999"}, key=self.key)
        self.assertEqual(status, 200)
        self.assertNotIn("sk-or-topsecret999", body)
        status, body = self.call("GET", "/api/status", key=self.key)
        self.assertTrue(json.loads(body)["has_openrouter_token"])
        self.assertNotIn("sk-or-topsecret999", body)

    def test_ui_assets_served(self):
        status, body = self.call("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn("AI Coding Assistant", body)
        status, body = self.call("GET", "/app.js")
        self.assertEqual(status, 200)
        self.assertIn("api(", body)

    def test_unknown_api_404_and_bad_project_400(self):
        status, _ = self.call("GET", "/api/nope", key=self.key)
        self.assertEqual(status, 404)
        status, body = self.call("POST", "/api/project",
                                 {"path": "/definitely/not/here"}, key=self.key)
        self.assertEqual(status, 400)
        self.assertIn("error", json.loads(body))


if __name__ == "__main__":
    unittest.main()
