import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

from app.core.secret_store import MemorySecretStore, PlainFileSecretStore  # noqa: E402
from app.core.settings import Settings, SettingsStore, app_data_dir  # noqa: E402


class TestSecretStores(unittest.TestCase):
    def test_memory_roundtrip(self):
        store = MemorySecretStore()
        self.assertFalse(store.has())
        store.set("hf_abc")
        self.assertTrue(store.has())
        self.assertEqual(store.get(), "hf_abc")
        store.delete()
        self.assertIsNone(store.get())

    def test_named_slots_are_independent(self):
        store = MemorySecretStore()
        store.set("hf_one")
        store.set("or_two", key="openrouter")
        self.assertEqual(store.get(), "hf_one")
        self.assertEqual(store.get("openrouter"), "or_two")
        store.delete("openrouter")
        self.assertIsNone(store.get("openrouter"))
        self.assertEqual(store.get(), "hf_one")

    def test_plain_file_roundtrip_and_perms(self):
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "hf-token.txt"
            store = PlainFileSecretStore(path)
            store.set("hf_xyz")
            self.assertEqual(PlainFileSecretStore(path).get(), "hf_xyz")
            store.delete()
            self.assertFalse(store.has())
            if sys.platform != "win32":
                store.set("hf_xyz")
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                store.delete()


class TestSettings(unittest.TestCase):
    def test_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            store = SettingsStore(data_dir=Path(td))
            store.update(hf_model="org/model", project_dir="/some/project",
                         auto_approve=False)
            again = SettingsStore(data_dir=Path(td)).get()
            self.assertEqual(again.hf_model, "org/model")
            self.assertEqual(again.project_dir, "/some/project")
            self.assertFalse(again.auto_approve)

    def test_unknown_keys_ignored(self):
        s = Settings.from_dict({"hf_model": "m", "evil": "x"})
        self.assertEqual(s.hf_model, "m")
        self.assertFalse(hasattr(s, "evil"))

    def test_app_data_dir_windows(self):
        got = app_data_dir(platform="win32", env={"APPDATA": "/tmp/AppData"})
        self.assertEqual(got, Path("/tmp/AppData") / "AICodingAssistant")

    def test_app_data_dir_linux_xdg(self):
        got = app_data_dir(platform="linux", env={"XDG_CONFIG_HOME": "/tmp/xdg"})
        self.assertEqual(got, Path("/tmp/xdg") / "ai-coding-assistant")

    def test_corrupt_settings_file_falls_back_to_defaults(self):
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "settings.json").write_text("{not json", encoding="utf-8")
            self.assertEqual(SettingsStore(data_dir=Path(td)).get(), Settings())


@unittest.skipUnless(sys.platform == "win32", "DPAPI is Windows-only (exercised in CI on windows-latest)")
class TestDpapiStore(unittest.TestCase):
    def test_roundtrip(self):
        from app.core.secret_store import DpapiSecretStore
        with tempfile.TemporaryDirectory() as td:
            path = Path(td) / "hf-token.dpapi"
            store = DpapiSecretStore(path)
            store.set("hf_dpapi_secret")
            self.assertEqual(DpapiSecretStore(path).get(), "hf_dpapi_secret")
            self.assertTrue(store.has())
            store.delete()
            self.assertFalse(store.has())


if __name__ == "__main__":
    unittest.main()
