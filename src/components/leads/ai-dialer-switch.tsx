"use client";

import { Bot } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { setAiDialer } from "@/actions/ai-calling";
import { cn } from "@/lib/utils";
import { useRunAction } from "./use-run-action";

/** BDE 1: your own AI calling switch, in the Leads header (the same switch as the Home card). */
export function AiDialerSwitch({ enabled }: { enabled: boolean }) {
  const run = useRunAction();
  const [on, setOn] = useState(enabled);
  const [saving, setSaving] = useState(false);

  async function toggle() {
    const next = !on;
    setSaving(true);
    const result = await run(() => setAiDialer({ enabled: next }));
    setSaving(false);
    if (!result.ok) return;
    setOn(next);
    if (next && !result.data.configured) toast.warning("Switched on, but the voice server isn't connected yet. Ask an admin to finish the setup.");
    else toast.success(next ? "AI calling on: it starts with your newest leads" : "AI calling off. Calls already running will finish.");
  }

  return (
    <div className="flex h-10 items-center gap-2.5 rounded-xl border border-line px-3">
      <Bot className="size-4 text-fg-muted" />
      <span className="text-sm font-medium">
        AI calling <span className={cn("font-normal", on ? "text-success" : "text-fg-muted")}>{on ? "On" : "Off"}</span>
      </span>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label="AI calling for my leads"
        disabled={saving}
        onClick={() => void toggle()}
        className={cn(
          "relative inline-flex h-6 w-10 shrink-0 items-center rounded-full border border-line transition-colors disabled:opacity-50",
          on ? "bg-fg" : "bg-hover",
        )}
      >
        <span
          aria-hidden
          className={cn(
            "inline-block size-4 rounded-full bg-surface shadow transition-transform motion-reduce:transition-none",
            on ? "translate-x-5" : "translate-x-1",
          )}
        />
      </button>
    </div>
  );
}
