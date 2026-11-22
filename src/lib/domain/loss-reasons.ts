import type { Phase } from "./stages";

/** Reasons shown per desk at first, and how many each "Show more" adds. */
export const LOSS_PAGE = 10;

export type LossReasonDesk = {
  desk: Phase;
  /** Leads lost at this desk in the range. */
  lost: number;
  /** Distinct reasons at this desk (after merging spellings). */
  reasons: number;
  /** Reasons matching the search (= reasons when not searching). */
  matches: number;
  /** One page of matching reasons, most common first. */
  rows: { reason: string; leads: number }[];
};

export type LossReasonsQuery = { desk?: Phase | null; query?: string | null; limit?: number; offset?: number };

/**
 * "NOT ANSWERING", "Not answering." and " not  answering" are one reason.
 * Mirrors loss_reasons_page() in supabase/migrations/20261122100000_loss_reasons_page.sql.
 */
export function normalizeReason(reason: string) {
  return reason
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[ .,;:!-]+|[ .,;:!-]+$/g, "");
}

/**
 * The same paging as loss_reasons_page(), done over pipeline_kpis' raw loss_reasons. Used only
 * until that migration is applied. Lead counts per merged reason are summed, so a lead whose
 * reason was typed two ways counts twice here (the SQL counts distinct leads).
 */
export function pageLossReasons(raw: { desk: Phase; reason: string; leads: number }[], opts: LossReasonsQuery = {}): LossReasonDesk[] {
  const limit = Math.min(Math.max(opts.limit ?? LOSS_PAGE, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  const q = normalizeReason((opts.query ?? "").slice(0, 100));

  const byDesk = new Map<Phase, Map<string, { leads: number; spellings: Map<string, number> }>>();
  for (const r of raw) {
    if (opts.desk && r.desk !== opts.desk) continue;
    const text = r.reason?.trim() || "No reason";
    const key = normalizeReason(text) || "no reason";
    let desk = byDesk.get(r.desk);
    if (!desk) byDesk.set(r.desk, (desk = new Map()));
    let entry = desk.get(key);
    if (!entry) desk.set(key, (entry = { leads: 0, spellings: new Map() }));
    entry.leads += r.leads;
    entry.spellings.set(text, (entry.spellings.get(text) ?? 0) + r.leads);
  }

  return [...byDesk].map(([desk, entries]) => {
    const all = [...entries].map(([key, e]) => ({
      key,
      leads: e.leads,
      reason: [...e.spellings].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
    }));
    const matching = (q ? all.filter((r) => r.key.includes(q)) : all).sort((a, b) => b.leads - a.leads || a.reason.localeCompare(b.reason));
    return {
      desk,
      lost: all.reduce((n, r) => n + r.leads, 0),
      reasons: all.length,
      matches: matching.length,
      rows: matching.slice(offset, offset + limit).map(({ reason, leads }) => ({ reason, leads })),
    };
  });
}
