import Anthropic from "@anthropic-ai/sdk";

export type ModelReply = Pick<Anthropic.Beta.Messages.BetaMessage, "content" | "stop_reason">;

export interface ModelRequest {
  system: string;
  tools: Anthropic.Beta.Messages.BetaTool[];
  messages: Anthropic.Beta.Messages.BetaMessageParam[];
}

/** One step of the conversation: the history in, Claude's next message out. */
export interface Model {
  name: string;
  next(req: ModelRequest): Promise<ModelReply>;
}

export class ClaudeModel implements Model {
  private readonly client: Anthropic;

  readonly name: string;
  private readonly effort: "low" | "medium" | "high";

  constructor(name: string, effort: "low" | "medium" | "high", client?: Anthropic) {
    this.name = name;
    this.effort = effort;
    // No key passed: the SDK reads ANTHROPIC_API_KEY or an `ant auth login` profile.
    this.client = client ?? new Anthropic();
  }

  async next(req: ModelRequest): Promise<ModelReply> {
    const res = await this.client.beta.messages.create({
      model: this.name,
      max_tokens: 16000,
      // Chat replies are short and routine: low effort keeps them fast and cheap.
      output_config: { effort: this.effort },
      // If a safety classifier declines, the API retries on a fallback model it picks.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // tools + system are identical on every request: cache them once (breakpoint 1),
      // and let the growing conversation be cached too (automatic breakpoint on the last block).
      system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
      cache_control: { type: "ephemeral" },
      tools: req.tools,
      messages: req.messages,
    });
    const u = res.usage;
    console.log(
      `[claude] ${res.model} stop=${res.stop_reason} in=${u.input_tokens} cache_read=${u.cache_read_input_tokens ?? 0} cache_write=${u.cache_creation_input_tokens ?? 0} out=${u.output_tokens}`,
    );
    return res;
  }
}
