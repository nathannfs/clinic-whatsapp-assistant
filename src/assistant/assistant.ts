import Anthropic from "@anthropic-ai/sdk";
import type { Schedule } from "../scheduling/schedule.ts";
import type { Store } from "../store.ts";
import type { InboundMessage } from "../whatsapp/inbound.ts";
import type { Sender } from "../whatsapp/sender.ts";
import type { Model } from "./model.ts";
import { systemPrompt } from "./prompt.ts";
import { runTool, toolDefinitions } from "./tools.ts";

type Param = Anthropic.Beta.Messages.BetaMessageParam;
type ToolUse = Anthropic.Beta.Messages.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;

const MAX_STEPS = 6; // tool calls per customer message: a guard against loops, never reached in practice
const DAY = 24 * 60 * 60 * 1000;
const SORRY = "Desculpe, tive um problema aqui. Já avisei a equipe e alguém te responde por aqui em breve.";

export class Assistant {
  private readonly system: string;
  private readonly tools: Anthropic.Beta.Messages.BetaTool[];

  private readonly store: Store;
  private readonly schedule: Schedule;
  private readonly model: Model;
  private readonly sender: Sender;
  private readonly now: () => Date;

  constructor(store: Store, schedule: Schedule, model: Model, sender: Sender, now: () => Date = () => new Date()) {
    this.store = store;
    this.schedule = schedule;
    this.model = model;
    this.sender = sender;
    this.now = now;
    this.system = systemPrompt(schedule);
    this.tools = toolDefinitions(schedule);
  }

  /** One customer message, start to finish. Called through the per-customer queue. */
  async handle(msg: InboundMessage): Promise<void> {
    if (!this.store.markSeen(msg.id)) return; // a webhook retry: already handled

    const before = this.store.conversation(msg.from);
    this.store.touch(msg.from, msg.name, msg.at);
    this.store.log(msg.from, "in", msg.text);

    if (before?.handoff) {
      this.store.log(msg.from, "event", "assistant paused: a person from the team is handling this conversation");
      return;
    }

    // A customer coming back after a day starts a fresh conversation. The old history is not
    // edited, it is set aside, so the request prefix stays append-only within a conversation.
    const stale = !before?.lastUserAt || this.now().getTime() - before.lastUserAt.getTime() > DAY;
    const history: Param[] = stale ? [] : before!.history;

    appendUser(history, [
      {
        type: "text",
        text: `<context>\nnow: ${this.now().toISOString()} (clinic time zone ${this.schedule.timeZone})\nprofile name: ${msg.name ?? "unknown"}\n</context>`,
      },
      { type: "text", text: msg.text },
    ]);

    try {
      const reply = await this.run(msg.from, history);
      if (reply) await this.send(msg.from, reply);
    } catch (e) {
      this.store.log(msg.from, "event", `error: ${describe(e)}`);
      this.store.setHandoff(msg.from, true);
      await this.send(msg.from, SORRY);
    } finally {
      this.store.saveHistory(msg.from, history);
    }
  }

  /** The tool-use loop: ask Claude, run the tools it asks for, send the results back, repeat. */
  private async run(phone: string, history: Param[]): Promise<string | undefined> {
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await this.model.next({ system: this.system, tools: this.tools, messages: history });
      history.push({ role: "assistant", content: res.content });

      if (res.stop_reason === "refusal") {
        this.handoff(phone, "the model declined to answer");
        return "Esse assunto eu prefiro passar para a equipe. Em breve uma pessoa te responde por aqui.";
      }

      const uses = res.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (res.stop_reason !== "tool_use" || uses.length === 0) {
        const text = res.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n")
          .trim();
        return text || undefined;
      }

      // Several calls in one turn run together, and all results go back in ONE user message.
      const results: ToolResult[] = await Promise.all(
        uses.map(async (use) => {
          this.store.log(phone, "tool", `${use.name} ${JSON.stringify(use.input)}`);
          const out = await runTool(use.name, use.input, {
            phone,
            schedule: this.schedule,
            handoff: (reason) => this.handoff(phone, reason),
          }).catch((e) => ({ content: `tool failed: ${describe(e)}`, isError: true }));
          this.store.log(phone, "tool", `→ ${out.isError ? "error: " : ""}${out.content.slice(0, 300)}`);
          return { type: "tool_result", tool_use_id: use.id, content: out.content, is_error: out.isError };
        }),
      );
      history.push({ role: "user", content: results });
    }
    this.handoff(phone, "too many tool calls for one message");
    return SORRY;
  }

  private handoff(phone: string, reason: string) {
    this.store.setHandoff(phone, true);
    this.store.log(phone, "event", `handed to the team: ${reason}`);
  }

  private async send(phone: string, text: string) {
    try {
      await this.sender.sendText(phone, text);
    } catch (e) {
      this.store.log(phone, "event", `not sent: ${describe(e)}`);
    }
  }
}

/** Adds blocks to the last user turn if there is one (a loop cut short), else opens a new turn. */
function appendUser(history: Param[], blocks: Anthropic.Beta.Messages.BetaTextBlockParam[]) {
  const last = history.at(-1);
  if (last?.role === "user" && Array.isArray(last.content)) last.content.push(...blocks);
  else history.push({ role: "user", content: blocks });
}

function describe(e: unknown): string {
  if (e instanceof Anthropic.RateLimitError) return "Claude rate limit";
  if (e instanceof Anthropic.AuthenticationError) return "Claude credentials rejected";
  if (e instanceof Anthropic.APIError) return `Claude API ${e.status}`;
  return e instanceof Error ? e.message : String(e);
}
