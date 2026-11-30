import { NextResponse, type NextRequest } from "next/server";
import { jsonError, requireApiStaff } from "@/lib/api";
import { createClient } from "@/lib/supabase/server";
import { VoiceError, recordingLink, voiceConfig } from "@/lib/voice/client";

/**
 * Plays an AI call's recording: checks that the signed-in person may see the lead (RLS on
 * ai_calls), asks the voice backend for a short-lived link and redirects to it. Recordings stay on
 * the VPS.
 */
export async function GET(request: NextRequest, ctx: RouteContext<"/api/voice/recordings/[id]">) {
  const staff = await requireApiStaff(request);
  if (staff instanceof NextResponse) return staff;
  const { id } = await ctx.params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return jsonError("Recording not found.", 404);

  const supabase = await createClient();
  const { data } = await supabase.from("ai_calls").select("voice_call_id, has_recording").eq("id", id).maybeSingle();
  if (!data?.voice_call_id || !data.has_recording) return jsonError("Recording not found.", 404);

  const cfg = voiceConfig();
  if (!cfg) return jsonError("AI calling is not configured.", 503);
  try {
    const link = await recordingLink(cfg, data.voice_call_id);
    return NextResponse.redirect(link.url, { status: 302, headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    if (error instanceof VoiceError && error.code === "not_found") return jsonError("Recording not found.", 404);
    if (error instanceof VoiceError && error.code === "conflict") return jsonError("Recording links are turned off on the voice server.", 409);
    console.error("Recording link failed", error);
    return jsonError("The recording is not available right now.", 502);
  }
}
