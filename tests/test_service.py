import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from fake_doubles import FakeHFClient, FakeOpenRouterClient, FakePopenFactory  # noqa: E402
from app.core.hf_client import HFError  # noqa: E402
from app.core.opencode_runner import OpenCodeRunner  # noqa: E402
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


class ServiceFixture(unittest.TestCase):
    def make_service(self, td, hf=None, lines=None, returncode=0, or_client=None,
                     run_script=None):
        tmp = Path(td)
        project = tmp / "project"
        project.mkdir(exist_ok=True)
        exe = tmp / "opencode"
        exe.write_text("#!/bin/sh\n", encoding="utf-8")
        factory = FakePopenFactory(lines=lines or [], returncode=returncode,
                                   run_script=run_script)
        service = AppService(
            settings_store=SettingsStore(data_dir=tmp),
            secret_store=MemorySecretStore(),
            hf_client=hf or FakeHFClient(),
            openrouter_client=or_client or FakeOpenRouterClient(),
            runner=OpenCodeRunner(popen_factory=factory),
        )
        info = service.detect_opencode(path=str(exe), refresh=True)
        assert info["found"], info
        return service, factory, project, exe


RUN_LINES = [
    '{"type":"step_start","sessionID":"ses_42","part":{"type":"step-start","step":1}}',
    '{"type":"tool_use","sessionID":"ses_42","part":{"type":"tool","tool":"read","callID":"c1",'
    '"state":{"status":"completed","input":{"filePath":"main.py"}}}}',
    '{"type":"text","sessionID":"ses_42","part":{"type":"text","text":"Hello "}}',
    '{"type":"text","sessionID":"ses_42","part":{"type":"text","text":"world"}}',
]


