import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Meta signs every webhook with the app secret: header X-Hub-Signature-256 = "sha256=" + HMAC
 * of the raw body. It must be checked on the exact bytes received, before JSON parsing, and
 * compared in constant time so the response time leaks nothing about the expected value.
 */
export function verifySignature(rawBody: string, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", appSecret).update(rawBody, "utf8").digest();
  const received = Buffer.from(header.slice("sha256=".length), "hex");
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export const sign = (rawBody: string, appSecret: string) =>
  `sha256=${createHmac("sha256", appSecret).update(rawBody, "utf8").digest("hex")}`;
