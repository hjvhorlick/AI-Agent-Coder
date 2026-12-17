import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
sys.path.insert(0, str(Path(__file__).parent.parent))

from fake_doubles import FakePopenFactory  # noqa: E402
from app.core.opencode_runner import (  # noqa: E402
    OpenCodeInfo,
    OpenCodeRunner,
    candidate_paths,
    parse_event_line,
)
from app.core.redact import redact  # noqa: E402


def make_info(tmp: Path, major: int = 1, flags=None) -> OpenCodeInfo:
    return OpenCodeInfo(
        found=True, path=str(tmp / "opencode.exe"), version="1.14.2", major=major,
        flags=flags if flags is not None else {"--model", "--format", "--session",
                                               "--agent", "--auto", "--standalone"},
        data_dir=str(tmp / "data"), config_dir=str(tmp / "config"))


class TestDiscovery(unittest.TestCase):
    def test_override_first(self):
        got = candidate_paths("C:/custom/opencode.exe", platform="win32",
                              env={}, which=lambda _: None)
        self.assertEqual(got[0], "C:/custom/opencode.exe")

    def test_posix_which_found(self):
        got = candidate_paths("", platform="linux", env={},
                              which=lambda _: "/usr/bin/opencode")
        self.assertIn("/usr/bin/opencode", got)


class TestDetect(unittest.TestCase):
    def test_detect_version_flags_and_paths(self):
        with tempfile.TemporaryDirectory() as td:
            exe = Path(td) / "opencode"
            exe.write_text("#!/bin/sh\n", encoding="utf-8")
            runner = OpenCodeRunner(popen_factory=FakePopenFactory())
            info = runner.detect(str(exe))
            self.assertTrue(info.found)
            self.assertEqual(info.version, "1.14.2")
            self.assertEqual(info.major, 1)
            self.assertIn("--auto", info.flags)
            self.assertIn("--session", info.flags)
            self.assertEqual(info.data_dir, "/tmp/fake-opencode-data")

    def test_detect_missing_executable(self):
        runner = OpenCodeRunner(popen_factory=FakePopenFactory())
        info = runner.detect("/no/such/opencode")
        self.assertFalse(info.found)


