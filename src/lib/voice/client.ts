import "server-only";

/**
 * The voice backend on the VPS (agents-code/voice-backend). Server-side only: the API key never
 * reaches the browser. Set VOICE_API_URL, VOICE_API_KEY, AI_AGENT_SERVICE_SECRET and optionally
 * VOICE_AGENT_ID; without the first three, AI calling stays unavailable.
 */
export type VoiceConfig = {
  url: string;
  apiKey: string;
  /** The agent (persona, voice, knowledge base) set up on the voice dashboard. */
  agentId: string | null;
  /** Signs the backend's reports (CRM_SERVICE_SECRET on the VPS). */
  secret: string;
};

export function voiceConfig(): VoiceConfig | null {
  const url = process.env.VOICE_API_URL?.trim().replace(/\/+$/, "");
  const apiKey = process.env.VOICE_API_KEY?.trim();
  const secret = process.env.AI_AGENT_SERVICE_SECRET?.trim();
  if (!url || !apiKey || !secret) return null;
  return { url, apiKey, agentId: process.env.VOICE_AGENT_ID?.trim() || null, secret };
}

/** A refusal from the backend (`{"error": {"code", "message"}}`), or `network` when it couldn't be reached. */
export class VoiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "VoiceError";
  }
}

async function request<T>(cfg: VoiceConfig, path: string, init: { method: string; body?: unknown; idempotencyKey?: string; timeoutMs?: number }): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`${cfg.url}${path}`, {
      method: init.method,
      headers: {
        "x-api-key": cfg.apiKey,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.idempotencyKey ? { "idempotency-key": init.idempotencyKey } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
      cache: "no-store",
    });
  } catch (error) {
    throw new VoiceError("network", `The voice server could not be reached: ${(error as Error).message}`, 0);
  }
  const text = await response.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // A proxy error page, not the backend.
  }
  if (!response.ok) {
    const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
    throw new VoiceError(err?.code ?? (response.status >= 500 ? "unavailable" : "bad_request"), err?.message ?? `Voice server answered ${response.status}.`, response.status);
  }
  return json as T;
}

export type PlaceCallBody = {
  to: string;
  lead_name: string;
  agent_id?: string;
  system_prompt: string;
  language?: string;
  crm: { call_id: string; context_token: string };
  extract_fields?: readonly unknown[];
};

/** POST /v1/calls. The key makes a retried request return the same call instead of dialling twice. */
export function placeCall(cfg: VoiceConfig, body: PlaceCallBody, idempotencyKey: string) {
  return request<{ call_id: string; status: string }>(cfg, "/v1/calls", { method: "POST", body, idempotencyKey, timeoutMs: 25_000 });
}

/** A link to the call's recording, served by the voice backend (it expires after the org's set hours). */
export function recordingLink(cfg: VoiceConfig, voiceCallId: string) {
  return request<{ url: string; expires_at: string | null }>(cfg, `/v1/calls/${encodeURIComponent(voiceCallId)}/recording-link`, { method: "POST" });
}
