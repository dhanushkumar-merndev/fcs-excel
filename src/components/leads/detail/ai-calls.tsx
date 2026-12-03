"use client";

import { Bot, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader } from "@/components/ui/card";
import { formatDateTime, timeAgo } from "@/lib/domain/format";
import type { AiCallRow } from "@/lib/domain/types";
import { cn } from "@/lib/utils";
import { aiOutcomeLabel, aiOutcomeTone, formatDuration, languageLabel, suggestedDetails, type AiLead, type AiTone, type Suggestion } from "@/lib/voice/map";

const TONE_TINT: Record<AiTone, "green" | "amber" | "red" | "blue"> = { good: "green", warn: "amber", bad: "red", neutral: "blue" };

/** Every AI call on this lead: outcome, summary, recording and transcript, plus what it heard. */
export function AiCalls({
  calls,
  lead,
  onApply,
  canRetry = true,
}: {
  calls: AiCallRow[];
  lead: Partial<AiLead>;
  onApply: (suggestions: Suggestion[]) => void;
  /** The AI may still call this lead (BDE 1, New or Contact Attempted, not stopped or archived). */
  canRetry?: boolean;
}) {
  const latestWithAnswers = calls.find((c) => c.result_at && Object.keys(c.answers ?? {}).length);
  const suggestions = latestWithAnswers ? suggestedDetails(latestWithAnswers.answers, lead) : [];

  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <Bot className="size-4 text-fg-muted" /> AI calls
          </span>
        }
        description="Placed by the AI agent for the lead's owner. They don't count as your calls on the leaderboard."
      />
      <CardBody className="flex flex-col gap-4">
        {suggestions.length ? (
          <div className="rounded-xl border border-line bg-subtle p-3">
            <div className="flex items-start justify-between gap-3">
              <p className="flex items-center gap-1.5 text-sm font-medium">
                <Sparkles className="size-4 text-fg-muted" /> The AI heard
              </p>
              <Button size="sm" variant="secondary" onClick={() => onApply(suggestions)}>
                Review &amp; apply
              </Button>
            </div>
            <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
              {suggestions.map((s) => (
                <div key={s.field} className="min-w-0">
                  <dt className="text-xs text-fg-subtle">{s.label}</dt>
                  <dd className="text-sm break-words">{s.display}</dd>
                </div>
              ))}
            </dl>
          </div>
        ) : null}

        <ol className="flex flex-col gap-3">
          {calls.map((c, i) => (
            <li key={c.id} className="rounded-xl border border-line p-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tint={TONE_TINT[aiOutcomeTone(c)]} dot={c.status === "dialing" || c.status === "in_call"}>
                  {aiOutcomeLabel(c)}
                </Badge>
                <span className="text-xs text-fg-subtle">
                  {[
                    `Attempt ${c.attempt}`,
                    formatDuration(c.duration_seconds),
                    languageLabel(c.language),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <time className="ml-auto text-xs text-fg-subtle" dateTime={c.created_at} title={formatDateTime(c.created_at)}>
                  {timeAgo(c.created_at)}
                </time>
              </div>
              {c.summary ? <p className="mt-2 text-sm whitespace-pre-line">{c.summary}</p> : null}
              {c.status === "failed" && c.error ? <p className="mt-2 text-[13px] text-fg-muted">{c.error}</p> : null}
              {/* Only the latest attempt retries, and the dialer re-checks the lead first (a Lost lead is skipped). */}
              {i === 0 && canRetry && c.status === "no_answer" && !c.final && c.retry_at ? (
                <p className="mt-2 text-[13px] text-fg-muted">The AI tries again after {formatDateTime(c.retry_at)}.</p>
              ) : null}
              {c.has_recording ? (
                // Asks the server for a fresh link each time; recordings stay on the voice server.
                <audio className="mt-3 w-full" controls preload="none" src={`/api/voice/recordings/${c.id}`}>
                  <track kind="captions" />
                </audio>
              ) : null}
              {c.turns?.length ? (
                <details className="mt-2 group">
                  <summary className="cursor-pointer text-[13px] font-medium text-fg-muted hover:text-fg">Transcript ({c.turns.length} lines)</summary>
                  <ol className="mt-2 flex flex-col gap-1.5">
                    {c.turns.map((t, i) => (
                      <li key={i} className={cn("rounded-lg px-3 py-1.5 text-sm", t.speaker === "CUSTOMER" ? "bg-tint-blue/50" : "bg-subtle")}>
                        <span className="mr-1.5 text-xs font-medium text-fg-subtle">{t.speaker === "CUSTOMER" ? "Customer" : "AI"}</span>
                        {t.text}
                      </li>
                    ))}
                  </ol>
                </details>
              ) : null}
            </li>
          ))}
        </ol>
      </CardBody>
    </Card>
  );
}