class TestAuthAndConfig(unittest.TestCase):
    def test_ensure_auth_merges_preserving_others(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            info = make_info(tmp)
            data_dir = tmp / "data"
            data_dir.mkdir(parents=True)
            (data_dir / "auth.json").write_text(
                json.dumps({"anthropic": {"type": "api", "key": "sk-x"}}), encoding="utf-8")
            runner = OpenCodeRunner()
            self.assertEqual(runner.ensure_auth(info, "hf_token123"), [])
            saved = json.loads((data_dir / "auth.json").read_text())
            self.assertEqual(saved["huggingface"], {"type": "api", "key": "hf_token123"})
            self.assertEqual(saved["anthropic"]["key"], "sk-x")
            runner.remove_auth(info)
            saved = json.loads((data_dir / "auth.json").read_text())
            self.assertNotIn("huggingface", saved)
            self.assertIn("anthropic", saved)

    def test_model_config_v1_shape_with_bill_to(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            info = make_info(tmp, major=1)
            cfg_dir = tmp / "config"
            cfg_dir.mkdir(parents=True)
            (cfg_dir / "opencode.json").write_text(
                json.dumps({"theme": "dark", "provider": {"openai": {"models": {}}}}),
                encoding="utf-8")
            OpenCodeRunner().ensure_model_config(info, "Qwen/Qwen2.5-Coder-32B-Instruct",
                                                  bill_to_org="my-org")
            saved = json.loads((cfg_dir / "opencode.json").read_text())
            self.assertEqual(saved["theme"], "dark")
            entry = saved["provider"]["huggingface"]
            self.assertIn("Qwen/Qwen2.5-Coder-32B-Instruct", entry["models"])
            self.assertEqual(entry["options"]["headers"]["X-HF-Bill-To"], "my-org")

    def test_model_config_v2_shape(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            info = make_info(tmp, major=2)
            OpenCodeRunner().ensure_model_config(info, "deepseek-ai/DeepSeek-V3.1",
                                                  bill_to_org="my-org")
            saved = json.loads((tmp / "config" / "opencode.json").read_text())
            entry = saved["providers"]["huggingface"]
            self.assertIn("deepseek-ai/DeepSeek-V3.1", entry["models"])
            self.assertEqual(entry["headers"]["X-HF-Bill-To"], "my-org")

    def test_model_config_unparseable_file_left_alone(self):
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            info = make_info(tmp)
            cfg_dir = tmp / "config"
            cfg_dir.mkdir(parents=True)
            original = '{ // comment\n "theme": "dark" }'
            (cfg_dir / "opencode.json").write_text(original, encoding="utf-8")
            warnings = OpenCodeRunner().ensure_model_config(info, "org/model")
            self.assertTrue(warnings)
            self.assertEqual((cfg_dir / "opencode.json").read_text(), original)


class TestBuildCommand(unittest.TestCase):
    def test_full_flags(self):
        with tempfile.TemporaryDirectory() as td:
            info = make_info(Path(td))
            cmd = OpenCodeRunner().build_command(info, "do the thing", "org/model",
                                                 agent="build", session_id="ses_1")
            self.assertIn("run", cmd)
            self.assertIn("--standalone", cmd)
            self.assertIn("huggingface/org/model", cmd)
            self.assertIn("--format", cmd)
            self.assertIn("json", cmd)
            self.assertIn("--session", cmd)
            self.assertIn("ses_1", cmd)
            self.assertIn("--auto", cmd)
            self.assertEqual(cmd[-1], "do the thing")

    def test_full_spec_passthrough_for_opencode_free_models(self):
        with tempfile.TemporaryDirectory() as td:
            info = make_info(Path(td))
            cmd = OpenCodeRunner().build_command(info, "x", "opencode/big-pickle")
            self.assertIn("opencode/big-pickle", cmd)
            self.assertNotIn("huggingface/opencode/big-pickle", cmd)

    def test_plan_agent_never_gets_auto(self):
        with tempfile.TemporaryDirectory() as td:
            info = make_info(Path(td))
            cmd = OpenCodeRunner().build_command(info, "look around", "org/model",
                                                 agent="plan")
            self.assertNotIn("--auto", cmd)

    def test_unsupported_flags_omitted(self):
        with tempfile.TemporaryDirectory() as td:
            info = make_info(Path(td), flags={"--model", "--format"})
            cmd = OpenCodeRunner().build_command(info, "x", "org/model",
                                                 session_id="ses_9")
            self.assertNotIn("--session", cmd)
            self.assertNotIn("--standalone", cmd)


class TestParseEvents(unittest.TestCase):
    def test_text_event(self):
        ev = parse_event_line(json.dumps(
            {"type": "text", "sessionID": "ses_1",
             "part": {"type": "text", "text": "Hello "}}))
        self.assertEqual(ev.kind, "text")
        self.assertEqual(ev.text, "Hello ")
        self.assertEqual(ev.session_id, "ses_1")

    def test_tool_read_event(self):
        ev = parse_event_line(json.dumps(
            {"type": "tool_use", "sessionID": "ses_1",
             "part": {"type": "tool", "tool": "read", "callID": "c1",
                      "state": {"status": "completed",
                                "input": {"filePath": "src/main.py"}}}}))
        self.assertEqual(ev.kind, "tool")
        self.assertEqual(ev.tool, "read")
        self.assertIn("src/main.py", ev.text)

    def test_tool_bash_event(self):
        ev = parse_event_line(json.dumps(
            {"type": "tool_use",
             "part": {"type": "tool", "tool": "bash", "callID": "c2",
                      "state": {"status": "completed",
                                "input": {"command": "pytest -q"}}}}))
        self.assertIn("pytest -q", ev.text)

    def test_error_event(self):
        ev = parse_event_line(json.dumps(
            {"type": "error", "error": {"data": {"message": "model exploded"}}}))
        self.assertEqual(ev.kind, "error")
        self.assertIn("model exploded", ev.text)

    def test_step_event(self):
        ev = parse_event_line(json.dumps(
            {"type": "step_start", "part": {"type": "step-start", "step": 2}}))
        self.assertEqual(ev.kind, "step")

    def test_non_json_lines(self):
        self.assertIsNone(parse_event_line(""))
        self.assertEqual(parse_event_line("some plain log line").kind, "info")
        self.assertEqual(parse_event_line("Error: boom").kind, "error")


class TestStreamingRun(unittest.TestCase):
    def test_run_collects_reply_session_and_dedups_tools(self):
        lines = [
            json.dumps({"type": "step_start", "sessionID": "ses_42",
                        "part": {"type": "step-start", "step": 1}}),
            json.dumps({"type": "tool_use", "sessionID": "ses_42",
                        "part": {"type": "tool", "tool": "read", "callID": "c1",
                                 "state": {"status": "pending",
                                           "input": {"filePath": "a.py"}}}}),
            json.dumps({"type": "tool_use", "sessionID": "ses_42",
                        "part": {"type": "tool", "tool": "read", "callID": "c1",
                                 "state": {"status": "completed",
                                           "input": {"filePath": "a.py"}}}}),
            json.dumps({"type": "text", "sessionID": "ses_42",
                        "part": {"type": "text", "text": "All done."}}),
        ]
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            factory = FakePopenFactory(lines=lines)
            runner = OpenCodeRunner(popen_factory=factory)
            info = make_info(tmp)
            handle = runner.start(info, str(tmp), "fix it", model_id="org/model",
                                  token="hf_secret_token")
            events = []
            result = handle.stream(events.append)
            self.assertEqual(result.reply, "All done.")
            self.assertEqual(result.session_id, "ses_42")
            self.assertEqual(result.tool_calls, 1)  # deduped by callID
            self.assertEqual(result.returncode, 0)
            # token goes to the child env, project is the cwd
            self.assertEqual(factory.kwargs[-1]["env"]["HF_TOKEN"], "hf_secret_token")
            self.assertEqual(factory.kwargs[-1]["cwd"], str(tmp))


class TestRedact(unittest.TestCase):
    def test_redacts_secrets_and_hf_shape(self):
        out = redact("key hf_abcdefghijklmnop and sekret here", ["sekret"])
        self.assertNotIn("hf_abcdefghijklmnop", out)
        self.assertNotIn("sekret", out)


if __name__ == "__main__":
    unittest.main()