class TestTokenFlow(ServiceFixture):
    def test_save_valid_token(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            result = service.save_token("hf_valid")
            self.assertTrue(result["verified"])
            self.assertEqual(result["user"], "Test User")
            self.assertTrue(service.get_status()["has_token"])

    def test_save_rejected_token_raises_and_stores_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            hf = FakeHFClient(validate_error=HFError("bad token", status=401))
            service, *_ = self.make_service(td, hf=hf)
            with self.assertRaises(ServiceError):
                service.save_token("hf_bad")
            self.assertFalse(service.get_status()["has_token"])

    def test_save_token_offline_saves_with_warning(self):
        with tempfile.TemporaryDirectory() as td:
            hf = FakeHFClient(validate_error=HFError("Could not reach HF"))
            service, *_ = self.make_service(td, hf=hf)
            result = service.save_token("hf_offline")
            self.assertFalse(result["verified"])
            self.assertIn("verify", result["warning"])
            self.assertTrue(service.get_status()["has_token"])

    def test_token_never_appears_in_status(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            service.save_token("hf_super_secret_value")
            self.assertNotIn("hf_super_secret_value", json.dumps(service.get_status()))
            self.assertNotIn("hf_super_secret_value", json.dumps(service.poll()))

    def test_remove_token(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            service.save_token("hf_x")
            service.remove_token()
            self.assertFalse(service.get_status()["has_token"])


class TestModels(ServiceFixture):
    def test_default_model_is_first_ranked_free_tools(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            data = service.list_models()
            self.assertEqual(data["source"], "live")
            # Default selection is Auto FREE mode (app picks per task);
            # OpenCode's built-in free models lead the merged list.
            self.assertEqual(service.get_status()["settings"]["hf_model"],
                             "auto/free")
            first = data["models"][0]
            self.assertEqual(first["provider"], "opencode")
            self.assertTrue(first["is_free"])
            self.assertEqual(first["opencode_spec"], "opencode/big-pickle")
            free_ids = [m["id"] for m in data["models"] if m["is_free"]]
            self.assertIn("openai/gpt-oss-120b", free_ids)
            self.assertIn("some/chat-model", free_ids)

    def test_select_unknown_model_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            service.list_models()
            with self.assertRaises(ServiceError):
                service.select_model("nope/not-real")
            service.select_model("expensive/big-model")  # known id works
            self.assertEqual(service.get_status()["settings"]["hf_model"],
                             "huggingface/expensive/big-model")
            service.select_model("opencode/deepseek-v4.1-flash-free")
            self.assertEqual(service.get_status()["settings"]["hf_model"],
                             "opencode/deepseek-v4.1-flash-free")

    def test_fallback_when_hf_unreachable_and_cache_empty(self):
        class BrokenHF(FakeHFClient):
            def list_models(self):
                raise HFError("Could not reach Hugging Face")
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td, hf=BrokenHF(models=[]))
            data = service.list_models()
            self.assertEqual(data["source"], "fallback")
            self.assertTrue(data["models"])
            # Auto FREE mode is the default even on the offline list
            self.assertEqual(service.get_status()["settings"]["hf_model"],
                             "auto/free")
            self.assertTrue(any(m["id"] == "Qwen/Qwen2.5-Coder-32B-Instruct"
                                for m in data["models"]))


class TestOpenRouter(ServiceFixture):
    def test_list_includes_openrouter_free_models(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            data = service.list_models()
            or_models = [m for m in data["models"] if m["provider"] == "openrouter"]
            self.assertTrue(or_models)
            self.assertTrue(all(m["is_free"] for m in or_models))
            self.assertTrue(any(m["id"] == "z-ai/glm-5.3:free" for m in or_models))
            # order: opencode free, then openrouter free, then HF
            specs = [m["opencode_spec"] for m in data["models"]]
            self.assertLess(specs.index("opencode/big-pickle"),
                            specs.index("openrouter/z-ai/glm-5.3:free"))
            self.assertLess(specs.index("openrouter/z-ai/glm-5.3:free"),
                            specs.index("huggingface/openai/gpt-oss-120b"))

    def test_save_and_remove_openrouter_key(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            result = service.save_openrouter_token("sk-or-test123")
            self.assertTrue(result["verified"])
            self.assertTrue(service.get_status()["has_openrouter_token"])
            self.assertNotIn("sk-or-test123", json.dumps(service.get_status()))
            service.remove_openrouter_token()
            self.assertFalse(service.get_status()["has_openrouter_token"])

    def test_save_rejected_openrouter_key_stores_nothing(self):
        with tempfile.TemporaryDirectory() as td:
            orc = FakeOpenRouterClient(validate_error=HFError("bad key", status=401))
            service, *_ = self.make_service(td, or_client=orc)
            with self.assertRaises(ServiceError):
                service.save_openrouter_token("sk-or-bad")
            self.assertFalse(service.get_status()["has_openrouter_token"])

    def test_openrouter_run_requires_key_then_uses_it(self):
        with tempfile.TemporaryDirectory() as td:
            service, factory, project, _ = self.make_service(td, lines=RUN_LINES)
            service.list_models()
            service.select_model("openrouter/z-ai/glm-5.3:free")
            service.select_project(str(project))
            with self.assertRaises(ServiceError) as ctx:
                service.start_task("Write code")
            self.assertIn("OpenRouter", str(ctx.exception))
            service.save_openrouter_token("sk-or-test123")
            service.start_task("Write code")
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            run_cmd = factory.run_procs[-1].cmd
            self.assertIn("openrouter/z-ai/glm-5.3:free", run_cmd)
            self.assertEqual(factory.kwargs[-1]["env"].get("OPENROUTER_API_KEY"),
                             "sk-or-test123")

    def test_test_model_routes_to_openrouter(self):
        with tempfile.TemporaryDirectory() as td:
            orc = FakeOpenRouterClient()
            service, *_ = self.make_service(td, or_client=orc)
            service.save_openrouter_token("sk-or-test123")
            out = service.test_model("openrouter/z-ai/glm-5.3:free", "hi")
            self.assertTrue(out["ok"])
            # provider prefix stripped for the API call itself
            self.assertEqual(orc.chat_calls[0][0], "z-ai/glm-5.3:free")


class TestProject(ServiceFixture):
    def test_select_project(self):
        with tempfile.TemporaryDirectory() as td:
            service, _, project, _ = self.make_service(td)
            service.select_project(str(project))
            self.assertEqual(service.get_status()["settings"]["project_dir"], str(project.resolve()))

    def test_missing_project_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            with self.assertRaises(ServiceError):
                service.select_project(str(Path(td) / "does-not-exist"))


class TestCodingRun(ServiceFixture):
    def _ready_service(self, td, **kw):
        service, factory, project, _ = self.make_service(td, lines=RUN_LINES, **kw)
        service.save_token("hf_valid")
        service.list_models()
        service.select_project(str(project))
        return service, factory

    def test_full_run_and_session_continuity(self):
        with tempfile.TemporaryDirectory() as td:
            service, factory = self._ready_service(td)
            result = service.start_task("Fix the bug")
            self.assertTrue(result["ok"])
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            poll = service.poll()
            texts = [m["text"] for m in poll["messages"] if m["role"] == "assistant"]
            self.assertEqual(texts, ["Hello world"])
            activity_text = " ".join(a["text"] for a in poll["activity"])
            self.assertIn("main.py", activity_text)
            self.assertEqual(service._last_run["session_id"], "ses_42")
            run_cmd = factory.run_procs[-1].cmd
            self.assertIn("opencode/big-pickle", run_cmd)

            # second message continues the captured session
            service.start_task("And also add tests")
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            run_cmd2 = factory.run_procs[-1].cmd
            self.assertIn("--session", run_cmd2)
            self.assertIn("ses_42", run_cmd2)

    def test_failed_run_reports_exit_code(self):
        with tempfile.TemporaryDirectory() as td:
            service, factory, project, _ = self.make_service(td, lines=[], returncode=3)
            service.save_token("hf_valid")
            service.list_models()
            service.select_model("openai/gpt-oss-120b")  # explicit: no auto-retry
            service.select_project(str(project))
            service.start_task("Do it")
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            msgs = [m for m in service.poll()["messages"] if m["role"] == "assistant"]
            self.assertTrue(msgs and msgs[0]["error"])
            self.assertIn("exit code 3", msgs[0]["text"])

    def test_validation_errors(self):
        with tempfile.TemporaryDirectory() as td:
            service, factory, project, _ = self.make_service(td)
            service.list_models()
            service.select_project(str(project))
            # An HF model still requires the token...
            service.select_model("openai/gpt-oss-120b")
            with self.assertRaises(ServiceError) as ctx:
                service.start_task("anything")
            self.assertIn("token", str(ctx.exception).lower())
            service.save_token("hf_valid")
            with self.assertRaises(ServiceError):
                service.start_task("   ")

    def test_opencode_free_model_needs_no_token(self):
        with tempfile.TemporaryDirectory() as td:
            service, factory, project, _ = self.make_service(td, lines=RUN_LINES)
            service.list_models()
            service.select_model("opencode/big-pickle")
            service.select_project(str(project))
            # no save_token call at all
            result = service.start_task("Fix the bug")
            self.assertTrue(result["ok"])
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            run_cmd = factory.run_procs[-1].cmd
            self.assertIn("opencode/big-pickle", run_cmd)
            self.assertNotIn("HF_TOKEN", factory.kwargs[-1].get("env") or {})


class TestAutoFreeMode(ServiceFixture):
    def test_resolve_prefers_opencode_free_without_any_token(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            service.list_models()
            resolved = service.resolve_auto_model()
            self.assertIsNotNone(resolved)
            self.assertEqual(resolved.provider, "opencode")
            self.assertTrue(resolved.is_free)

    def test_resolve_skips_openrouter_without_key_and_exclusions(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            service.list_models()
            # Exclude all opencode free models -> with no OR/HF token there
            # is nothing left, even though OR free models are listed.
            excluded = {m["opencode_spec"] for m in service.list_models()["models"]
                        if m["provider"] == "opencode"}
            self.assertIsNone(service.resolve_auto_model(exclude=excluded))
            # With the free OR key saved, an OpenRouter model resolves.
            service.save_openrouter_token("sk-or-x")
            resolved = service.resolve_auto_model(exclude=excluded)
            self.assertEqual(resolved.provider, "openrouter")

    def test_auto_run_fails_over_to_next_free_model(self):
        err_lines = ['{"type":"error","error":{"data":{"message":"429 rate limit exceeded"}}}']
        with tempfile.TemporaryDirectory() as td:
            service, factory, project, _ = self.make_service(
                td, run_script=[(err_lines, 1), (RUN_LINES, 0)])
            service.list_models()  # default: auto/free, no tokens saved
            service.select_project(str(project))
            service.start_task("Fix the bug")
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            self.assertEqual(len(factory.run_procs), 2)
            cmds = [" ".join(p.cmd) for p in factory.run_procs]
            self.assertIn("opencode/big-pickle", cmds[0])
            self.assertIn("opencode/deepseek-v4.1-flash-free", cmds[1])
            poll = service.poll()
            texts = [m["text"] for m in poll["messages"] if m["role"] == "assistant"]
            self.assertEqual(texts, ["Hello world"])
            activity = " ".join(a["text"] for a in poll["activity"])
            self.assertIn("Auto FREE mode", activity)
            self.assertIn("switching to FREE model", activity)
            self.assertEqual(service._last_run["attempts"], 2)

    def test_explicit_model_does_not_fail_over(self):
        err_lines = ['{"type":"error","error":{"data":{"message":"503 unavailable"}}}']
        with tempfile.TemporaryDirectory() as td:
            service, factory, project, _ = self.make_service(
                td, run_script=[(err_lines, 1), (RUN_LINES, 0)])
            service.list_models()
            service.select_model("opencode/big-pickle")  # explicit pick
            service.select_project(str(project))
            service.start_task("Fix the bug")
            self.assertTrue(wait_until(lambda: not service.poll()["running"]))
            self.assertEqual(len(factory.run_procs), 1)


class TestTestAndCompare(ServiceFixture):
    def test_test_model_cost_and_shape(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            service.list_models()
            service.save_token("hf_valid")
            out = service.test_model("Qwen/Qwen2.5-Coder-32B-Instruct", "hi")
            self.assertTrue(out["ok"])
            self.assertEqual(out["latency_ms"], 42)
            # 1000 in @ $0.07 + 500 out @ $0.07 per 1M = $0.000105
            self.assertAlmostEqual(out["approx_cost_usd"], 0.000105, places=9)

    def test_compare_mixed_results(self):
        hf = FakeHFClient(chat_errors={
            "expensive/big-model": HFError("Model busy (503)", status=503)})
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td, hf=hf)
            service.list_models()
            service.save_token("hf_valid")
            out = service.compare_models(
                ["some/chat-model", "expensive/big-model"], "hello?")
            by_id = {r["model"]: r for r in out["results"]}
            self.assertTrue(by_id["some/chat-model"]["ok"])
            self.assertFalse(by_id["expensive/big-model"]["ok"])
            self.assertIn("busy", by_id["expensive/big-model"]["error"].lower())
            self.assertTrue(by_id["some/chat-model"]["is_free"])

    def test_compare_requires_token_and_models(self):
        with tempfile.TemporaryDirectory() as td:
            service, *_ = self.make_service(td)
            with self.assertRaises(ServiceError):
                service.compare_models([], "hi")
            with self.assertRaises(ServiceError):
                service.test_model("some/chat-model", "hi")  # no token yet


if __name__ == "__main__":
    unittest.main()
