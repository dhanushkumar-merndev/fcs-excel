import "server-only";
import { createClient } from "@/lib/supabase/server";
import type {
  AiCallRow,
  BusinessSettings,
  FollowUpRow,
  LeadEventRow,
  LeadHandoffRow,
  LeadPaymentRow,
  LeadWithOwner,
  NoteRow,
  ProfileRow,
  SalesTargetRow,
  WorkloadRow,
} from "@/lib/domain/types";
import type { Board, BoardQuery } from "@/lib/domain/leaderboard";
import { pageLossReasons, type LossReasonDesk, type LossReasonsQuery } from "@/lib/domain/loss-reasons";
import type { Phase } from "@/lib/domain/stages";
import type { DeskMetricRow, PersonMetricRow } from "@/lib/domain/targets";
import type { QuotationLead } from "@/lib/quotation/build";
import { SORTS, toRpcFilters, type LeadFilters, type ListState } from "./filters";

export const LEAD_LIST_COLUMNS =
  "id, lead_number, customer_name, phone_e164, occasion_code, menu_code, guest_range, event_date, event_date_raw, event_date_status, event_address, stage, stage_rank, priority, owner_id, assigned_at, platform, campaign_name, ad_name, source_system, acquired_at, created_at, next_follow_up_at, last_activity_at, first_call_logged_at, review_flags, version, phase, service_type, owner:profiles!leads_owner_id_fkey(id, full_name)";

export async function listLeads(state: ListState) {
  const supabase = await createClient();
  const sort = SORTS[state.sort];
  const from = (state.page - 1) * state.size;
  let query = supabase
    .rpc("search_leads", { p_filters: toRpcFilters(state.filters) }, { count: "exact" })
    .select(LEAD_LIST_COLUMNS)
    .order(sort.column, { ascending: state.dir === "asc", nullsFirst: false });
  if (sort.column !== "lead_number") query = query.order("lead_number", { ascending: false });
  const { data, count, error } = await query.range(from, from + state.size - 1);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as unknown as LeadWithOwner[];
  // Tag leads the AI agent is calling right now (row security limits it to leads this person sees).
  if (rows.length) {
    const { data: live } = await supabase
      .from("ai_calls")
      .select("lead_id, status")
      .in("lead_id", rows.map((r) => r.id))
      .in("status", ["dialing", "in_call"]);
    const byLead = new Map((live ?? []).map((c) => [c.lead_id as string, c.status as "dialing" | "in_call"]));
    for (const r of rows) r.ai_live = byLead.get(r.id) ?? null;
  }
  return { rows, total: count ?? 0 };
}

export async function countLeads(filters: LeadFilters) {
  const supabase = await createClient();
  const { count, error } = await supabase
    .rpc("search_leads", { p_filters: toRpcFilters(filters) }, { count: "exact", head: true })
    .select("id");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export type FilterOptions = { campaigns: string[]; ads: string[]; platforms: string[]; occasions: string[]; menus: string[] };

export async function getFilterOptions(): Promise<FilterOptions> {
  const supabase = await createClient();
  const { data } = await supabase.rpc("lead_filter_options");
  return (data as FilterOptions) ?? { campaigns: [], ads: [], platforms: [], occasions: [], menus: [] };
}

export async function getTeam(): Promise<ProfileRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("profiles")
    .select("id, full_name, username, phone, role, is_active, invited_at, deactivated_at, desk")
    .is("deleted_at", null)
    .order("full_name");
  return (data ?? []) as ProfileRow[];
}

export async function getWorkload(): Promise<WorkloadRow[]> {
  const supabase = await createClient();
  const { data } = await supabase.rpc("team_workload");
  return (data ?? []) as WorkloadRow[];
}

export async function getSettings(): Promise<BusinessSettings> {
  const supabase = await createClient();
  const { data } = await supabase.from("business_settings").select("*").eq("id", 1).maybeSingle();
  return data as BusinessSettings;
}

