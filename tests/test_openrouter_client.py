import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from fake_doubles import FakeOpener  # noqa: E402
from app.core.hf_client import HFError  # noqa: E402
from app.core.openrouter_client import OpenRouterClient, parse_openrouter_payload  # noqa: E402

PAYLOAD = {"data": [
    {"id": "z-ai/glm-5.3:free", "context_length": 1048576,
     "architecture": {"modality": "text->text"},
     "pricing": {"prompt": "0", "completion": "0"},
     "supported_parameters": ["tools", "temperature"]},
    {"id": "z-ai/glm-5.3", "context_length": 1048576,
     "architecture": {"modality": "text->text"},
     "pricing": {"prompt": "0.000001", "completion": "0.000002"},
     "supported_parameters": ["tools"]},
    {"id": "some/zero-priced-not-free", "context_length": 32000,
     "architecture": {"modality": "text->text"},
     "pricing": {"prompt": "0", "completion": "0"},
     "supported_parameters": []},
    {"id": "some/embed:free", "context_length": 8192,
     "architecture": {"modality": "text->embedding"},
     "pricing": {"prompt": "0", "completion": "0"},
     "supported_parameters": []},
]}


class TestParse(unittest.TestCase):
    def test_only_colon_free_text_models_kept(self):
        models = parse_openrouter_payload(PAYLOAD)
        self.assertEqual([m.id for m in models], ["z-ai/glm-5.3:free"])
        m = models[0]
        self.assertEqual(m.provider, "openrouter")
        self.assertEqual(m.opencode_spec, "openrouter/z-ai/glm-5.3:free")
        self.assertTrue(m.is_free)
        self.assertTrue(m.supports_tools)
        self.assertEqual(m.context_length, 1048576)
        self.assertEqual(m.best_input_price, 0.0)

    def test_empty_payload(self):
        self.assertEqual(parse_openrouter_payload(None), [])
        self.assertEqual(parse_openrouter_payload({"data": []}), [])


class TestClient(unittest.TestCase):
    def test_list_models_hits_openrouter_base(self):
        opener = FakeOpener({"/v1/models": (200, PAYLOAD)})
        client = OpenRouterClient(opener=opener)
        models = client.list_models()
        self.assertEqual(len(models), 1)
        self.assertIn("openrouter.ai", opener.requests[0].full_url)

    def test_validate_key(self):
        opener = FakeOpener({"/auth/key": (200, {"data": {"label": "my key"}})})
        client = OpenRouterClient(opener=opener)
        self.assertEqual(client.validate_key("sk-or-x")["label"], "my key")
        self.assertEqual(opener.requests[0].headers.get("Authorization"), "Bearer sk-or-x")

    def test_validate_key_401(self):
        opener = FakeOpener({"/auth/key": (401, {})})
        client = OpenRouterClient(opener=opener)
        with self.assertRaises(HFError) as ctx:
            client.validate_key("sk-or-bad")
        self.assertEqual(ctx.exception.status, 401)

    def test_chat_uses_openai_shape(self):
        opener = FakeOpener({"/chat/completions": (200, {
            "choices": [{"message": {"content": "hello"}}],
            "usage": {"prompt_tokens": 3, "completion_tokens": 1},
        })})
        client = OpenRouterClient(opener=opener)
        result = client.chat_completion("sk-or-x", "z-ai/glm-5.3:free",
                                        [{"role": "user", "content": "hi"}])
        self.assertEqual(result.text, "hello")
        body = json.loads(opener.requests[0].data.decode())
        self.assertEqual(body["model"], "z-ai/glm-5.3:free")


if __name__ == "__main__":
    unittest.main()
