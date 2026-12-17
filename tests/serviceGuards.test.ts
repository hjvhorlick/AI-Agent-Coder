import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AppService, ServiceError } from "../src/service.js";
import { MemorySecretStore } from "../src/secretStore.js";
import { SettingsStore } from "../src/settings.js";

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aica-svc-"));
  const settings = new SettingsStore(path.join(dir, "settings.json"));
  const svc = new AppService(settings, new MemorySecretStore());
  return { svc, settings, dir };
}

function makeProject(svc: AppService): string {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "aica-proj-"));
  fs.writeFileSync(path.join(proj, "index.html"), "<h1>Hello</h1>", "utf-8");
  fs.writeFileSync(path.join(proj, ".env"), "SECRET=1", "utf-8");
  fs.mkdirSync(path.join(proj, "node_modules"));
  fs.writeFileSync(path.join(proj, "node_modules", "dep.js"), "x=1", "utf-8");
  fs.mkdirSync(path.join(proj, "src"));
  fs.writeFileSync(path.join(proj, "src", "app.ts"), "export const x = 1;", "utf-8");
  svc.selectProject(proj);
  return proj;
}

test("selectProject accepts an existing folder and rejects a missing one", () => {
  const { svc } = makeService();
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), "aica-proj-"));
  const res = svc.selectProject(proj);
  assert.equal(res.ok, true);
  assert.throws(
    () => svc.selectProject(path.join(proj, "does-not-exist")),
    (e: unknown) => e instanceof ServiceError
  );
});

test("projectTree lists files but hides .env and node_modules", () => {
  const { svc } = makeService();
  makeProject(svc);
  const tree = svc.projectTree();
  const names = tree.children.map((c) => c.name);
  assert.ok(names.includes("index.html"));
  assert.ok(names.includes("src"));
  assert.ok(!names.includes(".env"), ".env must never be listed");
  assert.ok(!names.includes("node_modules"), "node_modules must be skipped");
});

test("readProjectFile reads text, blocks traversal, .env, and binary files", () => {
  const { svc } = makeService();
  const proj = makeProject(svc);
  const got = svc.readProjectFile("index.html");
  assert.match(got.content, /Hello/);

  assert.throws(() => svc.readProjectFile("../outside.txt"), /outside the project folder/);
  assert.throws(() => svc.readProjectFile(".env"), /secrets/);
  assert.throws(() => svc.readProjectFile("src/../../etc/passwd"), /outside the project folder/);

  fs.writeFileSync(path.join(proj, "blob.bin"), Buffer.from([0, 1, 2, 0, 255]));
  assert.throws(() => svc.readProjectFile("blob.bin"), /binary/);
});

test(
  "pickProjectFolder reports needs_path off Windows instead of faking a folder",
  { skip: process.platform === "win32" },
  () => {
    const { svc } = makeService();
    const res = svc.pickProjectFolder() as { ok: boolean; needs_path?: boolean };
    assert.equal(res.ok, false);
    assert.equal(res.needs_path, true);
  }
);