export type LeadDetail = {
  lead: LeadWithOwner & Record<string, unknown>;
  followUps: (FollowUpRow & { assignee: { full_name: string } | null; completer: { full_name: string } | null })[];
  notes: (NoteRow & { author: { full_name: string } | null; revisions: { count: number }[] })[];
  events: (LeadEventRow & { actor: { full_name: string } | null })[];
  related: Pick<LeadWithOwner, "id" | "lead_number" | "customer_name" | "event_date" | "stage" | "occasion_code" | "acquired_at" | "owner">[];
  importInfo: { id: string; file_name: string; sheet_name: string | null; created_at: string } | null;
  payments: (LeadPaymentRow & { recorder: { full_name: string } | null })[];
  handoffs: (LeadHandoffRow & { from_owner: { full_name: string } | null; to_owner: { full_name: string } | null })[];
  aiCalls: AiCallRow[];
};

/** Just the fields a quotation prints. RLS decides visibility, same as the lead page. */
export async function getLeadForQuotation(id: string): Promise<(QuotationLead & { id: string }) | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const supabase = await createClient();
  const { data } = await supabase
    .from("leads")
    .select("id, lead_number, customer_name, occasion_code, guest_range, event_date, event_date_raw, event_address, quoted_amount_inr")
    .eq("id", id)
    .maybeSingle();
  return (data as (QuotationLead & { id: string }) | null) ?? null;
}

export async function getLeadDetail(id: string): Promise<LeadDetail | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const supabase = await createClient();
  const { data: lead } = await supabase
    .from("leads")
    .select("*, owner:profiles!leads_owner_id_fkey(id, full_name)")
    .eq("id", id)
    .maybeSingle();
  if (!lead) return null;

  const [followUps, notes, events, related, batch, payments, handoffs, aiCalls] = await Promise.all([
    supabase
      .from("follow_ups")
      .select("*, assignee:profiles!follow_ups_assignee_id_fkey(full_name), completer:profiles!follow_ups_completed_by_fkey(full_name)")
      .eq("lead_id", id)
      .order("status", { ascending: false })
      .order("due_at", { ascending: true }),
    supabase
      .from("lead_notes")
      .select("*, author:profiles!lead_notes_author_id_fkey(full_name), revisions:lead_note_revisions(count)")
      .eq("lead_id", id)
      .order("created_at", { ascending: false }),
    supabase
      .from("lead_events")
      .select("*, actor:profiles!lead_events_actor_id_fkey(full_name)")
      .eq("lead_id", id)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(300),
    supabase
      .from("leads")
      .select("id, lead_number, customer_name, event_date, stage, occasion_code, acquired_at, owner:profiles!leads_owner_id_fkey(id, full_name)")
      .eq("phone_e164", lead.phone_e164)
      .neq("id", id)
      .order("acquired_at", { ascending: false })
      .limit(20),
    lead.import_batch_id
      ? supabase.from("import_batches").select("id, file_name, sheet_name, created_at").eq("id", lead.import_batch_id).maybeSingle()
      : Promise.resolve({ data: null }),
    supabase
      .from("lead_payments")
      .select("*, recorder:profiles!lead_payments_recorded_by_fkey(full_name)")
      .eq("lead_id", id)
      .order("paid_on", { ascending: true })
      .order("created_at", { ascending: true }),
    supabase
      .from("lead_handoffs")
      .select("*, from_owner:profiles!lead_handoffs_from_owner_id_fkey(full_name), to_owner:profiles!lead_handoffs_to_owner_id_fkey(full_name)")
      .eq("lead_id", id)
      .order("created_at", { ascending: true }),
    supabase.from("ai_calls").select(AI_CALL_COLUMNS).eq("lead_id", id).order("created_at", { ascending: false }).limit(20),
  ]);

  return {
    lead: lead as LeadDetail["lead"],
    followUps: (followUps.data ?? []) as LeadDetail["followUps"],
    notes: (notes.data ?? []) as LeadDetail["notes"],
    events: (events.data ?? []) as LeadDetail["events"],
    related: (related.data ?? []) as unknown as LeadDetail["related"],
    importInfo: (batch.data as LeadDetail["importInfo"]) ?? null,
    payments: (payments.data ?? []) as unknown as LeadDetail["payments"],
    handoffs: (handoffs.data ?? []) as unknown as LeadDetail["handoffs"],
    aiCalls: (aiCalls.data ?? []) as unknown as AiCallRow[],
  };
}

