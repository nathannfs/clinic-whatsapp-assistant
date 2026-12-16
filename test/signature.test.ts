import assert from "node:assert/strict";
import { test } from "node:test";
import { sign, verifySignature } from "../src/whatsapp/signature.ts";

const body = '{"entry":[]}';

test("accepts the signature Meta would send for this exact body", () => {
  assert.equal(verifySignature(body, sign(body, "secret"), "secret"), true);
});

test("rejects a body changed by one byte, the wrong secret, and malformed headers", () => {
  assert.equal(verifySignature(body + " ", sign(body, "secret"), "secret"), false);
  assert.equal(verifySignature(body, sign(body, "other"), "secret"), false);
  assert.equal(verifySignature(body, undefined, "secret"), false);
  assert.equal(verifySignature(body, "sha1=abc", "secret"), false);
  assert.equal(verifySignature(body, "sha256=abcd", "secret"), false);
});
