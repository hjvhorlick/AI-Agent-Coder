import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SettingsStore } from "../src/settings.js";

function tmpSettingsPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aica-settings-"));
  return path.join(dir, "settings.json");
}

test("fresh store defaults to Auto FREE mode", () => {
  const store = new SettingsStore(tmpSettingsPath());
  const s = store.get();
  assert.equal(s.hf_model, "auto/free");
  assert.equal(s.agent, "build");
  assert.equal(s.project_dir, "");
});

test("legacy empty hf_model is normalized to auto/free, other fields kept", () => {
  const p = tmpSettingsPath();
  fs.writeFileSync(p, JSON.stringify({ hf_model: "", project_dir: "/somewhere/app", agent: "plan" }), "utf-8");
  const s = new SettingsStore(p).get();
  assert.equal(s.hf_model, "auto/free");
  assert.equal(s.project_dir, "/somewhere/app");
  assert.equal(s.agent, "plan");
});

test("explicit model choice is preserved across reloads", () => {
  const p = tmpSettingsPath();
  const first = new SettingsStore(p);
  first.update({ hf_model: "openrouter/some/model:free" });
  const second = new SettingsStore(p);
  assert.equal(second.get().hf_model, "openrouter/some/model:free");
});
