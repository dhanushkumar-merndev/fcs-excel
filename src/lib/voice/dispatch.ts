import "server-only";
import type { SupabaseClient } from "@supabase/supabase-js";
import { EXTRACT_FIELDS, callFacts, type AiLead } from "./map";
import { VoiceError, placeCall, type VoiceConfig } from "./client";

type Claimed = { id: string; context_token: string; attempt: number; owner_name: string; lead: AiLead };

export type DispatchResult = {
  enabled: boolean;
  placed: number;
  released: number;
  failed: number;
  /** Why placing stopped early (outside call hours, the org's calls-at-once cap, low balance…). */
  stopped: string | null;
};

/** Refusals that say "not now" (or "not until someone fixes the setup"): the attempt is forgotten. */
const NOT_NOW = new Set([
  "rate_limited",
  "outside_call_hours",
  "unavailable",
  "insufficient_balance",
  "provider_not_configured",
  "forbidden",
  "unauthorized",
]);

/** Calls placed at once; each one synthesizes a greeting before dialling. */
const PARALLEL = 3;

/**
 * One dispatcher pass: claims the leads to call now (ai_dispatch_claim, which enforces the switches
 * and the caps) and places each call. Run by the minute cron, after a call ends, and when someone
 * switches AI calling on.
 */
export async function runDispatch(admin: SupabaseClient, cfg: VoiceConfig): Promise<DispatchResult> {
  const { data, error } = await admin.rpc("ai_dispatch_claim");
  if (error) throw error;
  const claim = data as { enabled: boolean; calls: Claimed[] };
  const result: DispatchResult = { enabled: claim.enabled, placed: 0, released: 0, failed: 0, stopped: null };

  const queue = [...claim.calls];
  const worker = async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      if (result.stopped) {
        await release(admin, c.id);
        result.released++;
        continue;
      }
      const outcome = await place(admin, cfg, c);
      if (outcome === "placed") result.placed++;
      else if (outcome === "failed") result.failed++;
      else {
        result.released++;
        result.stopped ??= outcome.stopped;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, queue.length) }, worker));
  return result;
}

async function place(admin: SupabaseClient, cfg: VoiceConfig, c: Claimed): Promise<"placed" | "failed" | { stopped: string }> {
  const body = {
    to: c.lead.phone_e164,
    lead_name: c.lead.customer_name.trim() || "there",
    ...(cfg.agentId ? { agent_id: cfg.agentId } : {}),
    system_prompt: callFacts(c.lead),
    // English to start: auto-detection switched calls to Tamil on background chatter and then
    // locked speech recognition to it. The agent still switches when the customer asks.
    language: "en-IN",
    crm: { call_id: c.id, context_token: c.context_token },
    extract_fields: EXTRACT_FIELDS,
  };

  for (let attempt = 1; ; attempt++) {
    try {
      const placed = await placeCall(cfg, body, c.id);
      await check(admin.rpc("ai_call_placed", { p_id: c.id, p_voice_call_id: placed.call_id }));
      return "placed";
    } catch (error) {
      if (!(error instanceof VoiceError)) throw error;
      // The agent on the voice dashboard already collects one of these keys: let it.
      if (error.code === "bad_request" && /extract_fields/.test(error.message) && "extract_fields" in body) {
        delete (body as Partial<typeof body>).extract_fields;
        continue;
      }
      if (NOT_NOW.has(error.code)) {
        await release(admin, c.id);
        return { stopped: error.code };
      }
      // No answer from the server: the call may have gone out. The same key returns it if it did.
      if (error.code === "network" && attempt === 1) continue;
      await check(
        admin.rpc("ai_call_failed", {
          p_id: c.id,
          p_error: error.message.slice(0, 500),
          // A number the platform refuses won't work next time either.
          p_final: error.code === "bad_request",
        }),
      );
      console.error("AI call not placed", { aiCall: c.id, code: error.code, message: error.message });
      return "failed";
    }
  }
}

async function release(admin: SupabaseClient, id: string) {
  await check(admin.rpc("ai_call_release", { p_id: id }));
}

async function check(query: PromiseLike<{ error: unknown }>) {
  const { error } = await query;
  if (error) throw error;
}
