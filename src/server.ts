import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { z } from "zod";
import type { Assistant } from "./assistant/assistant.ts";
import type { Config } from "./config.ts";
import type { KeyedQueue } from "./queue.ts";
import type { Store } from "./store.ts";
import { parseInbound } from "./whatsapp/inbound.ts";
import { verifySignature } from "./whatsapp/signature.ts";

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function buildApp(deps: { config: Config; store: Store; assistant: Assistant; queue: KeyedQueue }) {
  const { config, store, assistant, queue } = deps;
  const app = new Hono();

  app.get("/health", (c) =>
    c.json({
      ok: true,
      model: config.mockModel ? "mock" : config.CLAUDE_MODEL,
      whatsapp: config.mockWhatsApp ? "mock" : "cloud-api",
      schedule: config.mockSchedule ? "mock" : "booking-api",
    }),
  );

  // Meta calls this once when the webhook is registered and expects the challenge echoed back.
  app.get("/webhook", (c) => {
    const q = c.req.query();
    const token = config.WHATSAPP_VERIFY_TOKEN;
    if (q["hub.mode"] === "subscribe" && token && q["hub.verify_token"] && same(q["hub.verify_token"], token)) {
      return c.text(q["hub.challenge"] ?? "");
    }
    return c.text("forbidden", 403);
  });

  // Every customer message. Answer 200 fast (Meta retries slow or failed deliveries) and do the
  // work afterwards, in order per customer.
  app.post("/webhook", async (c) => {
    const raw = await c.req.text();
    if (!config.WHATSAPP_APP_SECRET || !verifySignature(raw, c.req.header("x-hub-signature-256"), config.WHATSAPP_APP_SECRET)) {
      return c.text("invalid signature", 401);
    }
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return c.text("invalid json", 400);
    }
    for (const msg of parseInbound(body)) void queue.push(msg.from, () => assistant.handle(msg));
    return c.text("ok");
  });

  // A person from the team finished: give the conversation back to the assistant.
  app.post("/admin/conversations/:phone/release", (c) => {
    const auth = c.req.header("authorization") ?? "";
    if (!config.ADMIN_TOKEN || !same(auth, `Bearer ${config.ADMIN_TOKEN}`)) return c.text("unauthorized", 401);
    const phone = c.req.param("phone");
    if (!store.conversation(phone)) return c.text("not found", 404);
    store.setHandoff(phone, false);
    store.log(phone, "event", "released back to the assistant");
    return c.json({ released: true });
  });

  // Mock mode only: a chat page that plays the customer and shows what the assistant did.
  if (config.mockWhatsApp) {
    const page = readFileSync(new URL("../public/simulator.html", import.meta.url), "utf8");
    const Send = z.object({
      from: z.string().regex(/^\d{10,15}$/),
      name: z.string().max(60).optional(),
      text: z.string().min(1).max(1000),
    });
    let seq = 0;

    app.get("/", (c) => c.redirect("/simulator"));
    app.get("/simulator", (c) => c.html(page));
    app.post("/simulator/messages", async (c) => {
      const p = Send.safeParse(await c.req.json().catch(() => null));
      if (!p.success) return c.json({ error: "invalid" }, 400);
      const msg = { id: `wamid.sim.${Date.now()}.${++seq}`, from: p.data.from, name: p.data.name, text: p.data.text, at: new Date() };
      await queue.push(msg.from, () => assistant.handle(msg));
      return c.json({ ok: true });
    });
    app.get("/simulator/messages", (c) => {
      const from = c.req.query("from") ?? "";
      const after = Number(c.req.query("after") ?? 0);
      return c.json({ entries: store.logSince(from, after), handoff: store.conversation(from)?.handoff ?? false });
    });
    app.post("/simulator/release", async (c) => {
      const { from } = (await c.req.json().catch(() => ({}))) as { from?: string };
      if (!from || !store.conversation(from)) return c.json({ error: "not found" }, 404);
      store.setHandoff(from, false);
      store.log(from, "event", "released back to the assistant");
      return c.json({ released: true });
    });
  }

  return app;
}