const AI_CALL_COLUMNS =
  "id, lead_id, owner_id, attempt, voice_call_id, status, outcome, call_outcome, language, duration_seconds, summary, answers, turns, has_recording, final, retry_at, error, created_at, answered_at, ended_at, result_at";

export type AiDesk = {
  /** The admin's master switch. */
  available: boolean;
  /** This person's own switch. */
  enabled: boolean;
  perPerson: number;
  live: number;
  today: { calls: number; reached: number; noAnswer: number };
  /** Own open BDE 1 leads the AI can still call (new or attempted, no final AI attempt). */
  waiting: number;
  recent: (Pick<AiCallRow, "id" | "lead_id" | "status" | "outcome" | "summary" | "duration_seconds" | "created_at" | "attempt"> & {
    lead: { customer_name: string; lead_number: number } | null;
  })[];
};

/** A BDE 1 person's own AI calling switch. */
export async function getOwnAiDialer(staffId: string): Promise<{ enabled: boolean }> {
  const supabase = await createClient();
  const { data } = await supabase.from("ai_dialers").select("enabled").eq("profile_id", staffId).maybeSingle();
  return { enabled: Boolean(data?.enabled) };
}

/** The AI calling card on a BDE 1 person's home page. */
export async function getAiDesk(staffId: string, dayStartIso: string): Promise<AiDesk> {
  const supabase = await createClient();
  const [settings, dialer, live, today, recent, open, finals] = await Promise.all([
    supabase.from("business_settings").select("ai_calling_enabled, ai_max_parallel_per_person").eq("id", 1).maybeSingle(),
    supabase.from("ai_dialers").select("enabled").eq("profile_id", staffId).maybeSingle(),
    supabase.from("ai_calls").select("id", { count: "exact", head: true }).eq("owner_id", staffId).in("status", ["dialing", "in_call"]),
    supabase.from("ai_calls").select("status, call_outcome").eq("owner_id", staffId).gte("created_at", dayStartIso).limit(2000),
    supabase
      .from("ai_calls")
      .select("id, lead_id, status, outcome, summary, duration_seconds, created_at, attempt, lead:leads(customer_name, lead_number)")
      .eq("owner_id", staffId)
      .order("created_at", { ascending: false })
      .limit(8),
    supabase
      .from("leads")
      .select("id", { count: "exact", head: true })
      .eq("owner_id", staffId)
      .eq("phase", "lead_desk")
      .eq("ai_calls_paused", false)
      .in("stage", ["new", "contact_attempted"]),
    supabase
      .from("ai_calls")
      .select("lead_id, lead:leads!inner(owner_id, phase, stage, ai_calls_paused)")
      .eq("final", true)
      .eq("lead.owner_id", staffId)
      .eq("lead.phase", "lead_desk")
      .eq("lead.ai_calls_paused", false)
      .in("lead.stage", ["new", "contact_attempted"])
      .limit(5000),
  ]);
  const rows = (today.data ?? []) as { status: string; call_outcome: string | null }[];
  const finished = new Set(((finals.data ?? []) as { lead_id: string }[]).map((r) => r.lead_id));
  return {
    available: Boolean(settings.data?.ai_calling_enabled),
    enabled: Boolean(dialer.data?.enabled),
    perPerson: settings.data?.ai_max_parallel_per_person ?? 3,
    live: live.count ?? 0,
    today: {
      calls: rows.length,
      reached: rows.filter((r) => r.call_outcome === "connected" || r.call_outcome === "callback_requested").length,
      noAnswer: rows.filter((r) => r.status === "no_answer").length,
    },
    waiting: Math.max((open.count ?? 0) - finished.size, 0),
    recent: (recent.data ?? []) as unknown as AiDesk["recent"],
  };
}

export type AiDialerRow = { id: string; full_name: string; enabled: boolean; live: number };

