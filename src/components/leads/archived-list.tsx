"use client";

import { Archive, ArchiveRestore } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { restoreLead } from "@/actions/leads";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/states";
import { formatDateTime, formatPhone } from "@/lib/domain/format";
import type { ArchivedLead } from "@/lib/leads/queries";
import { formatCount } from "@/lib/utils";
import { StageBadge } from "./badges";
import { useRunAction } from "./use-run-action";

/** Admin: archived leads with Restore. Restored leads reappear for everyone exactly as they were. */
export function ArchivedList({ rows, total, query, page, perPage }: { rows: ArchivedLead[]; total: number; query: string; page: number; perPage: number }) {
  const run = useRunAction();
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);
  const [q, setQ] = useState(query);
  const pages = Math.max(1, Math.ceil(total / perPage));

  function go(next: { q?: string; page?: number }) {
    const p = new URLSearchParams();
    const nq = next.q ?? query;
    if (nq) p.set("q", nq);
    if ((next.page ?? 1) > 1) p.set("page", String(next.page));
    router.push(`/leads/archived${p.size ? `?${p}` : ""}`);
  }

  async function restore(lead: ArchivedLead) {
    setBusy(lead.id);
    await run(() => restoreLead(lead.id), { success: `Restored L-${lead.lead_number} ${lead.customer_name}` });
    setBusy(null);
  }

  return (
    <div className="flex flex-col gap-4">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          go({ q: q.trim(), page: 1 });
        }}
      >
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search archived leads by name, phone or lead number"
          className="h-10 w-full rounded-xl border border-line bg-surface px-3 text-sm outline-none focus-visible:border-fg-subtle"
        />
      </form>

      {rows.length ? (
        <Card className="divide-y divide-line overflow-hidden">
          {rows.map((lead) => (
            <div key={lead.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:gap-4">
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2">
                  <span className="truncate font-medium">{lead.customer_name}</span>
                  <StageBadge stage={lead.stage} />
                </p>
                <p className="tabular mt-0.5 text-[13px] text-fg-muted">
                  {formatPhone(lead.phone_e164)} · L-{lead.lead_number} · Owner: {lead.owner_name ?? "Unassigned"}
                </p>
                <p className="mt-0.5 text-[13px] text-fg-muted">
                  Archived {formatDateTime(lead.archived_at)}
                  {lead.archived_by_name ? ` by ${lead.archived_by_name}` : ""}
                  {lead.reason ? ` · ${lead.reason}` : ""}
                </p>
              </div>
              <Button size="sm" variant="secondary" loading={busy === lead.id} onClick={() => void restore(lead)}>
                <ArchiveRestore /> Restore
              </Button>
            </div>
          ))}
        </Card>
      ) : (
        <EmptyState
          icon={<Archive />}
          title={query ? "No archived leads match" : "No archived leads"}
          description={query ? "Try another name, phone number or lead number." : "Leads you archive show up here, and you can restore them any time."}
        />
      )}

      {total > perPage ? (
        <div className="flex items-center justify-between text-sm text-fg-muted">
          <span className="tabular">
            {formatCount(total)} archived · page {page} of {pages}
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => go({ page: page - 1 })}>
              Previous
            </Button>
            <Button size="sm" variant="secondary" disabled={page >= pages} onClick={() => go({ page: page + 1 })}>
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
