import { Assistant } from "../src/assistant/assistant.ts";
import { MockModel } from "../src/assistant/mock-model.ts";
import type { Model } from "../src/assistant/model.ts";
import { loadConfig } from "../src/config.ts";
import { KeyedQueue } from "../src/queue.ts";
import { MockSchedule } from "../src/scheduling/mock-schedule.ts";
import { buildApp } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { type Sender, WindowGuard } from "../src/whatsapp/sender.ts";

export const SECRET = "test-app-secret";
export const PHONE = "5516999990001";

/** Tuesday 15 Dec 2026, 09:00 in São Paulo. "amanhã" is Wednesday the 16th. */
export const clock = { now: new Date("2026-12-15T12:00:00Z") };
export const now = () => clock.now;

export class RecordingSender implements Sender {
  sent: { to: string; text: string }[] = [];
  async sendText(to: string, text: string) {
    this.sent.push({ to, text });
  }
}

export function setup(opts: { model?: Model } = {}) {
  clock.now = new Date("2026-12-15T12:00:00Z");
  const config = loadConfig({ WHATSAPP_APP_SECRET: SECRET, WHATSAPP_VERIFY_TOKEN: "verify-me", ADMIN_TOKEN: "admin", DB_PATH: ":memory:" });
  const store = new Store(":memory:");
  const schedule = new MockSchedule(now);
  const model = opts.model ?? new MockModel(schedule.services);
  const sender = new RecordingSender();
  const queue = new KeyedQueue();
  const assistant = new Assistant(store, schedule, model, new WindowGuard(sender, store, now), now);
  const app = buildApp({ config: { ...config, mockWhatsApp: true }, store, assistant, queue });
  let n = 0;
  const say = (text: string, from = PHONE, name = "Ana Souza") =>
    assistant.handle({ id: `wamid.test.${++n}`, from, name, text, at: clock.now });
  return { config, store, schedule, sender, queue, assistant, app, say };
}

/** A webhook body shaped like the ones Meta sends. */
export function webhookBody(messages: { id: string; from: string; text: string }[]) {
  return {
    object: "whatsapp_business_account",
    entry: [
      {
        id: "WABA_ID",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: { display_phone_number: "551630000000", phone_number_id: "PHONE_ID" },
              contacts: messages.map((m) => ({ wa_id: m.from, profile: { name: "Ana Souza" } })),
              messages: messages.map((m) => ({ id: m.id, from: m.from, timestamp: "1797336000", type: "text", text: { body: m.text } })),
            },
          },
        ],
      },
    ],
  };
}
