-- AI calling fixes after the first live call (2026-12-01).
--
-- 1. A call that was picked up was saved as "No answer". The voice backend can send its "ended"
--    event for a call that had a conversation (the agent hung up and the call's slot was gone
--    before Plivo's hangup arrived). ai_call_event treated every "ended" as unanswered, closed the
--    attempt and scheduled a retry, and the real result a second later was dropped as a repeat.
--    Now "ended" for an answered or COMPLETED call only notes the end and waits for the result,
--    and a result with a conversation replaces an earlier "ended"-only close.
-- 2. Safety net: an answered call whose result never arrives is closed as unanswered after 15
--    minutes, so it doesn't hold a slot or block the lead.
-- 3. Per lead: staff who can open a lead can stop (or allow again) AI calls for that lead.
--
-- Additive: one new column with a default, functions replaced in place.

alter table public.leads add column ai_calls_paused boolean not null default false;

-- ---------------------------------------------------------------------------
-- Per-lead switch
-- ---------------------------------------------------------------------------
create or replace function public.set_lead_ai_calls(p_lead_id uuid, p_paused boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text := private.require_staff();
  v_changed boolean;
begin
  if not private.can_access_lead(p_lead_id) then
    raise exception using errcode = 'CR404', message = 'Lead not found.';
  end if;
  update public.leads set ai_calls_paused = p_paused
   where id = p_lead_id and ai_calls_paused is distinct from p_paused;
  v_changed := found;
  if v_changed then
    perform private.log_event(p_lead_id, case when p_paused then 'ai_calls_paused' else 'ai_calls_resumed' end, '{}'::jsonb);
  end if;
  return jsonb_build_object('paused', p_paused, 'changed', v_changed);
end $$;

-- ---------------------------------------------------------------------------
-- Dispatcher: skips paused leads; closes answered calls whose result never came.
-- Otherwise unchanged from 20261201100000_ai_calling.sql.
-- ---------------------------------------------------------------------------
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

  select * into s from public.business_settings where id = 1;

  -- A call the voice backend never reported back on stops holding a slot.
  update public.ai_calls
     set status = 'failed', error = 'The voice server never reported back on this call.',
         ended_at = now(), retry_at = now() + interval '10 minutes', updated_at = now()
   where (status = 'dialing' and created_at < now() - interval '10 minutes')
      or (status = 'in_call' and ended_at is null and coalesce(answered_at, created_at) < now() - interval '40 minutes');

  -- Ended, but the result never arrived: count it as unanswered.
  update public.ai_calls a
     set status = 'no_answer', call_outcome = 'no_answer', result_at = now(),
         error = 'The call ended but the voice server sent no result.',
         final = (select count(*) from public.ai_calls b where b.lead_id = a.lead_id) >= s.ai_max_attempts,
         retry_at = case when (select count(*) from public.ai_calls b where b.lead_id = a.lead_id) >= s.ai_max_attempts then null
                         else now() + make_interval(mins => s.ai_retry_gap_minutes) end,
         updated_at = now()
   where a.status = 'in_call' and a.ended_at is not null and a.ended_at < now() - interval '15 minutes';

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
         and not l.ai_calls_paused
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

-- ---------------------------------------------------------------------------
-- "ended": a call that was picked up waits for its result.
-- ---------------------------------------------------------------------------
create or replace function public.ai_call_event(p_id uuid, p_token text, p_event text, p_payload jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_call public.ai_calls := private.ai_lock_call(p_id, p_token);
  -- Plivo's status, upper-cased by the backend: NO-ANSWER, BUSY, FAILED, TIMEOUT, CANCEL, COMPLETED…
  v_status text := upper(replace(btrim(coalesce(p_payload->>'status', '')), '-', '_'));
  v_duration int := case when jsonb_typeof(p_payload->'duration_seconds') = 'number'
                         then greatest((p_payload->>'duration_seconds')::numeric::int, 0) end;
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

  -- Picked up: the end-of-call result (summary, transcript, outcome) follows. Note the end only.
  if v_call.status = 'in_call' or v_status = 'COMPLETED' then
    update public.ai_calls
       set status = 'in_call', answered_at = coalesce(answered_at, now()),
           ended_at = coalesce(ended_at, now()),
           duration_seconds = coalesce(v_duration, duration_seconds), updated_at = now()
     where id = p_id;
    return jsonb_build_object('ok', true, 'dispatch', false, 'awaiting_result', true);
  end if;

  select ai_max_attempts into v_max from public.business_settings where id = 1;
  select count(*) into v_tries from public.ai_calls where lead_id = v_call.lead_id;
  v_final := v_tries >= v_max;
  update public.ai_calls
     set status = 'no_answer',
         outcome = nullif(v_status, ''),
         call_outcome = case when v_status = 'BUSY' then 'busy' else 'no_answer' end,
         duration_seconds = v_duration,
         final = v_final,
         retry_at = case when v_final then null
                         else now() + make_interval(mins => (select ai_retry_gap_minutes from public.business_settings where id = 1)) end,
         ended_at = now(), result_at = now(), error = null, updated_at = now()
   where id = p_id
  returning * into v_call;
  perform private.ai_apply_to_lead(v_call);
  return jsonb_build_object('ok', true, 'dispatch', true);
end $$;

-- ---------------------------------------------------------------------------
-- Result: a conversation replaces an earlier "ended"-only close (no summary, no transcript).
-- ---------------------------------------------------------------------------
create or replace function public.ai_call_result(p_id uuid, p_token text, p_result jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_call public.ai_calls := private.ai_lock_call(p_id, p_token);
  v_outcome text := upper(btrim(coalesce(p_result->>'outcome', '')));
  v_call_outcome text;
  v_max int;
  v_tries int;
  v_final boolean;
  v_closed_without_result boolean := v_call.result_at is not null and v_call.summary is null
                                     and v_call.turns = '[]'::jsonb and v_call.status = 'no_answer';
begin
  v_call_outcome := case v_outcome
    when 'CALLBACK_REQUESTED' then 'callback_requested'
    when 'WRONG_NUMBER' then 'wrong_number'
    when 'NO_RESPONSE' then 'no_answer'
    when 'VOICEMAIL' then 'no_answer'
    else 'connected' end;

  if v_call.result_at is not null and not (v_closed_without_result and v_call_outcome <> 'no_answer') then
    return jsonb_build_object('ok', true, 'dispatch', false, 'replayed', true);
  end if;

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
         duration_seconds = coalesce(case when jsonb_typeof(p_result->'duration_seconds') = 'number'
                                          then greatest((p_result->>'duration_seconds')::numeric::int, 0) end, duration_seconds),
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
-- Grants (replacing a function keeps its grants; the new one needs its own)
-- ---------------------------------------------------------------------------
revoke all on function public.set_lead_ai_calls(uuid, boolean) from public, anon;
grant execute on function public.set_lead_ai_calls(uuid, boolean) to authenticated;
