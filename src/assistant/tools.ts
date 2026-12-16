import { createHash } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Schedule } from "../scheduling/schedule.ts";
import { SlotTakenError } from "../scheduling/schedule.ts";

type Tool = Anthropic.Beta.Messages.BetaTool;

/**
 * Three tools, defined once in a fixed order (they are part of the cached prefix).
 * strict: true makes the API guarantee the arguments match the schema; the Zod check below
 * still runs, because a schema can't say "this service exists" or "this date is real".
 */
export function toolDefinitions(schedule: Schedule): Tool[] {
  const serviceIds = schedule.services.map((s) => s.id);
  return [
    {
      name: "list_free_slots",
      description:
        "Free start times for one service on one local date at the clinic. Returns ISO times in UTC and the same times in clinic local time. Call this before offering any time.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          service_id: { type: "string", enum: serviceIds, description: "Service id from the list in the instructions." },
          date: { type: "string", description: "Local date, YYYY-MM-DD." },
        },
        required: ["service_id", "date"],
        additionalProperties: false,
      },
    },
    {
      name: "book_appointment",
      description:
        "Books one appointment for the customer of this conversation (their phone is known; do not ask for it). starts_at must be one of the ISO times list_free_slots returned. Safe to call twice for the same slot: it will not book twice.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          service_id: { type: "string", enum: serviceIds },
          starts_at: { type: "string", description: "ISO 8601 time exactly as returned by list_free_slots." },
          customer_name: { type: "string", description: "Full name to book under." },
        },
        required: ["service_id", "starts_at", "customer_name"],
        additionalProperties: false,
      },
    },
    {
      name: "handoff_to_human",
      description:
        "Hands the conversation to the clinic team and pauses the assistant for this customer until a person releases it. Use for clinical questions, pain or injury, cancellations, reschedules, complaints, anything not covered, or when the customer asks for a person.",
      strict: true,
      input_schema: {
        type: "object",
        properties: {
          reason: { type: "string", description: "One line for the team: what the customer needs." },
        },
        required: ["reason"],
        additionalProperties: false,
      },
    },
  ];
}

const SlotsInput = z.object({ service_id: z.string(), date: z.iso.date() });
const BookInput = z.object({
  service_id: z.string(),
  starts_at: z.iso.datetime({ offset: true }),
  customer_name: z.string().trim().min(2).max(80),
});
const HandoffInput = z.object({ reason: z.string().min(1).max(500) });

export interface ToolContext {
  phone: string;
  schedule: Schedule;
  handoff(reason: string): void;
}

export interface ToolOutcome {
  content: string;
  isError: boolean;
}

/** The same customer, service and time always give the same key, so a repeated call is a replay. */
export function bookingKey(phone: string, serviceId: string, startsAt: string): string {
  const h = createHash("sha256")
    .update(`${phone}|${serviceId}|${new Date(startsAt).toISOString()}`)
    .digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const localTime = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat("pt-BR", {
    timeZone,
    weekday: "long",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(iso));

export async function runTool(name: string, input: unknown, ctx: ToolContext): Promise<ToolOutcome> {
  const fail = (content: string): ToolOutcome => ({ content, isError: true });
  const ok = (value: unknown): ToolOutcome => ({ content: JSON.stringify(value), isError: false });
  const service = (id: string) => ctx.schedule.services.find((s) => s.id === id);

  switch (name) {
    case "list_free_slots": {
      const p = SlotsInput.safeParse(input);
      if (!p.success) return fail(`invalid input: ${p.error.issues[0]?.message}`);
      if (!service(p.data.service_id)) return fail("unknown service_id");
      const slots = await ctx.schedule.freeSlots(p.data.service_id, p.data.date);
      return ok({ date: p.data.date, slots: slots.map((iso) => ({ iso, local: localTime(iso, ctx.schedule.timeZone) })) });
    }
    case "book_appointment": {
      const p = BookInput.safeParse(input);
      if (!p.success) return fail(`invalid input: ${p.error.issues[0]?.message}`);
      if (!service(p.data.service_id)) return fail("unknown service_id");
      try {
        const b = await ctx.schedule.book({
          serviceId: p.data.service_id,
          startsAt: p.data.starts_at,
          customerName: p.data.customer_name,
          customerPhone: ctx.phone,
          idempotencyKey: bookingKey(ctx.phone, p.data.service_id, p.data.starts_at),
        });
        return ok({
          booked: true,
          id: b.id,
          starts_local: localTime(b.startsAt, ctx.schedule.timeZone),
          service: service(p.data.service_id)!.name,
        });
      } catch (e) {
        if (e instanceof SlotTakenError)
          return fail("slot_taken: this time is no longer free. Call list_free_slots again and offer other times.");
        throw e;
      }
    }
    case "handoff_to_human": {
      const p = HandoffInput.safeParse(input);
      if (!p.success) return fail("invalid input: reason is required");
      ctx.handoff(p.data.reason);
      return ok({ handed_off: true });
    }
    default:
      return fail(`unknown tool ${name}`);
  }
}
