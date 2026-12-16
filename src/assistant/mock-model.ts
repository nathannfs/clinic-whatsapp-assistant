import type Anthropic from "@anthropic-ai/sdk";
import type { Service } from "../scheduling/schedule.ts";
import type { Model, ModelReply, ModelRequest } from "./model.ts";

type Block = Anthropic.Beta.Messages.BetaContentBlock;
type Param = Anthropic.Beta.Messages.BetaMessageParam;

const WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

/**
 * A stand-in for Claude that runs with no key and no network. It is a handful of keyword rules,
 * not a language model, but it speaks the same protocol: it returns tool_use blocks, reads the
 * tool_result blocks the loop sends back, and ends with text. So the webhook, the loop, the tools,
 * the handoff and the simulator all run for real; only the "thinking" is fake.
 */
export class MockModel implements Model {
  name = "mock";
  private n = 0;

  private readonly services: Service[];

  constructor(services: Service[]) {
    this.services = services;
  }

  async next(req: ModelRequest): Promise<ModelReply> {
    const last = req.messages.at(-1);
    const results = blocksOf(last).filter((b) => b.type === "tool_result");
    if (results.length) return this.afterTool(req.messages, results[0] as Anthropic.Beta.Messages.BetaToolResultBlockParam);

    const raw = blocksOf(last)
      .filter((b) => b.type === "text")
      .map((b) => String(b.text))
      .join("\n");
    const ctx = /<context>([\s\S]*?)<\/context>/.exec(raw)?.[1] ?? "";
    const text = raw.replace(/<context>[\s\S]*?<\/context>/, "").trim().toLowerCase();
    const now = new Date(/now: (\S+)/.exec(ctx)?.[1] ?? Date.now());
    const name = /profile name: (.+)/.exec(ctx)?.[1]?.trim();

    if (/humano|atendente|pessoa|falar com algu|dor |doendo|lesão|cancelar|remarcar|reclama/.test(text)) {
      return this.tool("handoff_to_human", { reason: `Customer wrote: "${text.slice(0, 120)}"` });
    }

    const offered = lastSlots(req.messages);
    const time = /\b(\d{1,2})\s*(?:h|:)\s*(\d{2})?\b/.exec(text);
    if (offered && time) {
      const hh = time[1]!.padStart(2, "0");
      const mm = time[2] ?? "00";
      const slot = offered.slots.find((s) => s.local.includes(`${hh}:${mm}`));
      if (!slot)
        return this.text(
          `Esse horário não está livre. Os que tenho são: ${offered.slots
            .slice(0, 4)
            .map((s) => hour(s.local))
            .join(", ")}.`,
        );
      if (!name) return this.text("Perfeito! Em qual nome eu faço o agendamento?");
      return this.tool("book_appointment", { service_id: offered.serviceId, starts_at: slot.iso, customer_name: name });
    }

    const service = this.services.find((s) => text.includes(s.name.toLowerCase().split(" ")[0]!.slice(0, 5)));
    if (service || /agend|marcar|horário|horario|vaga|disponív/.test(text)) {
      const chosen = service ?? this.services[0]!;
      return this.tool("list_free_slots", { service_id: chosen.id, date: pickDate(text, now) });
    }

    const list = this.services.map((s) => s.name).join(", ");
    return this.text(
      `Olá${name ? `, ${name.split(" ")[0]}` : ""}! Sou a assistente da clínica. Atendemos ${list}. Quer ver os horários livres de algum deles?`,
    );
  }

  private afterTool(messages: Param[], result: Anthropic.Beta.Messages.BetaToolResultBlockParam): ModelReply {
    const use = blocksOf(messages.at(-2)).find((b) => b.type === "tool_use") as Anthropic.Beta.Messages.BetaToolUseBlock | undefined;
    const body = typeof result.content === "string" ? result.content : "";
    if (result.is_error) {
      return this.text(
        body.startsWith("slot_taken")
          ? "Esse horário acabou de ser ocupado. Quer que eu veja os próximos livres?"
          : "Tive um problema para consultar a agenda. Pode tentar de novo em instantes?",
      );
    }
    const data = JSON.parse(body);
    switch (use?.name) {
      case "list_free_slots": {
        if (!data.slots.length) return this.text("Nesse dia não há horários livres. Quer que eu veja outro dia?");
        const day = data.slots[0].local.split(",")[0];
        return this.text(
          `Para ${day} tenho: ${data.slots
            .slice(0, 4)
            .map((s: { local: string }) => hour(s.local))
            .join(", ")}. Qual fica melhor?`,
        );
      }
      case "book_appointment":
        return this.text(
          `Pronto, está marcado: ${data.service}, ${data.starts_local.replace(/, (\d{2}:\d{2})$/, ", às $1")}. Se precisar remarcar, é só escrever aqui.`,
        );
      case "handoff_to_human":
        return this.text("Vou passar sua conversa para alguém da equipe. Em breve uma pessoa te responde por aqui.");
      default:
        return this.text("Certo!");
    }
  }

  private text(text: string): ModelReply {
    return { stop_reason: "end_turn", content: [{ type: "text", text, citations: null } as Block] };
  }

  private tool(name: string, input: Record<string, unknown>): ModelReply {
    return { stop_reason: "tool_use", content: [{ type: "tool_use", id: `toolu_mock_${++this.n}_${Date.now()}`, name, input } as Block] };
  }
}

function blocksOf(m: Param | undefined): Array<{ type: string; [key: string]: any }> {
  if (!m) return [];
  return typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as never);
}

const hour = (local: string) => local.split(" ").at(-1)!.replace(":00", "h").replace(":", "h").replace(/^0/, "");

/** The most recent list_free_slots call and its result, if the customer was offered times. */
function lastSlots(messages: Param[]): { serviceId: string; slots: { iso: string; local: string }[] } | undefined {
  for (let i = messages.length - 1; i > 0; i--) {
    const use = blocksOf(messages[i - 1]).find((b) => b.type === "tool_use" && b.name === "list_free_slots") as
      Anthropic.Beta.Messages.BetaToolUseBlock | undefined;
    const res = blocksOf(messages[i]).find((b) => b.type === "tool_result") as Anthropic.Beta.Messages.BetaToolResultBlockParam | undefined;
    if (use && res && !res.is_error && typeof res.content === "string") {
      return { serviceId: (use.input as { service_id: string }).service_id, slots: JSON.parse(res.content).slots };
    }
  }
  return undefined;
}

/** "hoje", "amanhã" or a weekday name; otherwise the next opening day. */
function pickDate(text: string, now: Date): string {
  const local = new Date(now.getTime() - 3 * 3600_000); // São Paulo, UTC-3
  const day = (offset: number) => new Date(local.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  if (text.includes("hoje")) return day(0);
  const wd = WEEKDAYS.findIndex((w) => text.includes(w));
  if (wd >= 0) return day((wd - local.getUTCDay() + 7) % 7 || 7);
  const tomorrow = new Date(local.getTime() + 86_400_000).getUTCDay();
  return day(tomorrow === 0 ? 2 : 1);
}
