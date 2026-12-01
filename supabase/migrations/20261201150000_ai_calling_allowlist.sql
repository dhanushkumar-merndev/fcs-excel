-- AI calling testing allowlist (2026-12-01). While AI calling is being tested in production, only
-- the people listed in business_settings.ai_dialer_allowlist may have it on: set_ai_dialer refuses
-- anyone else (an admin included), and the dispatcher ignores anyone else's switch. NULL means
-- every BDE 1 person may use it. Starts as just "Gayathri- Test" (left NULL where no such profile
-- exists, e.g. a fresh test database).
--
-- To open AI calling to everyone later:
--   update public.business_settings set ai_dialer_allowlist = null where id = 1;

alter table public.business_settings add column ai_dialer_allowlist uuid[];

update public.business_settings
   set ai_dialer_allowlist = (select array_agg(id) from public.profiles
                               where full_name = 'Gayathri- Test' and deleted_at is null)
 where id = 1;

-- Anyone outside the list is switched off now.
update public.ai_dialers d
   set enabled = false, updated_at = now()
  from public.business_settings s
 where s.id = 1 and d.enabled and s.ai_dialer_allowlist is not null
   and not (d.profile_id = any(s.ai_dialer_allowlist));

create or replace function private.ai_dialer_allowed(p_profile_id uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(s.ai_dialer_allowlist is null or p_profile_id = any(s.ai_dialer_allowlist), false)
    from public.business_settings s where s.id = 1;
$$;
revoke all on function private.ai_dialer_allowed(uuid) from public, anon, authenticated;

-- Unchanged from 20261201100000_ai_calling.sql apart from the allowlist check.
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
    if not private.ai_dialer_allowed(v_id) then
      raise exception using errcode = 'CR422', message = 'AI calling is being tested and is not open for this person yet.';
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

-- Unchanged from 20261201130000_ai_calling_fixes.sql apart from the allowlist filter.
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
       and (s.ai_dialer_allowlist is null or d.profile_id = any(s.ai_dialer_allowlist))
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
