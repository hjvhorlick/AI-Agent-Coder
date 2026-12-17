import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from fake_doubles import FakeOpener, load_fixture_models  # noqa: E402
from app.core.hf_client import (  # noqa: E402
    HFClient,
    HFError,
    parse_models_payload,
    rank_models,
)


class TestModelParsing(unittest.TestCase):
    def setUp(self):
        self.models = {m.id: m for m in load_fixture_models()}

    def test_is_free_via_flag(self):
        self.assertTrue(self.models["openai/gpt-oss-120b"].is_free)

    def test_is_free_via_zero_pricing(self):
        self.assertTrue(self.models["some/chat-model"].is_free)

    def test_paid_model_not_free(self):
        self.assertFalse(self.models["Qwen/Qwen2.5-Coder-32B-Instruct"].is_free)

    def test_pricing_known_distinguishes_offline_fallback(self):
        from app.core.hf_client import ModelInfo
        offline = ModelInfo(id="org/model")  # no providers fetched
        self.assertFalse(offline.pricing_known)
        self.assertFalse(offline.is_free)
        self.assertTrue(self.models["Qwen/Qwen2.5-Coder-32B-Instruct"].pricing_known)
        self.assertIn("pricing_known", offline.to_dict())

    def test_supports_tools(self):
        self.assertTrue(self.models["Qwen/Qwen2.5-Coder-32B-Instruct"].supports_tools)
        self.assertFalse(self.models["some/chat-model"].supports_tools)

    def test_best_prices_ignore_dead_providers(self):
        m = self.models["Qwen/Qwen2.5-Coder-32B-Instruct"]
        self.assertEqual(m.best_output_price, 0.07)
        self.assertEqual(len(m.live_providers), 1)

    def test_ranking_free_and_tools_first_then_cheapest(self):
        ids = [m.id for m in load_fixture_models()]
        self.assertEqual(ids, [
            "openai/gpt-oss-120b",                 # free + tools
            "some/chat-model",                     # free, no tools
            "Qwen/Qwen2.5-Coder-32B-Instruct",     # paid, tools, cheap
            "expensive/big-model",                 # paid, tools, pricey
        ])

    def test_parse_tolerates_junk(self):
        self.assertEqual(parse_models_payload(None), [])
        self.assertEqual(parse_models_payload({"data": [{"no_id": 1}, "x"]}), [])


class TestChatCompletion(unittest.TestCase):
    def test_parses_openai_shape_and_sends_auth(self):
        opener = FakeOpener({"/chat/completions": (200, {
            "choices": [{"message": {"content": "hello world"}}],
            "usage": {"prompt_tokens": 11, "completion_tokens": 7},
        })})
        client = HFClient(opener=opener)
        result = client.chat_completion("hf_secret", "some/model",
                                        [{"role": "user", "content": "hi"}])
        self.assertEqual(result.text, "hello world")
        self.assertEqual(result.prompt_tokens, 11)
        req = opener.requests[0]
        self.assertEqual(req.headers.get("Authorization"), "Bearer hf_secret")
        body = json.loads(req.data.decode())
        self.assertEqual(body["model"], "some/model")
        self.assertFalse(body["stream"])

    def test_content_list_parts_joined(self):
        opener = FakeOpener({"/chat/completions": (200, {
            "choices": [{"message": {"content": [{"text": "a"}, {"text": "b"}]}}],
        })})
        client = HFClient(opener=opener)
        result = client.chat_completion("t", "m", [])
        self.assertEqual(result.text, "ab")

    def test_402_maps_to_credit_explanation(self):
        opener = FakeOpener({"/chat/completions": (402, {"error": "no credit"})})
        client = HFClient(opener=opener)
        with self.assertRaises(HFError) as ctx:
            client.chat_completion("t", "m", [])
        self.assertEqual(ctx.exception.status, 402)
        self.assertIn("credit", ctx.exception.message.lower())

    def test_429_maps_to_rate_limit(self):
        opener = FakeOpener({"/chat/completions": (429, {})})
        client = HFClient(opener=opener)
        with self.assertRaises(HFError) as ctx:
            client.chat_completion("t", "m", [])
        self.assertEqual(ctx.exception.status, 429)
        self.assertIn("Rate limited", ctx.exception.message)


class TestListAndValidate(unittest.TestCase):
    def test_list_models_hits_router_without_token(self):
        payload = json.loads(
            (Path(__file__).parent / "fixtures" / "router_models.json").read_text())
        opener = FakeOpener({"/v1/models": (200, payload)})
        client = HFClient(opener=opener)
        models = client.list_models()
        self.assertEqual(len(models), 4)
        self.assertNotIn("Authorization", opener.requests[0].headers)

    def test_validate_token_returns_display_name(self):
        opener = FakeOpener({"whoami-v2": (200, {"fullname": "Ada L", "name": "ada"})})
        client = HFClient(opener=opener)
        self.assertEqual(client.validate_token("hf_x")["name"], "Ada L")

    def test_validate_token_401(self):
        opener = FakeOpener({"whoami-v2": (401, {})})
        client = HFClient(opener=opener)
        with self.assertRaises(HFError) as ctx:
            client.validate_token("hf_bad")
        self.assertEqual(ctx.exception.status, 401)


if __name__ == "__main__":
    unittest.main()
