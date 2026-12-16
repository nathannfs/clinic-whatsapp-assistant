import { z } from "zod";

// The parts of the Cloud API webhook payload this app reads. Everything else is ignored,
// including delivery and read receipts ("statuses"), which arrive on the same URL.
const Payload = z.object({
  entry: z.array(
    z.object({
      changes: z.array(
        z.object({
          value: z.object({
            contacts: z.array(z.object({ wa_id: z.string(), profile: z.object({ name: z.string() }).optional() })).optional(),
            messages: z
              .array(
                z.object({
                  id: z.string(),
                  from: z.string(),
                  timestamp: z.string(),
                  type: z.string(),
                  text: z.object({ body: z.string() }).optional(),
                }),
              )
              .optional(),
          }),
        }),
      ),
    }),
  ),
});

export interface InboundMessage {
  id: string; // wamid..., unique per message: the key for deduplication
  from: string; // customer's number, digits only
  name?: string;
  text: string;
  at: Date;
}

/** Extracts customer messages. Non-text messages become a short placeholder the bot can answer. */
export function parseInbound(body: unknown): InboundMessage[] {
  const parsed = Payload.safeParse(body);
  if (!parsed.success) return [];
  const out: InboundMessage[] = [];
  for (const entry of parsed.data.entry) {
    for (const change of entry.changes) {
      const names = new Map((change.value.contacts ?? []).map((c) => [c.wa_id, c.profile?.name]));
      for (const m of change.value.messages ?? []) {
        out.push({
          id: m.id,
          from: m.from,
          name: names.get(m.from),
          text: m.type === "text" && m.text ? m.text.body : `[${m.type} message]`,
          at: new Date(Number(m.timestamp) * 1000),
        });
      }
    }
  }
  return out;
}
