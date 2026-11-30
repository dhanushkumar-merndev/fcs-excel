-- AI calling for BDE 1. A BDE 1 person switches AI calling on, and the voice agent (our voice
-- backend on the VPS) calls their new leads one by one, a few at a time.
--
--   pg_cron (every minute) ──▶ POST /api/voice/dispatch ──▶ ai_dispatch_claim() picks the leads
--                                     │                       and the app places each call
--                                     ▼
--   voice backend ── signed callbacks ──▶ /api/voice/provider-voice-ai-event   → ai_call_event()
--                                         /api/voice/provider-ai-agent-result → ai_call_result()
--
-- AI calls live in ai_calls only, never in call_logs, so the leaderboard, reports and desk KPIs
-- keep counting people's own calls. A connected AI call does count for the "connected call before
-- BDE 2" check in handoff_lead. Nothing moves to BDE 2 by itself: the person reads the call and
-- pushes the lead.
--
-- Production safety: additive only. Nothing happens until an admin turns on
-- business_settings.ai_calling_enabled and a BDE 1 person switches their own dialer on.

-- ---------------------------------------------------------------------------
-- Settings
-- ---------------------------------------------------------------------------
alter table public.business_settings
  add column ai_calling_enabled boolean not null default false,
  add column ai_max_parallel_total int not null default 10 check (ai_max_parallel_total between 1 and 50),
  add column ai_max_parallel_per_person int not null default 3 check (ai_max_parallel_per_person between 1 and 20),
  add column ai_max_attempts int not null default 3 check (ai_max_attempts between 1 and 5),
  add column ai_retry_gap_minutes int not null default 120 check (ai_retry_gap_minutes between 10 and 1440);

-- The dispatch cron's secret, hashed (set by `pnpm voice:setup`; the plain secret lives in Vault).
-- Kept out of business_settings because every staff member can read that table.
create table private.ai_dispatch_secret (
  id smallint primary key default 1 check (id = 1),
  secret_sha256 text,
  updated_at timestamptz not null default now()
);
insert into private.ai_dispatch_secret (id) values (1) on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
-- One row per BDE 1 person who has used the switch.
create table public.ai_dialers (
  profile_id uuid primary key references public.profiles (id),
  enabled boolean not null default false,
  enabled_at timestamptz,
  updated_by uuid references public.profiles (id),
  updated_at timestamptz not null default now()
);

-- One row per AI call attempt.
create table public.ai_calls (
  id uuid primary key default gen_random_uuid(),
  lead_id uuid not null references public.leads (id),
  -- The lead's owner when the call was placed (whose dialer placed it).
  owner_id uuid not null references public.profiles (id),
  attempt int not null check (attempt between 1 and 10),
  voice_call_id uuid,
  status text not null default 'dialing' check (status in ('dialing', 'in_call', 'done', 'no_answer', 'failed')),
  -- The voice backend's outcome (ANSWERED_QUALIFIED, CALLBACK_REQUESTED, NOT_INTERESTED, DO_NOT_CALL,
  -- WRONG_NUMBER, NO_RESPONSE, VOICEMAIL, or the phone status for an unanswered call: NO_ANSWER, BUSY…).
  outcome text,
  -- The same outcome in the CRM's call outcome words.
  call_outcome text check (call_outcome in (
    'connected', 'no_answer', 'busy', 'switched_off', 'wrong_number', 'callback_requested')),
  language text,
  duration_seconds int check (duration_seconds >= 0),
  summary text check (summary is null or length(summary) <= 4000),
  -- Details the agent heard (guests, event date, location…). Suggestions only.
  answers jsonb not null default '{}'::jsonb,
  -- [{speaker: 'AGENT' | 'CUSTOMER', text}]
  turns jsonb not null default '[]'::jsonb,
  has_recording boolean not null default false,
  -- No more AI calls for this lead (reached, wrong number, out of attempts…).
  final boolean not null default false,
  -- Not before this time for the next attempt.
  retry_at timestamptz,
  error text check (error is null or length(error) <= 500),
  created_at timestamptz not null default now(),
  answered_at timestamptz,
  ended_at timestamptz,
  result_at timestamptz,
  updated_at timestamptz not null default now()
);
create index ai_calls_lead_idx on public.ai_calls (lead_id, created_at desc);
create index ai_calls_owner_idx on public.ai_calls (owner_id, created_at desc);
create index ai_calls_live_idx on public.ai_calls (owner_id) where status in ('dialing', 'in_call');

