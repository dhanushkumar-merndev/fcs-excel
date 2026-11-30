"use client";

import { Bot } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { setAiDialer } from "@/actions/ai-calling";
import { useRunAction } from "@/components/leads/use-run-action";
import { Badge } from "@/components/ui/badge";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { timeAgo } from "@/lib/domain/format";
import type { AiDesk } from "@/lib/leads/queries";
import { getBrowserClient } from "@/lib/supabase/browser";
import { cn } from "@/lib/utils";
import { aiOutcomeLabel, aiOutcomeTone, formatDuration, type AiTone } from "@/lib/voice/map";

const TONE_TINT: Record<AiTone, "green" | "amber" | "red" | "blue"> = { good: "green", warn: "amber", bad: "red", neutral: "blue" };

/** BDE 1: switch the AI caller on for your own new leads, and see what it's doing. */
export function AiCallingCard({ desk, userId }: { desk: AiDesk; userId: string }) {
  const run = useRunAction();
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const pending = useRef<number | null>(null);

  // Live: any change to this person's AI calls refreshes the card (and the queue below it).
  useEffect(() => {
    const supabase = getBrowserClient();
    const refreshSoon = () => {
      if (pending.current) window.clearTimeout(pending.current);
      pending.current = window.setTimeout(() => router.refresh(), 1200);
    };
    const channel = supabase
      .channel(`ai_calls:${userId}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "ai_calls", filter: `owner_id=eq.${userId}` }, refreshSoon)
      .subscribe();
    return () => {
      if (pending.current) window.clearTimeout(pending.current);
      void supabase.removeChannel(channel);
    };
  }, [router, userId]);

  async function toggle() {
    setSaving(true);
    const next = !desk.enabled;
    const result = await run(() => setAiDialer({ enabled: next }));
    setSaving(false);
    if (!result.ok) return;
    if (next && !result.data.configured) toast.warning("Switched on, but the voice server isn't connected yet. Ask an admin to finish the setup.");
    else toast.success(next ? "AI calling on: it starts with your newest leads" : "AI calling off. Calls already running will finish.");
  }

  return (
    <Card className="mb-4">
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <Bot className="size-4 text-fg-muted" /> AI calling
            {desk.enabled ? (
              <Badge tint="green" dot>
                On
              </Badge>
            ) : (
              <Badge>Off</Badge>
            )}
          </span>
        }
        description={
          desk.enabled
            ? `Calling your new leads, up to ${desk.perPerson} at a time. You'll get a notification when it reaches someone; read the call, then push the lead.`
            : "The AI agent calls your new leads one by one, records the call, and writes the summary and transcript on the lead."
        }
        action={
          <button
            type="button"
            role="switch"
            aria-checked={desk.enabled}
            aria-label="AI calling"
            disabled={saving || (!desk.available && !desk.enabled)}
            onClick={() => void toggle()}
            className={cn(
              "relative inline-flex h-7 w-12 items-center rounded-full border border-line transition-colors disabled:opacity-50",
              desk.enabled ? "bg-fg" : "bg-hover",
            )}
          >
            <span
              aria-hidden
              className={cn(
                "inline-block size-5 rounded-full bg-surface shadow transition-transform motion-reduce:transition-none",
                desk.enabled ? "translate-x-6" : "translate-x-1",
              )}
            />
          </button>
        }
      />
      <CardBody className="flex flex-col gap-4">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="On a call now" value={desk.live} />
          <Stat label="Waiting" value={desk.waiting} />
          <Stat label="Called today" value={desk.today.calls} />
          <Stat label="Reached today" value={desk.today.reached} hint={desk.today.noAnswer ? `${desk.today.noAnswer} no answer` : undefined} />
        </dl>
        {desk.recent.length ? (
          <ul className="flex flex-col divide-y divide-line rounded-xl border border-line">
            {desk.recent.map((c) => (
              <li key={c.id}>
                <Link href={`/leads/${c.lead_id}`} className="flex items-start gap-3 px-3 py-2.5 hover:bg-hover">
                  <div className="min-w-0 flex-1">
                    <p className="flex flex-wrap items-center gap-x-2 text-sm font-medium">
                      {c.lead?.customer_name ?? "Lead"}
                      <span className="tabular text-xs font-normal text-fg-subtle">L-{c.lead?.lead_number}</span>
                    </p>
                    {c.summary ? <p className="mt-0.5 line-clamp-2 text-[13px] text-fg-muted">{c.summary}</p> : null}
                  </div>
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <Badge tint={TONE_TINT[aiOutcomeTone(c)]}>{aiOutcomeLabel(c)}</Badge>
                    <span className="text-xs text-fg-subtle">
                      {[formatDuration(c.duration_seconds), timeAgo(c.created_at)].filter(Boolean).join(" · ")}
                    </span>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        ) : desk.enabled ? (
          <p className="text-sm text-fg-muted">{desk.waiting ? "The first calls start within a minute." : "No new leads to call right now. New ones are called as they arrive."}</p>
        ) : null}
        {!desk.available ? <p className="text-[13px] text-fg-muted">An admin has switched AI calling off for everyone.</p> : null}
      </CardBody>
    </Card>
  );
}

function Stat({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="rounded-xl border border-line bg-subtle px-3 py-2">
      <dt className="text-xs text-fg-subtle">{label}</dt>
      <dd className="tabular mt-0.5 text-lg font-semibold">{value.toLocaleString("en-IN")}</dd>
      {hint ? <dd className="text-xs text-fg-subtle">{hint}</dd> : null}
    </div>
  );
}
