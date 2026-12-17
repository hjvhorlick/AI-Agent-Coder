import assert from "node:assert/strict";
import { test } from "node:test";
import { redact } from "../src/redact.js";

test("redact scrubs Hugging Face tokens", () => {
  const out = redact("the token hf_abc123def456ghi789jkl is live");
  assert.ok(!out.includes("hf_abc123def456ghi789jkl"));
  assert.ok(out.includes("hf_••••••••"));
});

test("redact scrubs OpenRouter keys", () => {
  const out = redact("key sk-or-v1-0123456789abcdef0123456789abcdef failed");
  assert.ok(!out.includes("sk-or-v1-0123456789abcdef0123456789abcdef"));
  assert.ok(out.includes("sk-or-••••••••"));
});

test("redact scrubs extra secrets of 4+ chars and ignores short ones", () => {
  const out = redact("value=s3cr3t-value and ab stays", ["s3cr3t-value", "ab"]);
  assert.ok(!out.includes("s3cr3t-value"));
  assert.ok(out.includes("ab stays"));
});

test("redact is null/empty safe", () => {
  assert.equal(redact(null), "");
  assert.equal(redact(undefined), "");
  assert.equal(redact(""), "");
});
