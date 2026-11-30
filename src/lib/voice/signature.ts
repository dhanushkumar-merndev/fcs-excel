import { createHmac, timingSafeEqual } from "node:crypto";

/** The voice backend signs each report less than 5 minutes before sending it. */
const MAX_AGE_SECONDS = 300;

/** `sha256=<hex HMAC-SHA256 of "{timestamp}.{body}">`, the scheme in voice-backend services/crm.rs. */
export function signBody(secret: string, timestamp: string, body: string) {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** Checks x-ai-agent-timestamp / x-ai-agent-signature against the raw request body. */
export function verifySignature(
  secret: string,
  timestamp: string | null,
  signature: string | null,
  body: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !timestamp || !signature || !/^\d{9,12}$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const expected = Buffer.from(signBody(secret, timestamp, body));
  const given = Buffer.from(signature.trim());
  return expected.length === given.length && timingSafeEqual(expected, given);
}