/** Settings: every BDE 1 person and their AI calling switch (admin). */
export async function getAiDialers(): Promise<AiDialerRow[]> {
  const supabase = await createClient();
  const [people, dialers, live] = await Promise.all([
    supabase.from("profiles").select("id, full_name").eq("role", "salesperson").eq("desk", "lead_desk").eq("is_active", true).is("deleted_at", null).order("full_name"),
    supabase.from("ai_dialers").select("profile_id, enabled"),
    supabase.from("ai_calls").select("owner_id").in("status", ["dialing", "in_call"]).limit(500),
  ]);
  const on = new Map(((dialers.data ?? []) as { profile_id: string; enabled: boolean }[]).map((d) => [d.profile_id, d.enabled]));
  const counts = new Map<string, number>();
  for (const r of (live.data ?? []) as { owner_id: string }[]) counts.set(r.owner_id, (counts.get(r.owner_id) ?? 0) + 1);
  return ((people.data ?? []) as { id: string; full_name: string }[]).map((p) => ({
    ...p,
    enabled: on.get(p.id) ?? false,
    live: counts.get(p.id) ?? 0,
  }));
}

export async function getNoteRevisions(noteId: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("lead_note_revisions")
    .select("id, revision, body, edited_at, editor:profiles!lead_note_revisions_edited_by_fkey(full_name)")
    .eq("note_id", noteId)
    .order("revision", { ascending: false });
  return data ?? [];
}

export type RoundRobinInfo = {
  enabled: boolean;
  /** Active salespeople in rotation order (the order they joined). */
  members: { id: string; full_name: string; in_round_robin: boolean }[];
  nextId: string | null;
  unassignedOpen: number;
};

export async function getRoundRobin(): Promise<RoundRobinInfo> {
  const supabase = await createClient();
  const [settings, members, next, unassignedOpen] = await Promise.all([
    supabase.from("business_settings").select("round_robin_enabled").eq("id", 1).maybeSingle(),
    supabase
      .from("profiles")
      .select("id, full_name, in_round_robin")
      .eq("role", "salesperson")
      .eq("is_active", true)
      .is("deleted_at", null)
      .order("created_at")
      .order("id"),
    supabase.rpc("round_robin_next"),
    countLeads({ owner: ["unassigned"], stage_group: "open" }),
  ]);
  if (members.error) throw new Error(members.error.message);
  return {
    enabled: settings.data?.round_robin_enabled ?? false,
    members: members.data ?? [],
    nextId: (next.data as string | null) ?? null,
    unassignedOpen,
  };
}

export type PipelineInfo = {
  enabled: boolean;
  slaMinutes: number;
  /** Active salespeople, in rotation order (the order they joined). */
  members: { id: string; full_name: string; desk: Phase | null; in_round_robin: boolean }[];
  next: Record<Phase, string | null>;
};

export async function getPipeline(): Promise<PipelineInfo> {
  const supabase = await createClient();
  const [settings, members, next] = await Promise.all([
    supabase.from("business_settings").select("pipeline_enabled, first_call_sla_minutes").eq("id", 1).maybeSingle(),
    supabase
      .from("profiles")
      .select("id, full_name, desk, in_round_robin")
      .eq("role", "salesperson")
      .eq("is_active", true)
      .is("deleted_at", null)
      .order("created_at")
      .order("id"),
    supabase.rpc("desk_next"),
  ]);
  if (members.error) throw new Error(members.error.message);
  return {
    enabled: settings.data?.pipeline_enabled ?? false,
    slaMinutes: settings.data?.first_call_sla_minutes ?? 15,
    members: (members.data ?? []) as PipelineInfo["members"],
    next: ((next.data as PipelineInfo["next"] | null) ?? { lead_desk: null, qualification: null, closing: null, operations: null }),
  };
}

/** The month's saved plan ("YYYY-MM-01"), or null to use the default plan. */
export async function getSalesTarget(month: string): Promise<SalesTargetRow | null> {
  const supabase = await createClient();
  const { data } = await supabase.from("sales_targets").select("*").eq("month", month).maybeSingle();
  return (data as SalesTargetRow | null) ?? null;
}

export type PipelineKpis = {
  desks: DeskMetricRow[];
  people: PersonMetricRow[];
  loss_reasons: { desk: Phase; reason: string; leads: number }[];
  calls: { attempted: number; connected: number; leads: number };
  quotes: { sent: number; value: number };
  follow_ups: { due: number; completed: number; overdue_now: number };
  bookings: { count: number; gross: number; by_service: { service: string; count: number; gross: number }[] };
  payments: { advance: number; balance: number; refund: number };
  realized: number;
  outstanding: number;
  hygiene: { no_next_action: number; unassigned: number; sla_breaches: number; awaiting_handover: number };
  sla_minutes: number;
  scope: "team" | "me";
  generated_at: string;
};

