import { serve } from "@hono/node-server";
import { Assistant } from "./assistant/assistant.ts";
import { MockModel } from "./assistant/mock-model.ts";
import { ClaudeModel } from "./assistant/model.ts";
import { loadConfig } from "./config.ts";
import { KeyedQueue } from "./queue.ts";
import { BookingApiSchedule } from "./scheduling/booking-api.ts";
import { MockSchedule } from "./scheduling/mock-schedule.ts";
import { buildApp } from "./server.ts";
import { Store } from "./store.ts";
import { CloudApiSender, NoopSender, WindowGuard } from "./whatsapp/sender.ts";

const config = loadConfig();
const store = new Store(config.DB_PATH);
const schedule = config.mockSchedule ? new MockSchedule() : await BookingApiSchedule.connect(config.BOOKING_API_URL!, config.BOOKING_SLUG);
const model = config.mockModel ? new MockModel(schedule.services) : new ClaudeModel(config.CLAUDE_MODEL, config.CLAUDE_EFFORT);
const inner = config.mockWhatsApp
  ? new NoopSender()
  : new CloudApiSender(config.WHATSAPP_TOKEN!, config.WHATSAPP_PHONE_NUMBER_ID!, config.GRAPH_API_VERSION);
const queue = new KeyedQueue();
const assistant = new Assistant(store, schedule, model, new WindowGuard(inner, store));

serve({ fetch: buildApp({ config, store, assistant, queue }).fetch, port: config.PORT }, ({ port }) => {
  console.log(`clinic assistant on http://localhost:${port}`);
  console.log(
    `  model: ${model.name} · whatsapp: ${config.mockWhatsApp ? "mock" : "cloud api"} · schedule: ${config.mockSchedule ? "mock" : "booking api"}`,
  );
  if (config.mockWhatsApp) console.log(`  simulator: http://localhost:${port}/simulator`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await queue.idle();
    store.close();
    process.exit(0);
  });
}
