import type { Phase } from "./stages";

export type Role = "admin" | "manager" | "salesperson";

export type Staff = {
  id: string;
  fullName: string;
  username: string;
  role: Role;
  /** BDE desk (salespeople on the pipeline); null otherwise. */
  desk: Phase | null;
};

export type ProfileRow = {
  id: string;
  full_name: string;
  username: string;
  phone: string | null;
  role: Role;
  is_active: boolean;
  invited_at: string;
  deactivated_at: string | null;
  desk?: Phase | null;
};

export type LeadRow = {
  id: string;
  lead_number: number;
  customer_name: string;
  phone_e164: string;
  phone_raw: string | null;
  occasion_code: string | null;
  menu_code: string | null;
  guest_range: string | null;
  event_date: string | null;
  event_date_raw: string | null;
  event_date_status: "confirmed" | "needs_review" | "missing";
  event_address: string | null;
  stage: string;
  stage_rank: number;
  closed_reason: string | null;
  priority: "low" | "normal" | "high";
  owner_id: string | null;
  assigned_at: string | null;
  quoted_amount_inr: string | number | null;
  booking_value_inr: string | number | null;
  phase: Phase;
  service_type: ServiceType | null;
  budget_inr: string | number | null;
  handover_acknowledged_at: string | null;
  handover_acknowledged_by: string | null;
  chef_name: string | null;
  chef_phone: string | null;
  chef_assigned_at: string | null;
  ops_notes: string | null;
  event_completed_at: string | null;
  source_system: "meta_lead_ads" | "manual";
  external_lead_id: string | null;
  external_lead_id_raw: string | null;
  external_id_damaged: boolean;
  source_created_at: string | null;
  acquired_at: string;
  ad_id: string | null;
  ad_name: string | null;
  adset_id: string | null;
  adset_name: string | null;
  campaign_id: string | null;
  campaign_name: string | null;
  form_id: string | null;
  form_name: string | null;
  is_organic: boolean | null;
  platform: string | null;
  source_status: string | null;
  legacy_crm_update: string | null;
  source_raw: Record<string, unknown> | null;
  review_flags: string[];
  import_batch_id: string | null;
  import_row_number: number | null;
  first_dial_at: string | null;
  first_call_logged_at: string | null;
  next_follow_up_at: string | null;
  last_activity_at: string | null;
  closed_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
  version: number;
};

export type LeadWithOwner = LeadRow & {
  owner: { id: string; full_name: string } | null;
  /** Leads list only: the AI agent is dialling or talking to this lead right now. */
  ai_live?: "dialing" | "in_call" | null;
};

export type FollowUpRow = {
  id: string;
  lead_id: string;
  assignee_id: string | null;
  created_by: string;
  due_at: string;
  purpose: string;
  status: "pending" | "completed" | "cancelled";
  completed_at: string | null;
  completed_by: string | null;
  outcome: string | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  reschedule_count: number;
  created_at: string;
  version: number;
};

export type NoteRow = {
  id: string;
  lead_id: string;
  author_id: string;
  body: string;
  call_log_id: string | null;
  created_at: string;
  edited_at: string | null;
  version: number;
};

export type LeadEventRow = {
  id: number;
  lead_id: string;
  actor_id: string | null;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: string;
};

export type ImportBatchRow = {
  id: string;
  client_token: string;
  file_name: string;
  file_size: number | null;
  sheet_name: string | null;
  default_owner_id: string | null;
  uploaded_by: string;
  status: "staging" | "ready" | "processing" | "completed" | "completed_with_issues" | "cancelled";
  total_rows: number;
  staged_rows: number;
  created_count: number;
  skipped_count: number;
  invalid_count: number;
  failed_count: number;
  pending_count: number;
  warning_count: number;
  review_count: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  last_heartbeat_at: string | null;
  storage_path: string | null;
  origin: "upload" | "sheet_sync";
};

export type NotificationRow = {
  id: string;
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  lead_id: string | null;
  created_at: string;
  read_at: string | null;
};

export type BusinessSettings = {
  business_name: string;
  timezone: string;
  currency: string;
  default_phone_country: string;
  reminder_lead_minutes: number;
  salesperson_export_enabled: boolean;
  round_robin_enabled: boolean;
  pipeline_enabled: boolean;
  first_call_sla_minutes: number;
  ai_calling_enabled: boolean;
  ai_max_parallel_total: number;
  ai_max_parallel_per_person: number;
  ai_max_attempts: number;
  ai_retry_gap_minutes: number;
  /** Testing: only these people may have AI calling on (null: every BDE 1 person). */
  ai_dialer_allowlist: string[] | null;
  lost_reasons: string[];
  unqualified_reasons: string[];
  updated_at: string;
};

export type WorkloadRow = {
  id: string;
  full_name: string;
  role: Role;
  is_active: boolean;
  open_leads: number;
  overdue_follow_ups: number;
  due_today: number;
  assigned_last_7_days: number;
};

export type ServiceType = "chef_on_demand" | "catering";

export type LeadPaymentRow = {
  id: string;
  lead_id: string;
  kind: "advance" | "balance" | "refund";
  amount_inr: string | number;
  paid_on: string;
  mode: "upi" | "cash" | "bank_transfer" | "card" | "other" | null;
  reference: string | null;
  note: string | null;
  recorded_by: string;
  created_at: string;
};

export type LeadHandoffRow = {
  id: string;
  lead_id: string;
  from_phase: Phase;
  to_phase: Phase;
  from_owner_id: string | null;
  to_owner_id: string | null;
  by_id: string | null;
  note: string | null;
  created_at: string;
};

export type SalesTargetRow = {
  month: string;
  leads_per_day: number;
  working_days: number;
  push_rate: string | number;
  qualification_rate: string | number;
  closing_rate: string | number;
  chef_ticket_inr: string | number;
  catering_ticket_inr: string | number;
  chef_mix_pct: string | number;
};

/** One AI call attempt (voice agent on the VPS). Answers are suggestions; nothing is applied by itself. */
export type AiCallRow = {
  id: string;
  lead_id: string;
  owner_id: string;
  attempt: number;
  voice_call_id: string | null;
  status: "dialing" | "in_call" | "done" | "no_answer" | "failed";
  outcome: string | null;
  call_outcome: string | null;
  language: string | null;
  duration_seconds: number | null;
  summary: string | null;
  answers: Record<string, unknown>;
  turns: { speaker: "AGENT" | "CUSTOMER"; text: string }[];
  has_recording: boolean;
  final: boolean;
  retry_at: string | null;
  error: string | null;
  created_at: string;
  answered_at: string | null;
  ended_at: string | null;
  result_at: string | null;
};
