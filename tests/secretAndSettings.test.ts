import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { redact } from "../src/redact.js";
import {
  defaultSecretStore,
  DpapiSecretStore,
  GITHUB_KEY,
  MemorySecretStore,
  OPENROUTER_KEY,
  PlainFileSecretStore,
} from "../src/secretStore.js";
import { appDataDir, defaultSettings, SettingsStore } from "../src/settings.js";

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-test-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("redact", () => {
  it("masks hf_, sk-or-, ghp_, github_pat_ tokens, and explicit extra secrets", () => {
    const input =
      "auth hf_abcdefghij123456 and sk-or-v1-abc123456789 and ghp_abc123xyz98765 and github_pat_11ABC_xyz987654 plus custom_secret_val!";
    const out = redact(input, ["custom_secret_val"]);
    assert.ok(!out.includes("hf_abcdefghij123456"));
    assert.ok(!out.includes("sk-or-v1-abc123456789"));
    assert.ok(!out.includes("ghp_abc123xyz98765"));
    assert.ok(!out.includes("github_pat_11ABC_xyz987654"));
    assert.ok(!out.includes("custom_secret_val"));
    assert.ok(out.includes("hf_••••••••"));
    assert.ok(out.includes("sk-or-••••••••"));
    assert.ok(out.includes("ghp_••••••••"));
    assert.ok(out.includes("github_pat_••••••••"));
    assert.ok(out.includes("••••••••"));
  });
});

describe("SecretStore", () => {
  it("MemorySecretStore supports independent named slots", () => {
    const store = new MemorySecretStore();
    assert.equal(store.get(), null);
    assert.equal(store.has(), false);

    store.set("hf_one");
    store.set("or_two", OPENROUTER_KEY);
    store.set("ghp_three", GITHUB_KEY);
    assert.equal(store.get(), "hf_one");
    assert.equal(store.get(OPENROUTER_KEY), "or_two");
    assert.equal(store.get(GITHUB_KEY), "ghp_three");

    store.delete(OPENROUTER_KEY);
    assert.equal(store.get(OPENROUTER_KEY), null);
    assert.equal(store.get(), "hf_one");
    assert.equal(store.get(GITHUB_KEY), "ghp_three");
  });

  it("PlainFileSecretStore round-trips with 0600 permissions and honest description", () => {
    withTempDir((td) => {
      const filePath = path.join(td, "hf-token.txt");
      const store = new PlainFileSecretStore(filePath);
      assert.match(store.description, /NOT encrypted/i);

      store.set("hf_xyz");
      store.set("sk-or-xyz", OPENROUTER_KEY);
      assert.equal(new PlainFileSecretStore(filePath).get(), "hf_xyz");
      assert.equal(new PlainFileSecretStore(filePath).get(OPENROUTER_KEY), "sk-or-xyz");

      if (process.platform !== "win32") {
        assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
      }

      store.delete();
      assert.equal(store.has(), false);
      assert.equal(store.get(OPENROUTER_KEY), "sk-or-xyz");
    });
  });

  it("DpapiSecretStore stores base64 ciphertext and transparently migrates plaintext .txt files", () => {
    withTempDir((td) => {
      const dpapiPath = path.join(td, "hf-token.dpapi");
      const legacyHf = path.join(td, "hf-token.txt");
      const legacyOr = path.join(td, "openrouter.txt");
      fs.writeFileSync(legacyHf, "hf_legacy_secret_123", "utf-8");
      fs.writeFileSync(legacyOr, "sk-or-legacy_456", "utf-8");

      const fakeProtect = (plain: string) =>
        Buffer.from(`DPAPI:${plain}`, "utf-8").toString("base64");
      const fakeUnprotect = (b64: string) => {
        const decoded = Buffer.from(b64, "base64").toString("utf-8");
        assert.ok(decoded.startsWith("DPAPI:"));
        return decoded.slice("DPAPI:".length);
      };

      const store = new DpapiSecretStore(dpapiPath, fakeProtect, fakeUnprotect);
      assert.match(store.description, /encrypted with Windows DPAPI/i);

      // Transparent migration on first load
      assert.equal(store.get(), "hf_legacy_secret_123");
      assert.equal(store.get(OPENROUTER_KEY), "sk-or-legacy_456");

      // Legacy plaintext files must be removed and ciphertext files written
      assert.equal(fs.existsSync(legacyHf), false);
      assert.equal(fs.existsSync(legacyOr), false);
      assert.equal(fs.existsSync(dpapiPath), true);
      assert.equal(fs.existsSync(path.join(td, "openrouter.dpapi")), true);

      // Raw file on disk must not contain plaintext secret
      const onDisk = fs.readFileSync(dpapiPath, "utf-8");
      assert.ok(!onDisk.includes("hf_legacy_secret_123"));
      assert.equal(Buffer.from(onDisk, "base64").toString("base64"), onDisk);

      // Subsequent writes & deletes
      store.set("hf_new_secret");
      assert.equal(store.get(), "hf_new_secret");
      store.delete();
      assert.equal(store.has(), false);
    });
  });

  if (process.platform === "win32") {
    it("real Windows DPAPI round-trip works", () => {
      withTempDir((td) => {
        const store = defaultSecretStore(td, "win32");
        store.set("hf_dpapi_real_roundtrip");
        assert.equal(defaultSecretStore(td, "win32").get(), "hf_dpapi_real_roundtrip");
        store.delete();
        assert.equal(store.has(), false);
      });
    });
  }
});

describe("SettingsStore", () => {
  it("defaults hf_model to auto/free and round-trips updates", () => {
    withTempDir((td) => {
      const fresh = new SettingsStore(undefined, td).get();
      assert.equal(fresh.hf_model, "auto/free");
      assert.equal(fresh.agent, "build");
      assert.equal(fresh.auto_approve, true);

      const store = new SettingsStore(undefined, td);
      store.update({ hf_model: "org/model", project_dir: "/some/project", auto_approve: false });
      const again = new SettingsStore(undefined, td).get();
      assert.equal(again.hf_model, "org/model");
      assert.equal(again.project_dir, "/some/project");
      assert.equal(again.auto_approve, false);
    });
  });

  it("normalizes empty legacy hf_model to auto/free and ignores unknown keys", () => {
    withTempDir((td) => {
      fs.writeFileSync(
        path.join(td, "settings.json"),
        JSON.stringify({ hf_model: "", evil: "x", auto_approve: false }),
        "utf-8"
      );
      const s = new SettingsStore(undefined, td).get();
      assert.equal(s.hf_model, "auto/free");
      assert.equal(s.auto_approve, false);
      assert.equal("evil" in s, false);
    });
  });

  it("falls back to defaults on corrupt settings.json", () => {
    withTempDir((td) => {
      fs.writeFileSync(path.join(td, "settings.json"), "{not valid json", "utf-8");
      const s = new SettingsStore(undefined, td).get();
      assert.deepEqual(s, defaultSettings());
    });
  });

  it("respects APP_DATA_DIR override in appDataDir", () => {
    const prev = process.env.APP_DATA_DIR;
    process.env.APP_DATA_DIR = "/tmp/custom-aa-data";
    try {
      assert.equal(appDataDir(), path.resolve("/tmp/custom-aa-data"));
    } finally {
      if (prev === undefined) delete process.env.APP_DATA_DIR;
      else process.env.APP_DATA_DIR = prev;
    }
  });
});
