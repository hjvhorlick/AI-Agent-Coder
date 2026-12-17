import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DpapiSecretStore,
  FileSecretStore,
  dpapiScript,
  type DpapiMode,
} from "../src/secretStore.js";

function tmpBase(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aica-secrets-"));
  return path.join(dir, "hf-token.txt");
}

// Fake DPAPI runner: "encrypts" as enc:<base64>, refuses anything else.
function fakeRunner(mode: DpapiMode, text: string): string | null {
  if (mode === "protect") return "enc:" + Buffer.from(text, "utf-8").toString("base64");
  if (!text.startsWith("enc:")) return null;
  return Buffer.from(text.slice(4), "base64").toString("utf-8");
}

test("FileSecretStore round-trips values, slots, and delete", () => {
  const store = new FileSecretStore(tmpBase());
  assert.equal(store.get(), null);
  store.set("hf_secretvalue");
  assert.equal(store.get(), "hf_secretvalue");
  store.set("or_secretvalue", "openrouter");
  assert.equal(store.get("openrouter"), "or_secretvalue");
  assert.equal(store.get(), "hf_secretvalue");
  assert.ok(store.has("openrouter"));
  store.delete("openrouter");
  assert.equal(store.get("openrouter"), null);
});

test("DpapiSecretStore never writes plaintext to disk", () => {
  const base = tmpBase();
  const store = new DpapiSecretStore(base, fakeRunner);
  store.set("hf_topsecretvalue");
  const onDisk = fs.readFileSync(base, "utf-8");
  assert.ok(!onDisk.includes("hf_topsecretvalue"), "token must not appear in the stored file");
  assert.equal(store.get(), "hf_topsecretvalue");
  assert.match(store.description, /encrypted/);
});

test("DpapiSecretStore migrates legacy plaintext files on first read", () => {
  const base = tmpBase();
  fs.mkdirSync(path.dirname(base), { recursive: true });
  fs.writeFileSync(base, "hf_legacyplaintext", "utf-8"); // pre-existing plaintext format
  const store = new DpapiSecretStore(base, fakeRunner);
  assert.equal(store.get(), "hf_legacyplaintext");
  const after = fs.readFileSync(base, "utf-8");
  assert.ok(!after.includes("hf_legacyplaintext"), "legacy file should be re-encrypted in place");
  assert.equal(store.get(), "hf_legacyplaintext");
});

test("DpapiSecretStore falls back gracefully when DPAPI is unavailable", () => {
  const store = new DpapiSecretStore(tmpBase(), () => null);
  store.set("hf_fallbackvalue");
  assert.equal(store.get(), "hf_fallbackvalue");
  assert.match(store.description, /private file/);
});

test("dpapiScript uses ProtectedData with CurrentUser scope", () => {
  assert.match(dpapiScript("protect"), /ProtectedData\]::Protect/);
  assert.match(dpapiScript("protect"), /DataProtectionScope\]::CurrentUser/);
  assert.match(dpapiScript("unprotect"), /ProtectedData\]::Unprotect/);
});
