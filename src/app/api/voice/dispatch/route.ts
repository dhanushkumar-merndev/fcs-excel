import { NextResponse, type NextRequest } from "next/server";
import { dbErrorResponse, jsonError, requireApiStaff } from "@/lib/api";
import { createAdminClient } from "@/lib/supabase/admin";
import { voiceConfig } from "@/lib/voice/client";
import { runDispatch } from "@/lib/voice/dispatch";

export const maxDuration = 60;

/**
 * One AI calling pass: places calls for switched-on BDE 1 dialers, within the caps. Called every
 * minute by pg_cron + pg_net with a Bearer secret (installed by `pnpm voice:setup`; checked against
 * its hash in the database), or by an admin or manager.
 */
export async function POST(request: NextRequest) {
  const authorization = request.headers.get("authorization");
  const admin = createAdminClient();
  if (authorization) {
    const secret = authorization.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null;
    const { data: valid, error } = await admin.rpc("ai_check_secret", { p_secret: secret });
    if (error) return dbErrorResponse(error);
    if (!valid) return jsonError("Unauthorized.", 401);
  } else {
    const staff = await requireApiStaff(request, ["admin", "manager"]);
    if (staff instanceof NextResponse) return staff;
  }

  const cfg = voiceConfig();
  if (!cfg) return jsonError("AI calling is not configured: set VOICE_API_URL, VOICE_API_KEY and AI_AGENT_SERVICE_SECRET.", 503, { code: "not_configured" });

  try {
    return NextResponse.json({ ok: true, ...(await runDispatch(admin, cfg)) });
  } catch (error) {
    return dbErrorResponse(error as { code?: string; message?: string });
  }
}
