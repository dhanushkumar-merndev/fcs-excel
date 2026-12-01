"use client";

import { Archive } from "lucide-react";
import { useState } from "react";
import { archiveLeads } from "@/actions/leads";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm";
import { Input } from "@/components/ui/field";
import { useRunAction } from "./use-run-action";

/** Admin: archive one or more leads after a confirmation, with an optional reason. */
export function ArchiveLeadsButton({
  leadIds,
  label = "Archive",
  size = "sm",
  variant = "secondary",
  onArchived,
}: {
  leadIds: string[];
  label?: string;
  size?: "sm" | "md";
  variant?: "secondary" | "ghost";
  onArchived?: () => void;
}) {
  const run = useRunAction();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const many = leadIds.length > 1;

  async function confirm() {
    setSaving(true);
    const result = await run(() => archiveLeads({ leadIds, reason: reason.trim() || null }), {
      success: many ? `Archived ${leadIds.length} leads` : "Lead archived",
    });
    setSaving(false);
    if (!result.ok) return;
    setOpen(false);
    setReason("");
    onArchived?.();
  }

  return (
    <>
      <Button size={size} variant={variant} onClick={() => setOpen(true)} disabled={!leadIds.length}>
        <Archive /> {label}
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={many ? `Archive ${leadIds.length} leads?` : "Archive this lead?"}
        description="Archived leads disappear for everyone: lists, search, follow-ups, reminders, AI calling, reports and the leaderboard. Nothing is deleted. You can restore them from Leads › Archived."
        confirmLabel="Archive"
        loading={saving}
        onConfirm={() => void confirm()}
      >
        <label className="flex flex-col gap-1.5 text-sm">
          <span className="font-medium">Reason (optional)</span>
          <Input value={reason} maxLength={300} placeholder="e.g. Test lead, duplicate, spam" onChange={(e) => setReason(e.target.value)} />
        </label>
      </ConfirmDialog>
    </>
  );
}
