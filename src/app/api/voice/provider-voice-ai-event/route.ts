import type { NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { handleVoiceCallback } from "@/lib/voice/callback";

export const maxDuration = 60;

/**
 * Voice backend → CRM: `answered` (the customer picked up), `ended` (no conversation: not picked
 * up, busy, failed) and `recording` (stored on the VPS; its temporary URL is ignored, the lead page
 * asks the backend for a fresh link each time). Signed; see src/lib/voice/signature.ts.
 */
export async function POST(request: NextRequest) {
  return handleVoiceCallback(request, async (body) => {
    const event = typeof body.event === "string" ? body.event : "";
    const payload = { status: body.status ?? null, duration_seconds: body.duration_seconds ?? null };
    return createAdminClient().rpc("ai_call_event", {
      p_id: body.call_id,
      p_token: body.context_token,
      p_event: event,
      p_payload: payload,
    });
  });
}
