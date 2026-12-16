import type { Store } from "../store.ts";

export interface Sender {
  sendText(to: string, text: string): Promise<void>;
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * WhatsApp's customer-service window: a business may send free-form text only within 24 h
 * of the customer's last message. After that, only pre-approved templates are allowed and
 * the Cloud API rejects the call. Checking here turns a remote error into a clear local one.
 */
export class WindowGuard implements Sender {
  private readonly inner: Sender;
  private readonly store: Store;
  private readonly now: () => Date;

  constructor(inner: Sender, store: Store, now: () => Date = () => new Date()) {
    this.inner = inner;
    this.store = store;
    this.now = now;
  }

  async sendText(to: string, text: string) {
    const last = this.store.conversation(to)?.lastUserAt;
    if (!last || this.now().getTime() - last.getTime() > DAY) {
      throw new Error(`outside the 24-hour window for ${to}: only a template message can be sent`);
    }
    await this.inner.sendText(to, text);
    this.store.logOutgoing(to, text);
  }
}

/** The real thing: POST /{phone-number-id}/messages on the Graph API. */
export class CloudApiSender implements Sender {
  private readonly token: string;
  private readonly phoneNumberId: string;
  private readonly version: string;

  constructor(token: string, phoneNumberId: string, version: string) {
    this.token = token;
    this.phoneNumberId = phoneNumberId;
    this.version = version;
  }

  async sendText(to: string, text: string) {
    const res = await fetch(`https://graph.facebook.com/${this.version}/${this.phoneNumberId}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: text, preview_url: false } }),
    });
    if (!res.ok) throw new Error(`WhatsApp send failed: ${res.status} ${await res.text()}`);
  }
}

/** Mock mode: nothing leaves the machine; the simulator reads the outgoing log. */
export class NoopSender implements Sender {
  async sendText() {}
}