/** One IST day's leaderboard page. Null when the leaderboard() migration isn't applied yet. */
export async function getLeaderboard(day: string, opts: BoardQuery = {}): Promise<Board | null> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("leaderboard", {
    p_day: day,
    p_desk: opts.desk ?? null,
    p_query: opts.query?.trim() || null,
    p_limit: opts.limit ?? null,
    p_offset: opts.offset ?? 0,
  });
  if (error) {
    if (error.code === "PGRST202" || error.code === "42883") return null;
    throw error;
  }
  const b = data as Board;
  return { ...b, desks: (b.desks ?? []).map((d) => ({ desk: d.desk, people: Number(d.people) })), people: Number(b.people ?? 0), matches: Number(b.matches ?? 0), me: b.me ?? null, rows: b.rows ?? [] };
}

/**
 * One page of "why leads were lost" per desk (or one desk with `desk`), for an IST date range.
 * Until loss_reasons_page() is migrated, pages pipeline_kpis' reasons in JS instead; pass
 * `fallback` when the caller is already fetching them, to skip a second KPI query.
 */
export async function getLossReasons(
  from: string,
  to: string,
  opts: LossReasonsQuery = {},
  fallback?: () => Promise<PipelineKpis["loss_reasons"]>,
): Promise<LossReasonDesk[]> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("loss_reasons_page", {
    p_from: from,
    p_to: to,
    p_desk: opts.desk ?? null,
    p_query: opts.query?.trim() || null,
    p_limit: opts.limit ?? null,
    p_offset: opts.offset ?? 0,
  });
  if (error) {
    // PGRST202 / 42883: the function isn't in this database yet.
    if (error.code !== "PGRST202" && error.code !== "42883") throw error;
    return pageLossReasons(fallback ? await fallback() : (await getPipelineKpis(from, to)).loss_reasons, opts);
  }
  const num = (v: unknown) => Number(v ?? 0);
  return ((data ?? []) as LossReasonDesk[]).map((d) => ({
    desk: d.desk,
    lost: num(d.lost),
    reasons: num(d.reasons),
    matches: num(d.matches),
    rows: (d.rows ?? []).map((r) => ({ reason: r.reason, leads: num(r.leads) })),
  }));
}

/** Desk flows and the daily-report numbers for an IST date range (inclusive). */
export async function getPipelineKpis(from: string, to: string): Promise<PipelineKpis> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("pipeline_kpis", { p_from: from, p_to: to });
  if (error) throw new Error(error.message);
  const k = data as PipelineKpis;
  const num = (v: unknown) => Number(v ?? 0);
  return {
    ...k,
    desks: (k.desks ?? []).map((r) => ({ ...r, leads: num(r.leads) })),
    people: (k.people ?? []).map((r) => ({ ...r, leads: num(r.leads) })),
    loss_reasons: (k.loss_reasons ?? []).map((r) => ({ ...r, leads: num(r.leads) })),
    quotes: { sent: num(k.quotes?.sent), value: num(k.quotes?.value) },
    bookings: {
      count: num(k.bookings?.count),
      gross: num(k.bookings?.gross),
      by_service: (k.bookings?.by_service ?? []).map((b) => ({ service: b.service, count: num(b.count), gross: num(b.gross) })),
    },
    payments: { advance: num(k.payments?.advance), balance: num(k.payments?.balance), refund: num(k.payments?.refund) },
    realized: num(k.realized),
    outstanding: num(k.outstanding),
  };
}

export type ArchivedLead = {
  id: string;
  lead_number: number;
  customer_name: string;
  phone_e164: string;
  stage: string;
  owner_name: string | null;
  archived_at: string;
  archived_by_name: string | null;
  reason: string | null;
};

/** Admin: archived leads, newest first (the RPC refuses anyone else). */
export async function getArchivedLeads(query: string | null, page: number, perPage = 50): Promise<{ total: number; rows: ArchivedLead[] }> {
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("archived_leads", {
    p_query: query || null,
    p_limit: perPage,
    p_offset: Math.max(0, page - 1) * perPage,
  });
  if (error) throw new Error(error.message);
  return data as { total: number; rows: ArchivedLead[] };
}
