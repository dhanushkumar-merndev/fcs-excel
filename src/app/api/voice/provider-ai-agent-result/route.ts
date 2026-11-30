import type { NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { handleVoiceCallback } from "@/lib/voice/callback";

export const maxDuration = 60;

/**
 * Voice backend → CRM, once per call that had a media stream: outcome, summary, the details the
 * agent heard (answers) and the transcript (turns). Signed; see src/lib/voice/signature.ts.
 */
export async function POST(request: NextRequest) {
  return handleVoiceCallback(request, async (body) => {
    const result = {
      outcome: body.outcome ?? null,
      language: body.language ?? null,
      summary: body.summary ?? null,
      answers: body.answers ?? {},
      turns: body.turns ?? [],
      duration_seconds: body.duration_seconds ?? null,
    };
    return createAdminClient().rpc("ai_call_result", {
      p_id: body.call_id,
      p_token: body.context_token,
      p_result: result,
    });
  });
}
