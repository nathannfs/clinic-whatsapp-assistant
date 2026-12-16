import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type Anthropic from "@anthropic-ai/sdk";

type History = Anthropic.Beta.Messages.BetaMessageParam[];

export interface Conversation {
  phone: string;
  name: string | null;
  lastUserAt: Date | null;
  handoff: boolean;
  history: History;
}

export interface LogEntry {
  id: number;
  phone: string;
  kind: "in" | "out" | "tool" | "event";
  text: string;
  at: string;
}

/**
 * Everything the assistant remembers, in one SQLite file (Node's built-in node:sqlite).
 * - seen_messages: WhatsApp retries a webhook until it gets a 200, so the same message can
 *   arrive twice. The primary key makes "have I handled this?" one atomic insert.
 * - conversations: the Claude history per customer, the 24 h window and the handoff flag.
 * - log: what was said and done, for the simulator and for a human reading back.
 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      pragma journal_mode = wal;
      create table if not exists seen_messages (id text primary key, at text not null);
      create table if not exists conversations (
        phone text primary key,
        name text,
        last_user_at text,
        handoff integer not null default 0,
        history text not null default '[]'
      );
      create table if not exists log (
        id integer primary key autoincrement,
        phone text not null,
        kind text not null,
        text text not null,
        at text not null
      );
      create index if not exists log_phone on log (phone, id);
    `);
  }

  /** True the first time an id is seen, false for every repeat. */
  markSeen(messageId: string): boolean {
    const r = this.db.prepare("insert or ignore into seen_messages (id, at) values (?, ?)").run(messageId, new Date().toISOString());
    return r.changes === 1;
  }

  conversation(phone: string): Conversation | undefined {
    const row = this.db.prepare("select * from conversations where phone = ?").get(phone) as
      { phone: string; name: string | null; last_user_at: string | null; handoff: number; history: string } | undefined;
    if (!row) return undefined;
    return {
      phone: row.phone,
      name: row.name,
      lastUserAt: row.last_user_at ? new Date(row.last_user_at) : null,
      handoff: row.handoff === 1,
      history: JSON.parse(row.history) as History,
    };
  }

  touch(phone: string, name: string | undefined, at: Date) {
    this.db
      .prepare(
        `insert into conversations (phone, name, last_user_at) values (?, ?, ?)
         on conflict (phone) do update set name = coalesce(excluded.name, name), last_user_at = excluded.last_user_at`,
      )
      .run(phone, name ?? null, at.toISOString());
  }

  saveHistory(phone: string, history: History) {
    this.db.prepare("update conversations set history = ? where phone = ?").run(JSON.stringify(history), phone);
  }

  setHandoff(phone: string, on: boolean) {
    this.db.prepare("update conversations set handoff = ? where phone = ?").run(on ? 1 : 0, phone);
  }

  log(phone: string, kind: LogEntry["kind"], text: string) {
    this.db.prepare("insert into log (phone, kind, text, at) values (?, ?, ?, ?)").run(phone, kind, text, new Date().toISOString());
  }

  logOutgoing(phone: string, text: string) {
    this.log(phone, "out", text);
  }

  logSince(phone: string, afterId = 0): LogEntry[] {
    return this.db.prepare("select * from log where phone = ? and id > ? order by id").all(phone, afterId) as unknown as LogEntry[];
  }

  close() {
    this.db.close();
  }
}
