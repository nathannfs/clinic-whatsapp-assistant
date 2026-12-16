import assert from "node:assert/strict";
import { test } from "node:test";
import type Anthropic from "@anthropic-ai/sdk";
import type { Model, ModelReply, ModelRequest } from "../src/assistant/model.ts";
import { bookingKey } from "../src/assistant/tools.ts";
import { KeyedQueue } from "../src/queue.ts";
import { PHONE, clock, setup } from "./helpers.ts";

type Block = Anthropic.Beta.Messages.BetaContentBlock;

test("books a pilates class from first message to confirmation", async () => {
  const { say, sender, store } = setup();
  await say("Oi! Queria marcar pilates amanhã");
  assert.match(sender.sent.at(-1)!.text, /quarta-feira.*: 8h, 9h, 10h, 11h/);

  await say("10h");
  assert.match(sender.sent.at(-1)!.text, /Pronto, está marcado: Pilates individual, quarta-feira, 16\/12, às 10:00/);

  const tools = store
    .logSince(PHONE)
    .filter((e) => e.kind === "tool")
    .map((e) => e.text);
  assert.ok(tools.some((t) => t.startsWith("list_free_slots")));
  assert.ok(tools.some((t) => t.startsWith("book_appointment")));
});

test("a booked time disappears for the next customer", async () => {
  const { say, sender } = setup();
  await say("pilates amanhã");
  await say("10h");
  await say("pilates amanhã", "5516999990002", "Bruno Lima");
  assert.doesNotMatch(sender.sent.at(-1)!.text, /10h/);
});

test("the same customer, service and time always map to one booking key", () => {
  const a = bookingKey(PHONE, "pilates", "2026-12-16T13:00:00.000Z");
  assert.equal(a, bookingKey(PHONE, "pilates", "2026-12-16T10:00:00-03:00"));
  assert.notEqual(a, bookingKey("5516999990002", "pilates", "2026-12-16T13:00:00.000Z"));
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("handoff pauses the assistant until a person releases the conversation", async () => {
  const { say, sender, store } = setup();
  await say("estou com dor no joelho, podem me ajudar?");
  assert.match(sender.sent.at(-1)!.text, /alguém da equipe/);
  assert.equal(store.conversation(PHONE)!.handoff, true);

  const before = sender.sent.length;
  await say("alô?");
  assert.equal(sender.sent.length, before, "no bot reply while a person is handling it");

  store.setHandoff(PHONE, false);
  await say("oi de novo");
  assert.equal(sender.sent.length, before + 1);
});

test("nothing free-form is sent more than 24 hours after the customer's last message", async () => {
  const { say, sender, store } = setup();
  await say("oi");
  clock.now = new Date(clock.now.getTime() + 25 * 3600_000);
  const guard = (store as unknown as { conversation: typeof store.conversation }).conversation(PHONE)!;
  assert.ok(guard.lastUserAt);
  const { WindowGuard } = await import("../src/whatsapp/sender.ts");
  await assert.rejects(new WindowGuard(sender, store, () => clock.now).sendText(PHONE, "lembrete"), /24-hour window/);
});

test("a customer back after a day starts a fresh history", async () => {
  const { say, store } = setup();
  await say("pilates amanhã");
  assert.ok(store.conversation(PHONE)!.history.length > 2);
  clock.now = new Date(clock.now.getTime() + 30 * 3600_000);
  await say("oi");
  assert.equal(store.conversation(PHONE)!.history.length, 2);
});

/** A model that replays a fixed script, and records what it was sent. */
class Scripted implements Model {
  name = "scripted";
  seen: ModelRequest[] = [];
  private readonly replies: ModelReply[];
  constructor(replies: ModelReply[]) {
    this.replies = replies;
  }
  async next(req: ModelRequest) {
    this.seen.push(structuredClone(req));
    return this.replies.shift() ?? { stop_reason: "end_turn" as const, content: [{ type: "text", text: "ok", citations: null } as Block] };
  }
}
const use = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as Block;

test("parallel tool calls come back as one user message with every result", async () => {
  const model = new Scripted([
    {
      stop_reason: "tool_use",
      content: [
        use("t1", "list_free_slots", { service_id: "fisio", date: "2026-12-16" }),
        use("t2", "list_free_slots", { service_id: "pilates", date: "2026-12-16" }),
      ],
    },
  ]);
  const { say } = setup({ model });
  await say("fisio ou pilates amanhã?");
  const second = model.seen[1]!.messages.at(-1)!;
  assert.equal(second.role, "user");
  const ids = (second.content as Anthropic.Beta.Messages.BetaToolResultBlockParam[]).map((b) => b.tool_use_id);
  assert.deepEqual(ids, ["t1", "t2"]);
});

test("the system prompt and tools are byte-identical on every request (cacheable prefix)", async () => {
  const model = new Scripted([]);
  const { say } = setup({ model });
  await say("oi");
  clock.now = new Date(clock.now.getTime() + 60_000);
  await say("tudo bem?");
  assert.equal(model.seen[0]!.system, model.seen[1]!.system);
  assert.deepEqual(model.seen[0]!.tools, model.seen[1]!.tools);
  assert.doesNotMatch(model.seen[0]!.system, /2026-12-15T/, "the clock lives in the user turn, not the system prompt");
});

test("bad tool input goes back to the model as an error, not a crash", async () => {
  const model = new Scripted([
    { stop_reason: "tool_use", content: [use("t1", "list_free_slots", { service_id: "fisio", date: "amanhã" })] },
  ]);
  const { say } = setup({ model });
  await say("fisio");
  const result = (model.seen[1]!.messages.at(-1)!.content as Anthropic.Beta.Messages.BetaToolResultBlockParam[])[0]!;
  assert.equal(result.is_error, true);
});

test("a refusal hands the conversation to the team", async () => {
  const { say, sender, store } = setup({ model: new Scripted([{ stop_reason: "refusal", content: [] }]) });
  await say("...");
  assert.equal(store.conversation(PHONE)!.handoff, true);
  assert.match(sender.sent.at(-1)!.text, /equipe/);
});

test("a model that never stops calling tools is cut off and handed off", async () => {
  const loop = Array.from({ length: 10 }, (_, i) => ({
    stop_reason: "tool_use" as const,
    content: [use(`t${i}`, "list_free_slots", { service_id: "fisio", date: "2026-12-16" })],
  }));
  const { say, store } = setup({ model: new Scripted(loop) });
  await say("fisio");
  assert.equal(store.conversation(PHONE)!.handoff, true);
});

test("messages from one customer run in order; different customers do not wait for each other", async () => {
  const q = new KeyedQueue();
  const order: string[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  void q.push("a", async () => {
    await sleep(30);
    order.push("a1");
  });
  void q.push("a", async () => {
    order.push("a2");
  });
  void q.push("b", async () => {
    order.push("b1");
  });
  await q.idle();
  assert.deepEqual(order, ["b1", "a1", "a2"]);
});
