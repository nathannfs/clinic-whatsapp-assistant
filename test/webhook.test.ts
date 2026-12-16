import assert from "node:assert/strict";
import { test } from "node:test";
import { sign } from "../src/whatsapp/signature.ts";
import { PHONE, SECRET, setup, webhookBody } from "./helpers.ts";

const post = (app: ReturnType<typeof setup>["app"], body: unknown, signature?: string) => {
  const raw = JSON.stringify(body);
  return app.request("/webhook", { method: "POST", body: raw, headers: { "x-hub-signature-256": signature ?? sign(raw, SECRET) } });
};

test("verification handshake echoes the challenge only with the right token", async () => {
  const { app } = setup();
  const ok = await app.request("/webhook?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=42");
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), "42");
  const bad = await app.request("/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=42");
  assert.equal(bad.status, 403);
});

test("unsigned or wrongly signed deliveries are refused before anything runs", async () => {
  const { app, store } = setup();
  const body = webhookBody([{ id: "wamid.1", from: PHONE, text: "oi" }]);
  assert.equal((await post(app, body, "sha256=00")).status, 401);
  assert.equal(store.conversation(PHONE), undefined);
});

test("a signed delivery is answered 200 and the reply goes out afterwards", async () => {
  const { app, queue, sender } = setup();
  const res = await post(app, webhookBody([{ id: "wamid.2", from: PHONE, text: "oi" }]));
  assert.equal(res.status, 200);
  await queue.idle();
  assert.equal(sender.sent.length, 1);
  assert.match(sender.sent[0]!.text, /Olá, Ana/);
});

test("Meta retrying the same message does not produce a second reply", async () => {
  const { app, queue, sender } = setup();
  const body = webhookBody([{ id: "wamid.3", from: PHONE, text: "oi" }]);
  await post(app, body);
  await post(app, body);
  await queue.idle();
  assert.equal(sender.sent.length, 1);
});

test("status receipts (no messages) are accepted and ignored", async () => {
  const { app, queue, sender } = setup();
  const res = await post(app, { entry: [{ changes: [{ value: { statuses: [{ id: "wamid.x", status: "read" }] } }] }] });
  assert.equal(res.status, 200);
  await queue.idle();
  assert.equal(sender.sent.length, 0);
});

test("releasing a conversation needs the admin token", async () => {
  const { app, say, store } = setup();
  await say("quero falar com um atendente");
  assert.equal(store.conversation(PHONE)!.handoff, true);
  const denied = await app.request(`/admin/conversations/${PHONE}/release`, { method: "POST" });
  assert.equal(denied.status, 401);
  const ok = await app.request(`/admin/conversations/${PHONE}/release`, { method: "POST", headers: { authorization: "Bearer admin" } });
  assert.equal(ok.status, 200);
  assert.equal(store.conversation(PHONE)!.handoff, false);
});
