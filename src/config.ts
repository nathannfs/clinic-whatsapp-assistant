import { z } from "zod";

const blank = (v: unknown) => (v === "" ? undefined : v);
const optional = z.preprocess(blank, z.string().optional());

const Env = z.object({
  ANTHROPIC_API_KEY: optional,
  CLAUDE_MODEL: z.preprocess(blank, z.string().default("claude-opus-5-5")),
  CLAUDE_EFFORT: z.preprocess(blank, z.enum(["low", "medium", "high"]).default("low")),
  WHATSAPP_TOKEN: optional,
  WHATSAPP_PHONE_NUMBER_ID: optional,
  WHATSAPP_APP_SECRET: optional,
  WHATSAPP_VERIFY_TOKEN: optional,
  GRAPH_API_VERSION: z.preprocess(blank, z.string().default("v23.0")),
  BOOKING_API_URL: optional,
  BOOKING_SLUG: z.preprocess(blank, z.string().default("clinica-aurora")),
  ADMIN_TOKEN: optional,
  PORT: z.coerce.number().int().positive().default(3000),
  DB_PATH: z.preprocess(blank, z.string().default("data/assistant.db")),
  // Force mock mode even when keys are present (demos, tests).
  MOCK: z.preprocess(blank, z.enum(["0", "1"]).optional()),
  // Use Claude with the SDK's default credentials (e.g. `ant auth login`) and no key in env.
  USE_CLAUDE: z.preprocess(blank, z.enum(["0", "1"]).optional()),
});

export type Config = z.infer<typeof Env> & { mockModel: boolean; mockWhatsApp: boolean; mockSchedule: boolean };

export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env = Env.parse(source);
  const forced = env.MOCK === "1";
  return {
    ...env,
    // Real Claude only when asked for: a key in env, or USE_CLAUDE=1 to use the SDK's
    // default credentials (an `ant auth login` profile). Otherwise the mock answers.
    mockModel: forced || !(env.ANTHROPIC_API_KEY || env.USE_CLAUDE === "1"),
    mockWhatsApp: forced || !(env.WHATSAPP_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID && env.WHATSAPP_APP_SECRET),
    mockSchedule: forced || !env.BOOKING_API_URL,
  };
}
