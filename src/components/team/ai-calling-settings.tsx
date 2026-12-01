"use client";

import { Bot } from "lucide-react";
import { useState } from "react";
import { setAiDialer, updateAiCalling } from "@/actions/ai-calling";
import { useRunAction } from "@/components/leads/use-run-action";
import { Avatar } from "@/components/shell/user-menu";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { Checkbox, Field, Input } from "@/components/ui/field";
import { InlineAlert } from "@/components/ui/states";
import type { BusinessSettings } from "@/lib/domain/types";
import type { AiDialerRow } from "@/lib/leads/queries";
import { cn } from "@/lib/utils";

/** Admin: AI calling for BDE 1 — the master switch, how many calls at once, and who has it on. */
export function AiCallingSettings({ settings, dialers, configured }: { settings: BusinessSettings; dialers: AiDialerRow[]; configured: boolean }) {
  const run = useRunAction();
  const [form, setForm] = useState({
    ai_calling_enabled: settings.ai_calling_enabled,
    ai_max_parallel_total: String(settings.ai_max_parallel_total),
    ai_max_parallel_per_person: String(settings.ai_max_parallel_per_person),
    ai_max_attempts: String(settings.ai_max_attempts),
    ai_retry_gap_minutes: String(settings.ai_retry_gap_minutes),
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const live = dialers.reduce((n, d) => n + d.live, 0);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    const result = await run(
      () =>
        updateAiCalling({
          ai_calling_enabled: form.ai_calling_enabled,
          ai_max_parallel_total: Number(form.ai_max_parallel_total),
          ai_max_parallel_per_person: Number(form.ai_max_parallel_per_person),
          ai_max_attempts: Number(form.ai_max_attempts),
          ai_retry_gap_minutes: Number(form.ai_retry_gap_minutes),
        }),
      { success: "AI calling saved", quietValidation: true },
    );
    setSaving(false);
    if (!result.ok && result.code === "validation") setError(result.message);
  }

  async function toggle(d: AiDialerRow) {
    setBusy(d.id);
    await run(() => setAiDialer({ enabled: !d.enabled, profileId: d.id }), { success: `AI calling ${d.enabled ? "off" : "on"} for ${d.full_name}` });
    setBusy(null);
  }

  return (
    <form onSubmit={save} className="mt-4">
      <Card>
        <CardHeader
          title={
            <span className="flex items-center gap-2">
              <Bot className="size-4 text-fg-muted" /> AI calling
              <Badge tint={settings.ai_calling_enabled ? "green" : "gray"}>{settings.ai_calling_enabled ? "On" : "Off"}</Badge>
              {live ? <Badge tint="blue" dot>{live} on a call</Badge> : null}
            </span>
          }
          description="BDE 1 people switch it on from their home page. The AI agent then calls their own new leads, newest first, and writes the summary, transcript and recording on each lead. People push leads to BDE 2 themselves."
        />
        <CardBody className="flex flex-col gap-4">
          {!configured ? (
            <InlineAlert tone="warning" title="Voice server not connected">
              Set VOICE_API_URL, VOICE_API_KEY, AI_AGENT_SERVICE_SECRET and VOICE_AGENT_ID on Vercel, then run <code>pnpm voice:setup --target live</code>. Until then no calls go out.
            </InlineAlert>
          ) : null}
          {error ? <InlineAlert tone="danger">{error}</InlineAlert> : null}
          <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-subtle px-4 py-3">
            <Checkbox className="mt-0.5" checked={form.ai_calling_enabled} onChange={(e) => setForm({ ...form, ai_calling_enabled: e.target.checked })} />
            <span>
              <span className="font-medium">Allow AI calling</span>
              <span className="block text-[13px] text-fg-muted">Off: no new AI calls for anyone. Calls already running finish.</span>
            </span>
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Calls at once, in total" htmlFor="ai-total" hint="Keep at or below your Plivo and Sarvam plan limits (1–50).">
              <Input id="ai-total" inputMode="numeric" value={form.ai_max_parallel_total} onChange={(e) => setForm({ ...form, ai_max_parallel_total: e.target.value.replace(/\D/g, "") })} />
            </Field>
            <Field label="Calls at once, per person" htmlFor="ai-person" hint="Each BDE 1 person's leads (1–20).">
              <Input id="ai-person" inputMode="numeric" value={form.ai_max_parallel_per_person} onChange={(e) => setForm({ ...form, ai_max_parallel_per_person: e.target.value.replace(/\D/g, "") })} />
            </Field>
            <Field label="Tries per lead" htmlFor="ai-tries" hint="When nobody picks up (1–5). Someone who talked is never called again by the AI.">
              <Input id="ai-tries" inputMode="numeric" value={form.ai_max_attempts} onChange={(e) => setForm({ ...form, ai_max_attempts: e.target.value.replace(/\D/g, "") })} />
            </Field>
            <Field label="Minutes between tries" htmlFor="ai-gap" hint="10–1,440. Calls only go out within the voice server's call hours.">
              <Input id="ai-gap" inputMode="numeric" value={form.ai_retry_gap_minutes} onChange={(e) => setForm({ ...form, ai_retry_gap_minutes: e.target.value.replace(/\D/g, "") })} />
            </Field>
          </div>
          <div className="flex justify-end">
            <Button type="submit" loading={saving}>
              Save AI calling
            </Button>
          </div>

          <div className="border-t border-line pt-4">
            <p className="mb-2 text-sm font-medium">BDE 1 people</p>
            {settings.ai_dialer_allowlist ? (
              <p className="mb-2 text-[13px] text-fg-muted">Testing: AI calling is open only to the people who can switch it on below. Ask your developer to open it to everyone.</p>
            ) : null}
            {dialers.length ? (
              <ul className="flex flex-col gap-1.5">
                {dialers.map((d) => {
                  const allowed = !settings.ai_dialer_allowlist || settings.ai_dialer_allowlist.includes(d.id);
                  return (
                  <li key={d.id} className={cn("flex min-h-11 items-center gap-3 rounded-xl border border-line px-3 py-2", !d.enabled && "opacity-80")}>
                    <Avatar name={d.full_name} />
                    <span className="min-w-0 flex-1 truncate text-sm font-medium">{d.full_name}</span>
                    {d.live ? <span className="text-xs text-fg-subtle">{d.live} on a call</span> : null}
                    <Button
                      type="button"
                      size="sm"
                      variant={d.enabled ? "secondary" : "ghost"}
                      loading={busy === d.id}
                      disabled={(!settings.ai_calling_enabled || !allowed) && !d.enabled}
                      onClick={() => void toggle(d)}
                    >
                      {d.enabled ? "On · switch off" : allowed ? "Off · switch on" : "Testing · not open"}
                    </Button>
                  </li>
                  );
                })}
              </ul>
            ) : (
              <p className="text-sm text-fg-muted">Nobody is on BDE 1 yet. Put people on desks on the Team page.</p>
            )}
          </div>
        </CardBody>
      </Card>
    </form>
  );
}
