import "server-only";
import { NextResponse, after, type NextRequest } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api";
import { createAdminClient } from "@/lib/supabase/admin";
import { voiceConfig, type VoiceConfig } from "./client";
import { runDispatch } from "./dispatch";
import { verifySignature } from "./signature";

const reference = z.object({
  call_id: z.string().uuid(),
  context_token: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * Shared handling for the voice backend's signed reports: checks the signature, then runs `apply`.
 * 4xx answers are final for the backend; 5xx and network failures are retried for about two
 * minutes, so a database hiccup here loses nothing.
 */
export async function handleVoiceCallback(
  request: NextRequest,
  apply: (body: Record<string, unknown> & z.infer<typeof reference>) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>,
) {
  const cfg = voiceConfig();
  if (!cfg) return jsonError("AI calling is not configured.", 503);
  const raw = await request.text();
  if (raw.length > 1_000_000) return jsonError("Too large.", 413);
  if (!verifySignature(cfg.secret, request.headers.get("x-ai-agent-timestamp"), request.headers.get("x-ai-agent-signature"), raw)) {
    return jsonError("Invalid signature.", 401);
  }
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return jsonError("Invalid JSON.", 400);
  }
  const ref = reference.safeParse(body);
  if (!ref.success) return jsonError("Missing call reference.", 400);

  const { data, error } = await apply({ ...(body as Record<string, unknown>), ...ref.data });
  if (error) {
    if (error.code === "CR404") return jsonError("Unknown call.", 404);
    if (error.code === "CR422") return jsonError(error.message ?? "Rejected.", 422);
    console.error("AI call callback failed", error);
    return jsonError("Could not record the report.", 500);
  }
  // A call slot is free: call the next lead now rather than at the next cron minute.
  if ((data as { dispatch?: boolean } | null)?.dispatch) dispatchSoon(cfg);
  return NextResponse.json({ ok: true });
}

/** Runs a dispatcher pass after the response is sent. */
export function dispatchSoon(cfg: VoiceConfig) {
  after(async () => {
    try {
      await runDispatch(createAdminClient(), cfg);
    } catch (error) {
      console.error("AI dispatch after callback failed", error);
    }
  });
}
