"use server";

import { after } from "next/server";
import { refresh } from "next/cache";
import { z } from "zod";
import { fromDbError, invalid, ok, type ActionResult } from "@/lib/action-result";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { voiceConfig } from "@/lib/voice/client";
import { runDispatch } from "@/lib/voice/dispatch";

/**
 * A BDE 1 person's own AI calling switch (an admin or manager may pass someone else's id).
 * Switching on starts calling straight away instead of at the next cron minute.
 */
export async function setAiDialer(input: { enabled: boolean; profileId?: string }): Promise<ActionResult<{ enabled: boolean; configured: boolean }>> {
  const parsed = z.object({ enabled: z.boolean(), profileId: z.string().uuid().optional() }).safeParse(input);
  if (!parsed.success) return invalid("Check the switch and try again.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_ai_dialer", { p_enabled: parsed.data.enabled, p_profile_id: parsed.data.profileId ?? null });
  if (error) return fromDbError(error);
  const cfg = voiceConfig();
  if (parsed.data.enabled && cfg) {
    after(async () => {
      try {
        await runDispatch(createAdminClient(), cfg);
      } catch (e) {
        console.error("AI dispatch after switching on failed", e);
      }
    });
  }
  refresh();
  return ok({ enabled: parsed.data.enabled, configured: Boolean(cfg) });
}

/** Stop AI calls for one lead, or allow them again. Anyone who can open the lead may. */
export async function setLeadAiCalls(input: { leadId: string; paused: boolean }): Promise<ActionResult<{ paused: boolean }>> {
  const parsed = z.object({ leadId: z.string().uuid(), paused: z.boolean() }).safeParse(input);
  if (!parsed.success) return invalid("Check the lead and try again.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("set_lead_ai_calls", { p_lead_id: parsed.data.leadId, p_paused: parsed.data.paused });
  if (error) return fromDbError(error);
  refresh();
  return ok({ paused: parsed.data.paused });
}

const settingsSchema = z.object({
  ai_calling_enabled: z.boolean(),
  ai_max_parallel_total: z.coerce.number().int().min(1, "Allow at least 1 call at once.").max(50, "At most 50 calls at once."),
  ai_max_parallel_per_person: z.coerce.number().int().min(1, "Allow at least 1 call per person.").max(20, "At most 20 calls per person."),
  ai_max_attempts: z.coerce.number().int().min(1, "Try at least once.").max(5, "At most 5 tries."),
  ai_retry_gap_minutes: z.coerce.number().int().min(10, "Wait at least 10 minutes between tries.").max(1440, "Wait at most 1,440 minutes (a day)."),
});

/** Admin: the master switch and the caps. */
export async function updateAiCalling(input: z.input<typeof settingsSchema>): Promise<ActionResult<null>> {
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return invalid(parsed.error.issues[0]?.message ?? "Check the AI calling settings.");
  const supabase = await createClient();
  const { error } = await supabase.rpc("update_ai_calling", { p_patch: parsed.data });
  if (error) return fromDbError(error);
  refresh();
  return ok(null);
}