-- Checked on every callback; 64 lowercase hex characters, as the voice backend requires. Kept apart
-- so staff (and the realtime feed) can read ai_calls without ever seeing a token.
create table private.ai_call_tokens (
  ai_call_id uuid primary key references public.ai_calls (id) on delete cascade,
  token text not null default (replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', ''))
);

alter table public.ai_dialers enable row level security;
alter table public.ai_calls enable row level security;
grant select on public.ai_dialers, public.ai_calls to authenticated;
create policy "own dialer, or managers see all" on public.ai_dialers
  for select to authenticated using (
    profile_id = (select auth.uid()) or (select private.is_manager_or_admin()));
create policy "ai calls follow lead access" on public.ai_calls
  for select to authenticated using (private.can_access_lead(lead_id));

-- The AI card on the sales home updates live.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'ai_calls') then
    alter publication supabase_realtime add table public.ai_calls;
  end if;
end $$;

-- Owners hear about an AI call that reached the customer.
alter table public.notifications drop constraint notifications_type_check;
alter table public.notifications add constraint notifications_type_check check (type in (
  'lead_assigned', 'lead_reassigned_away', 'follow_up_due', 'follow_up_overdue',
  'import_completed', 'system', 'ai_call'));

-- ---------------------------------------------------------------------------
-- Staff RPCs
-- ---------------------------------------------------------------------------
-- A BDE 1 person switches their own AI calling on or off; an admin or manager can switch anyone's.
create or replace function public.set_ai_dialer(p_enabled boolean, p_profile_id uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text := private.require_staff();
  v_id uuid := coalesce(p_profile_id, auth.uid());
begin
  if v_id is distinct from auth.uid() and v_role not in ('admin', 'manager') then
    raise exception using errcode = 'CR403', message = 'Only an admin or manager can switch AI calling for someone else.';
  end if;
  if p_enabled then
    if not (select ai_calling_enabled from public.business_settings where id = 1) then
      raise exception using errcode = 'CR422', message = 'AI calling is switched off. An admin can turn it on in Settings.';
    end if;
    if not exists (select 1 from public.profiles
                    where id = v_id and is_active and deleted_at is null and desk = 'lead_desk') then
      raise exception using errcode = 'CR422', message = 'AI calling is for people on BDE 1 (lead desk).';
    end if;
  end if;

  insert into public.ai_dialers (profile_id, enabled, enabled_at, updated_by, updated_at)
  values (v_id, p_enabled, case when p_enabled then now() end, auth.uid(), now())
  on conflict (profile_id) do update
     set enabled = excluded.enabled,
         enabled_at = case when excluded.enabled and not public.ai_dialers.enabled then now() else public.ai_dialers.enabled_at end,
         updated_by = excluded.updated_by, updated_at = now();

  perform private.audit(case when p_enabled then 'ai_dialer_on' else 'ai_dialer_off' end, 'profile', v_id::text, '{}'::jsonb);
  return jsonb_build_object('enabled', p_enabled);
end $$;

-- Admin: the master switch and the caps.
create or replace function public.update_ai_calling(p_patch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_old public.business_settings;
  v_new public.business_settings;
  v_key text;
begin
  perform private.require_admin();
  for v_key in select jsonb_object_keys(coalesce(p_patch, '{}'::jsonb)) loop
    if v_key not in ('ai_calling_enabled', 'ai_max_parallel_total', 'ai_max_parallel_per_person',
                     'ai_max_attempts', 'ai_retry_gap_minutes') then
      raise exception using errcode = 'CR422', message = format('Setting %s cannot be changed.', v_key);
    end if;
  end loop;
  select * into v_old from public.business_settings where id = 1 for update;
  begin
    update public.business_settings s set
      ai_calling_enabled = coalesce((p_patch->>'ai_calling_enabled')::boolean, s.ai_calling_enabled),
      ai_max_parallel_total = coalesce((p_patch->>'ai_max_parallel_total')::int, s.ai_max_parallel_total),
      ai_max_parallel_per_person = coalesce((p_patch->>'ai_max_parallel_per_person')::int, s.ai_max_parallel_per_person),
      ai_max_attempts = coalesce((p_patch->>'ai_max_attempts')::int, s.ai_max_attempts),
      ai_retry_gap_minutes = coalesce((p_patch->>'ai_retry_gap_minutes')::int, s.ai_retry_gap_minutes),
      updated_by = auth.uid(), updated_at = now()
    where id = 1 returning * into v_new;
  exception when check_violation or invalid_text_representation then
    raise exception using errcode = 'CR422',
      message = 'Check the limits: 1–50 calls at once in total, 1–20 per person, 1–5 tries, 10–1,440 minutes between tries.';
  end;
  perform private.audit('ai_calling_updated', 'business_settings', '1', jsonb_build_object(
    'before', jsonb_build_object('enabled', v_old.ai_calling_enabled, 'total', v_old.ai_max_parallel_total,
      'per_person', v_old.ai_max_parallel_per_person, 'attempts', v_old.ai_max_attempts, 'gap', v_old.ai_retry_gap_minutes),
    'after', jsonb_build_object('enabled', v_new.ai_calling_enabled, 'total', v_new.ai_max_parallel_total,
      'per_person', v_new.ai_max_parallel_per_person, 'attempts', v_new.ai_max_attempts, 'gap', v_new.ai_retry_gap_minutes)));
  return to_jsonb(v_new);
end $$;

-- ---------------------------------------------------------------------------
-- Server RPCs (service role only: the app's dispatcher and the voice backend's callbacks)
-- ---------------------------------------------------------------------------
create or replace function public.ai_check_secret(p_secret text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_secret is not null and s.secret_sha256 is not null
         and encode(sha256(convert_to(p_secret, 'UTF8')), 'hex') = s.secret_sha256
    from private.ai_dispatch_secret s where s.id = 1
$$;

-- Picks the leads to call now and returns them with a fresh attempt row each.
--   · only switched-on BDE 1 dialers, only their own leads still with BDE 1 at New / Attempted
--   · never a lead with a call in progress, a final attempt, a retry not yet due, or no tries left
--   · at most ai_max_parallel_per_person per person and ai_max_parallel_total in all
--   · the newest leads first (they are the most likely to pick up)
-- One dispatcher at a time (advisory lock), so the caps hold when cron and a callback race.
create or replace function public.ai_dispatch_claim() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s public.business_settings;
  v_total_free int;
  v_free int;
  v_d record;
  v_lead public.leads;
  v_row public.ai_calls;
  v_token text;
  v_calls jsonb := '[]'::jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('fcs_ai_dispatch'));

  -- A call the voice backend never reported back on stops holding a slot.
  update public.ai_calls
     set status = 'failed', error = 'The voice server never reported back on this call.',
         ended_at = now(), retry_at = now() + interval '10 minutes', updated_at = now()
   where (status = 'dialing' and created_at < now() - interval '10 minutes')
      or (status = 'in_call' and coalesce(answered_at, created_at) < now() - interval '40 minutes');

  select * into s from public.business_settings where id = 1;
  if not s.ai_calling_enabled then
    return jsonb_build_object('enabled', false, 'calls', '[]'::jsonb);
  end if;

  v_total_free := s.ai_max_parallel_total - (select count(*) from public.ai_calls where status in ('dialing', 'in_call'));

  for v_d in
    select d.profile_id, p.full_name,
           (select count(*) from public.ai_calls a
             where a.owner_id = d.profile_id and a.status in ('dialing', 'in_call'))::int as running
      from public.ai_dialers d
      join public.profiles p on p.id = d.profile_id
     where d.enabled and p.is_active and p.deleted_at is null and p.desk = 'lead_desk'
     order by 3, d.enabled_at
  loop
    exit when v_total_free <= 0;
    v_free := least(s.ai_max_parallel_per_person - v_d.running, v_total_free);
    continue when v_free <= 0;

    for v_lead in
      select l.* from public.leads l
       where l.owner_id = v_d.profile_id
         and l.phase = 'lead_desk'
         and l.stage in ('new', 'contact_attempted')
         and not exists (
           select 1 from public.ai_calls a
            where a.lead_id = l.id
              and (a.status in ('dialing', 'in_call') or a.final or a.retry_at > now()))
         and (select count(*) from public.ai_calls a where a.lead_id = l.id) < s.ai_max_attempts
       order by l.acquired_at desc, l.id
       limit v_free
       for update of l skip locked
    loop
      insert into public.ai_calls (lead_id, owner_id, attempt)
      values (v_lead.id, v_d.profile_id, (select count(*) + 1 from public.ai_calls where lead_id = v_lead.id))
      returning * into v_row;
      insert into private.ai_call_tokens (ai_call_id) values (v_row.id) returning token into v_token;
      v_calls := v_calls || jsonb_build_object(
        'id', v_row.id, 'context_token', v_token, 'attempt', v_row.attempt,
        'owner_name', v_d.full_name,
        'lead', jsonb_build_object(
          'id', v_lead.id, 'customer_name', v_lead.customer_name, 'phone_e164', v_lead.phone_e164,
          'occasion_code', v_lead.occasion_code, 'menu_code', v_lead.menu_code, 'guest_range', v_lead.guest_range,
          'event_date', v_lead.event_date, 'event_date_raw', v_lead.event_date_raw,
          'event_address', v_lead.event_address, 'service_type', v_lead.service_type,
          'budget_inr', v_lead.budget_inr));
      v_total_free := v_total_free - 1;
    end loop;
  end loop;

  return jsonb_build_object('enabled', true, 'calls', v_calls);
end $$;

-- The voice backend accepted the call.
create or replace function public.ai_call_placed(p_id uuid, p_voice_call_id uuid) returns void
language sql security definer set search_path = '' as $$
  update public.ai_calls set voice_call_id = p_voice_call_id, updated_at = now()
   where id = p_id and voice_call_id is null;
$$;

-- The call was never placed (full, outside call hours, server busy): forget the attempt.
create or replace function public.ai_call_release(p_id uuid) returns void
language sql security definer set search_path = '' as $$
  delete from public.ai_calls where id = p_id and status = 'dialing' and voice_call_id is null;
$$;

-- The call could not be placed. p_final: this number can't be called (bad number, refused);
-- otherwise the lead is tried again after the retry gap, while it has tries left.
create or replace function public.ai_call_failed(p_id uuid, p_error text, p_final boolean) returns void
language sql security definer set search_path = '' as $$
  update public.ai_calls a
     set status = 'failed', error = left(coalesce(nullif(btrim(p_error), ''), 'The call could not be placed.'), 500),
         final = p_final, ended_at = now(),
         retry_at = case when p_final then null
                         else now() + make_interval(mins => (select ai_retry_gap_minutes from public.business_settings where id = 1)) end,
         updated_at = now()
   where a.id = p_id and a.status = 'dialing';
$$;

-- What a finished attempt does to the lead: timeline, summary note, stage, follow-up, notification.
create or replace function private.ai_apply_to_lead(p_call public.ai_calls) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_lead public.leads;
  v_owner uuid;
  v_reached boolean := p_call.call_outcome in ('connected', 'callback_requested');
  v_fu uuid;
  v_label text;
begin
  select * into v_lead from public.leads where id = p_call.lead_id for update;
  if not found then return; end if;
  v_owner := coalesce(v_lead.owner_id, p_call.owner_id);

  perform private.log_event(v_lead.id, 'ai_call', jsonb_build_object(
    'ai_call_id', p_call.id, 'attempt', p_call.attempt, 'outcome', p_call.outcome,
    'call_outcome', p_call.call_outcome, 'duration_seconds', p_call.duration_seconds,
    'summary', left(p_call.summary, 500), 'final', p_call.final));

  if p_call.summary is not null then
    insert into public.lead_notes (lead_id, author_id, body)
    values (v_lead.id, v_owner, 'AI call summary: ' || p_call.summary);
  end if;

  update public.leads
     set first_call_logged_at = coalesce(first_call_logged_at, now()),
         last_activity_at = now(), version = version + 1
   where id = v_lead.id
  returning * into v_lead;

  -- Stage, only while the lead is still with BDE 1 and open.
  if v_lead.phase = 'lead_desk' and not private.is_closed_stage(v_lead.stage) then
    if v_reached and v_lead.stage in ('new', 'contact_attempted') then
      v_lead := private.apply_stage_change_core(v_lead, 'contacted', null, null);
    elsif not v_reached and v_lead.stage = 'new' then
      v_lead := private.apply_stage_change_core(v_lead, 'contact_attempted', null, null);
    end if;
  end if;

  if p_call.call_outcome = 'callback_requested' and v_owner is not null then
    insert into public.follow_ups (lead_id, assignee_id, created_by, due_at, purpose)
    values (v_lead.id, v_owner, v_owner, now() + interval '1 day', 'Call back: the customer asked for it on the AI call')
    returning id into v_fu;
    perform private.log_event(v_lead.id, 'follow_up_created', jsonb_build_object(
      'follow_up_id', v_fu, 'due_at', now() + interval '1 day',
      'purpose', 'Call back: the customer asked for it on the AI call',
      'assignee_id', v_owner, 'assignee_name', private.staff_name(v_owner)));
  end if;

  if v_reached and v_owner is not null then
    v_label := case p_call.outcome
      when 'ANSWERED_QUALIFIED' then 'interested'
      when 'CALLBACK_REQUESTED' then 'asked for a call back'
      when 'NOT_INTERESTED' then 'not interested'
      when 'DO_NOT_CALL' then 'asked not to be called'
      else 'reached' end;
    insert into public.notifications (recipient_id, type, lead_id, title, body, link, dedupe_key)
    values (v_owner, 'ai_call', v_lead.id,
            format('AI call: %s %s', v_lead.customer_name, v_label),
            left(p_call.summary, 300), '/leads/' || v_lead.id, 'ai_call:' || p_call.id)
    on conflict (dedupe_key) do nothing;
  end if;
end $$;

create or replace function private.ai_lock_call(p_id uuid, p_token text) returns public.ai_calls
language plpgsql security definer set search_path = '' as $$
declare
  v_call public.ai_calls;
begin
  select a.* into v_call from public.ai_calls a
    join private.ai_call_tokens t on t.ai_call_id = a.id
   where a.id = p_id and t.token = p_token
     for update of a;
  if not found or p_token is null then
    raise exception using errcode = 'CR404', message = 'Unknown call.';
  end if;
  return v_call;
end $$;

-- answered · ended (no conversation: not picked up, busy, failed) · recording (stored on the VPS).
-- Returns dispatch = true when a call slot was freed. Repeated events change nothing.
create or replace function public.ai_call_event(p_id uuid, p_token text, p_event text, p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_call public.ai_calls := private.ai_lock_call(p_id, p_token);
  -- Plivo's status, upper-cased by the backend: NO-ANSWER, BUSY, FAILED, TIMEOUT, CANCEL…
  v_status text := upper(replace(btrim(coalesce(p_payload->>'status', '')), '-', '_'));
  v_max int;
  v_tries int;
  v_final boolean;
begin
  if p_event = 'answered' then
    if v_call.status = 'dialing' then
      update public.ai_calls set status = 'in_call', answered_at = now(), updated_at = now() where id = p_id;
    end if;
    return jsonb_build_object('ok', true, 'dispatch', false);
  elsif p_event = 'recording' then
    update public.ai_calls set has_recording = true, updated_at = now() where id = p_id;
    return jsonb_build_object('ok', true, 'dispatch', false);
  elsif p_event <> 'ended' then
    raise exception using errcode = 'CR422', message = 'Unknown event.';
  end if;

  if v_call.result_at is not null or v_call.status not in ('dialing', 'in_call', 'failed') then
    return jsonb_build_object('ok', true, 'dispatch', false, 'replayed', true);
  end if;

  select ai_max_attempts into v_max from public.business_settings where id = 1;
  select count(*) into v_tries from public.ai_calls where lead_id = v_call.lead_id;
  v_final := v_tries >= v_max;
  update public.ai_calls
     set status = 'no_answer',
         outcome = nullif(v_status, ''),
         call_outcome = case when v_status = 'BUSY' then 'busy' else 'no_answer' end,
         duration_seconds = case when jsonb_typeof(p_payload->'duration_seconds') = 'number'
                                 then greatest((p_payload->>'duration_seconds')::numeric::int, 0) end,
         final = v_final,
         retry_at = case when v_final then null
                         else now() + make_interval(mins => (select ai_retry_gap_minutes from public.business_settings where id = 1)) end,
         ended_at = now(), result_at = now(), error = null, updated_at = now()
   where id = p_id
  returning * into v_call;
  perform private.ai_apply_to_lead(v_call);
  return jsonb_build_object('ok', true, 'dispatch', true);
end $$;

-- The end-of-call report: outcome, summary, answers and transcript. Repeats change nothing.
create or replace function public.ai_call_result(p_id uuid, p_token text, p_result jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_call public.ai_calls := private.ai_lock_call(p_id, p_token);
  v_outcome text := upper(btrim(coalesce(p_result->>'outcome', '')));
  v_call_outcome text;
  v_max int;
  v_tries int;
  v_final boolean;
begin
  if v_call.result_at is not null then
    return jsonb_build_object('ok', true, 'dispatch', false, 'replayed', true);
  end if;

  v_call_outcome := case v_outcome
    when 'CALLBACK_REQUESTED' then 'callback_requested'
    when 'WRONG_NUMBER' then 'wrong_number'
    when 'NO_RESPONSE' then 'no_answer'
    when 'VOICEMAIL' then 'no_answer'
    else 'connected' end;
  select ai_max_attempts into v_max from public.business_settings where id = 1;
  select count(*) into v_tries from public.ai_calls where lead_id = v_call.lead_id;
  -- Someone who picked up (or a wrong number) is never called again by the AI.
  v_final := v_call_outcome <> 'no_answer' or v_tries >= v_max;

  update public.ai_calls
     set status = case when v_call_outcome = 'no_answer' then 'no_answer' else 'done' end,
         outcome = nullif(v_outcome, ''),
         call_outcome = v_call_outcome,
         language = left(nullif(btrim(p_result->>'language'), ''), 20),
         summary = left(nullif(btrim(p_result->>'summary'), ''), 4000),
         duration_seconds = case when jsonb_typeof(p_result->'duration_seconds') = 'number'
                                 then greatest((p_result->>'duration_seconds')::numeric::int, 0) end,
         answers = case when jsonb_typeof(p_result->'answers') = 'object' then p_result->'answers' else '{}'::jsonb end,
         turns = case when jsonb_typeof(p_result->'turns') = 'array' then p_result->'turns' else '[]'::jsonb end,
         final = v_final,
         retry_at = case when v_final then null
                         else now() + make_interval(mins => (select ai_retry_gap_minutes from public.business_settings where id = 1)) end,
         answered_at = coalesce(answered_at, case when v_call_outcome <> 'no_answer' then now() end),
         ended_at = coalesce(ended_at, now()), result_at = now(), error = null, updated_at = now()
   where id = p_id
  returning * into v_call;
  perform private.ai_apply_to_lead(v_call);
  return jsonb_build_object('ok', true, 'dispatch', true, 'call_outcome', v_call_outcome);
end $$;

-- ---------------------------------------------------------------------------
-- handoff_lead: a connected AI call also satisfies "a connected call before BDE 2".
-- Unchanged from 20261105100000_bde_pipeline.sql apart from that check.
-- ---------------------------------------------------------------------------
create or replace function public.handoff_lead(
  p_request_id uuid, p_lead_id uuid, p_expected_version int, p_to_phase text,
  p_note text, p_owner_id uuid default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_replay jsonb := private.claim_request(p_request_id, 'handoff_lead');
  v_role text;
  v_lead public.leads;
  v_owner uuid;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_stage text;
  v_from_phase text;
  v_missing text[] := '{}';
begin
  if v_replay is not null then return v_replay; end if;
  v_role := private.require_staff();
  if not private.pipeline_on() then
    raise exception using errcode = 'CR422', message = 'The BDE pipeline is switched off. An admin can turn it on from the Team page.';
  end if;
  v_lead := private.lock_lead_for_write(p_lead_id);
  perform private.check_version(v_lead.version, p_expected_version);

  if private.is_closed_stage(v_lead.stage) then
    raise exception using errcode = 'CR422', message = 'This lead is closed. Reopen it before handing it on.';
  end if;
  if p_to_phase not in ('lead_desk', 'qualification', 'closing') then
    raise exception using errcode = 'CR422', message = 'Leads reach BDE 4 by confirming the booking.';
  end if;
  if p_to_phase = v_lead.phase then
    raise exception using errcode = 'CR422', message = format('This lead is already with %s.', private.phase_label(p_to_phase));
  end if;
  if v_role = 'salesperson' and private.phase_rank(p_to_phase) <> private.phase_rank(v_lead.phase) + 1 then
    raise exception using errcode = 'CR403', message = 'You can only hand a lead on to the next desk.';
  end if;
  if v_note is null then
    raise exception using errcode = 'CR422', message = 'Add a note for the next desk: what the customer wants and what was agreed.';
  end if;
  if length(v_note) > 5000 then
    raise exception using errcode = 'CR422', message = 'Keep the note under 5,000 characters.';
  end if;

  if private.phase_rank(p_to_phase) > private.phase_rank(v_lead.phase) then
    if p_to_phase = 'qualification' and not exists (
      select 1 from public.call_logs where lead_id = v_lead.id and outcome = 'connected') and not exists (
      select 1 from public.ai_calls where lead_id = v_lead.id and call_outcome = 'connected') then
      raise exception using errcode = 'CR422', message = 'Log a connected call before pushing the lead to BDE 2.';
    end if;
    if p_to_phase = 'closing' then
      if v_lead.occasion_code is null then v_missing := v_missing || 'event type'::text; end if;
      if v_lead.event_date is null then v_missing := v_missing || 'event date'::text; end if;
      if v_lead.event_address is null then v_missing := v_missing || 'location'::text; end if;
      if v_lead.guest_range is null then v_missing := v_missing || 'guest count'::text; end if;
      if v_lead.service_type is null then v_missing := v_missing || 'service'::text; end if;
      if v_lead.budget_inr is null then v_missing := v_missing || 'budget'::text; end if;
      if cardinality(v_missing) > 0 then
        raise exception using errcode = 'CR422', hint = 'missing_requirements',
          message = 'Fill in before qualifying: ' || array_to_string(v_missing, ', ') || '.';
      end if;
    end if;
  end if;

  if p_owner_id is not null then
    if v_role = 'salesperson' then
      raise exception using errcode = 'CR403', message = 'Only an admin or manager can choose who gets the lead.';
    end if;
    if not exists (select 1 from public.profiles where id = p_owner_id and is_active and deleted_at is null) then
      raise exception using errcode = 'CR422', message = 'The selected person is not an active team member.';
    end if;
    v_owner := p_owner_id;
  else
    v_owner := private.next_desk_owner(p_to_phase);
    if v_owner is null then
      raise exception using errcode = 'CR422',
        message = format('Nobody is on %s. Add someone to that desk on the Team page.', private.phase_label(p_to_phase));
    end if;
  end if;

  v_stage := case p_to_phase
    when 'qualification' then 'interested'
    when 'closing' then 'qualified'
    else case when v_lead.first_call_logged_at is null then 'new' else 'contacted' end end;
  v_from_phase := v_lead.phase;
  v_lead := private.apply_stage_change_core(v_lead, v_stage, null, null);
  v_lead := private.move_to_desk(v_lead, v_from_phase, p_to_phase, v_owner, v_note);

  return private.finish_request(p_request_id, jsonb_build_object(
    'version', v_lead.version, 'phase', v_lead.phase, 'stage', v_lead.stage,
    'owner_id', v_lead.owner_id, 'owner_name', private.staff_name(v_lead.owner_id)));
end $$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke all on function private.ai_apply_to_lead(public.ai_calls), private.ai_lock_call(uuid, text)
from public, anon, authenticated;

revoke all on function
  public.ai_check_secret(text), public.ai_dispatch_claim(), public.ai_call_placed(uuid, uuid),
  public.ai_call_release(uuid), public.ai_call_failed(uuid, text, boolean),
  public.ai_call_event(uuid, text, text, jsonb), public.ai_call_result(uuid, text, jsonb)
from public, anon, authenticated;
grant execute on function
  public.ai_check_secret(text), public.ai_dispatch_claim(), public.ai_call_placed(uuid, uuid),
  public.ai_call_release(uuid), public.ai_call_failed(uuid, text, boolean),
  public.ai_call_event(uuid, text, text, jsonb), public.ai_call_result(uuid, text, jsonb)
to service_role;

revoke all on function public.set_ai_dialer(boolean, uuid), public.update_ai_calling(jsonb) from public, anon;
grant execute on function public.set_ai_dialer(boolean, uuid), public.update_ai_calling(jsonb) to authenticated;
