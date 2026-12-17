import assert from "node:assert/strict";
import { test } from "node:test";
import { isBlockedProxyHeader } from "../src/proxyHeaders.js";

test("embedding blockers are stripped from preview responses", () => {
  assert.ok(isBlockedProxyHeader("X-Frame-Options"));
  assert.ok(isBlockedProxyHeader("content-security-policy"));
  assert.ok(isBlockedProxyHeader("Content-Security-Policy-Report-Only"));
  assert.ok(isBlockedProxyHeader("Transfer-Encoding"));
});

test("normal preview headers pass through untouched", () => {
  assert.ok(!isBlockedProxyHeader("Content-Type"));
  assert.ok(!isBlockedProxyHeader("Cache-Control"));
  assert.ok(!isBlockedProxyHeader("ETag"));
});
