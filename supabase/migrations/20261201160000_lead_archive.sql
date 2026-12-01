-- Admin-only lead archive (2026-12-01). Archiving hides a lead from everyone: lists, search, the
-- lead page, follow-ups, history, reminders, AI calling, dashboard counts, reports and the
-- leaderboard. Nothing is deleted; the admin sees archived leads on Leads > Archived and can restore
-- them. Archived leads are read-only until restored.
--
-- Most hiding comes from row security: the leads policy and can_access_lead (which every
-- lead-linked table's policy and most write RPCs use) skip archived leads. Security-definer
-- functions bypass row security, so the ones that read leads for work queues or numbers filter
-- explicitly; they are otherwise unchanged from their live definitions.
-- Imports and sheet sync still match an archived lead as the existing record, so a re-imported
-- junk lead stays archived instead of coming back as new.

alter table public.leads
  add column archived_at timestamptz,
  add column archived_by uuid references public.profiles (id);
create index leads_archived_idx on public.leads (archived_at desc) where archived_at is not null;

drop policy "leads visible to managers or owner" on public.leads;
create policy "leads visible to managers or owner" on public.leads
  for select to authenticated using (
    archived_at is null
    and ((select private.is_manager_or_admin())
         or (owner_id = (select auth.uid()) and (select private.is_staff())))
  );

CREATE OR REPLACE FUNCTION private.can_access_lead(p_lead_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  select exists (
    select 1 from public.leads l
    where l.id = p_lead_id and l.archived_at is null
      and (private.is_manager_or_admin() or (l.owner_id = auth.uid() and private.is_staff()))
  )
$function$;

CREATE OR REPLACE FUNCTION private.lock_lead_for_write(p_lead_id uuid)
 RETURNS leads
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := private.require_staff();
  v_lead public.leads;
begin
  select * into v_lead from public.leads where id = p_lead_id for update;
  if not found or v_lead.archived_at is not null or (v_role = 'salesperson' and v_lead.owner_id is distinct from auth.uid()) then
    raise exception using errcode = 'CR404', message = 'Lead not found or you do not have access to it.';
  end if;
  return v_lead;
end $function$;

CREATE OR REPLACE FUNCTION public.ai_dispatch_claim()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
         and not l.ai_calls_paused and l.archived_at is null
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
end $function$;

CREATE OR REPLACE FUNCTION private.generate_follow_up_reminders()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_lead_minutes int;
  v_due int := 0;
  v_overdue int := 0;
  v_row record;
begin
  select reminder_lead_minutes into v_lead_minutes from public.business_settings where id = 1;
  v_lead_minutes := coalesce(v_lead_minutes, 15);

  -- Due soon: one reminder before the due time.
  for v_row in
    select f.id, f.lead_id, f.assignee_id, f.due_at, f.purpose, l.customer_name
    from public.follow_ups f
    join public.leads l on l.id = f.lead_id and l.archived_at is null
    join public.profiles p on p.id = f.assignee_id and p.is_active
    where f.status = 'pending' and f.reminder_sent_at is null
      and f.due_at >= now() and f.due_at <= now() + make_interval(mins => v_lead_minutes)
    for update of f skip locked
  loop
    perform private.notify(v_row.assignee_id, 'follow_up_due',
      'Follow-up due ' || to_char(v_row.due_at at time zone 'Asia/Kolkata', 'HH12:MI AM') || ': ' || v_row.customer_name,
      v_row.purpose, '/leads/' || v_row.lead_id, v_row.lead_id, v_row.id, null,
      'fu_due:' || v_row.id || ':' || extract(epoch from v_row.due_at)::bigint);
    update public.follow_ups set reminder_sent_at = now() where id = v_row.id;
    v_due := v_due + 1;
  end loop;

  -- Overdue: one notification once the due time has passed (badges persist until resolved).
  for v_row in
    select f.id, f.lead_id, f.assignee_id, f.due_at, f.purpose, l.customer_name
    from public.follow_ups f
    join public.leads l on l.id = f.lead_id and l.archived_at is null
    join public.profiles p on p.id = f.assignee_id and p.is_active
    where f.status = 'pending' and f.overdue_notified_at is null and f.due_at < now()
    for update of f skip locked
  loop
    perform private.notify(v_row.assignee_id, 'follow_up_overdue',
      'Overdue follow-up: ' || v_row.customer_name,
      v_row.purpose || ' — was due ' || private.ist_label(v_row.due_at),
      '/leads/' || v_row.lead_id, v_row.lead_id, v_row.id, null,
      'fu_overdue:' || v_row.id || ':' || extract(epoch from v_row.due_at)::bigint);
    update public.follow_ups
       set overdue_notified_at = now(), reminder_sent_at = coalesce(reminder_sent_at, now())
     where id = v_row.id;
    v_overdue := v_overdue + 1;
  end loop;

  return jsonb_build_object('due', v_due, 'overdue', v_overdue);
end $function$;

CREATE OR REPLACE FUNCTION public.assign_leads_round_robin(p_request_id uuid, p_lead_ids uuid[] DEFAULT NULL::uuid[], p_limit integer DEFAULT 500)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_replay jsonb := private.claim_request(p_request_id, 'assign_leads_round_robin');
  v_pipeline boolean := private.pipeline_on();
  v_lead public.leads;
  v_owner uuid;
  v_got jsonb := '{}'::jsonb;
  v_lost jsonb := '{}'::jsonb;
  v_key text;
  v_updated int := 0;
  v_nobody int := 0;
  v_actor_name text := private.staff_name(auth.uid());
  v_remaining int := 0;
  v_open text[] := array['new', 'contact_attempted', 'contacted', 'interested', 'qualified', 'quote_sent',
                         'negotiation', 'advance_pending'];
begin
  if v_replay is not null then return v_replay; end if;
  perform private.require_manager();
  if p_lead_ids is not null and coalesce(array_length(p_lead_ids, 1), 0) = 0 then
    raise exception using errcode = 'CR422', message = 'Select at least one lead.';
  end if;
  if coalesce(array_length(p_lead_ids, 1), 0) > 1000 then
    raise exception using errcode = 'CR422', message = 'Assign at most 1,000 leads at a time.';
  end if;
  if not v_pipeline and private.round_robin_peek() is null then
    raise exception using errcode = 'CR422', message = 'Nobody is in the round robin. Add salespeople, or include them on the Team page.';
  end if;

  for v_lead in
    select * from public.leads
     where archived_at is null and case when p_lead_ids is null then owner_id is null and stage = any (v_open) else id = any (p_lead_ids) end
     order by acquired_at, lead_number
     limit case when p_lead_ids is null then greatest(1, least(coalesce(p_limit, 500), 1000)) else 1000 end
     for update
  loop
    v_owner := case when v_pipeline then private.next_desk_owner(v_lead.phase) else private.next_round_robin_owner() end;
    if v_owner is null then
      v_nobody := v_nobody + 1;
      continue;
    end if;
    if v_owner is not distinct from v_lead.owner_id then
      continue;
    end if;
    perform private.assign_lead_core(v_lead, v_owner, 'Round robin');
    v_updated := v_updated + 1;
    v_key := v_owner::text;
    v_got := jsonb_set(v_got, array[v_key], to_jsonb(coalesce((v_got->>v_key)::int, 0) + 1));
    if v_lead.owner_id is not null and v_lead.owner_id <> auth.uid() then
      v_key := v_lead.owner_id::text;
      v_lost := jsonb_set(v_lost, array[v_key], to_jsonb(coalesce((v_lost->>v_key)::int, 0) + 1));
    end if;
  end loop;

  if v_pipeline and v_updated = 0 and v_nobody > 0 then
    raise exception using errcode = 'CR422', message = 'Nobody is on the desk these leads are at. Add people to desks on the Team page.';
  end if;

  for v_key in select jsonb_object_keys(v_got) loop
    if v_key::uuid <> auth.uid() then
      perform private.notify(v_key::uuid, 'lead_assigned',
        case when (v_got->>v_key)::int = 1 then '1 lead assigned to you' else (v_got->>v_key) || ' leads assigned to you' end,
        'Round robin by ' || coalesce(v_actor_name, 'a manager'), '/leads?view=recently_assigned');
    end if;
  end loop;
  for v_key in select jsonb_object_keys(v_lost) loop
    perform private.notify(v_key::uuid, 'lead_reassigned_away',
      case when (v_lost->>v_key)::int = 1 then '1 lead was reassigned' else (v_lost->>v_key) || ' leads were reassigned' end,
      'Reassigned round robin by ' || coalesce(v_actor_name, 'a manager'), null);
  end loop;

  if p_lead_ids is null then
    select count(*)::int into v_remaining from public.leads where archived_at is null and owner_id is null and stage = any (v_open);
  end if;
  perform private.audit('leads_round_robin', 'leads', null, jsonb_build_object('per_owner', v_got, 'updated', v_updated));

  return private.finish_request(p_request_id, jsonb_build_object(
    'updated', v_updated,
    'remaining', v_remaining,
    'skipped_no_one_on_desk', v_nobody,
    'per_owner', coalesce((
      select jsonb_agg(jsonb_build_object('id', k, 'name', private.staff_name(k::uuid), 'count', (v_got->>k)::int) order by private.staff_name(k::uuid))
        from jsonb_object_keys(v_got) k), '[]'::jsonb)));
end $function$;

CREATE OR REPLACE FUNCTION public.assign_leads(p_request_id uuid, p_lead_ids uuid[], p_owner_id uuid, p_reason text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_replay jsonb := private.claim_request(p_request_id, 'assign_leads');
  v_lead public.leads;
  v_moved int;
  v_count int := 0;
  v_unchanged int := 0;
  v_first uuid;
  v_first_name text;
  v_prev_counts jsonb := '{}'::jsonb;
  v_prev text;
  v_actor_name text := private.staff_name(auth.uid());
begin
  if v_replay is not null then return v_replay; end if;
  perform private.require_manager();
  if coalesce(array_length(p_lead_ids, 1), 0) = 0 then
    raise exception using errcode = 'CR422', message = 'Select at least one lead.';
  end if;
  if array_length(p_lead_ids, 1) > 1000 then
    raise exception using errcode = 'CR422', message = 'Assign at most 1,000 leads at a time.';
  end if;
  if p_owner_id is not null and not exists (select 1 from public.profiles where id = p_owner_id and is_active) then
    raise exception using errcode = 'CR422', message = 'The selected salesperson is not active.';
  end if;

  for v_lead in select * from public.leads where id = any (p_lead_ids) and archived_at is null order by id for update loop
    if v_lead.owner_id is not distinct from p_owner_id then
      v_unchanged := v_unchanged + 1;
      continue;
    end if;

    update public.leads
       set owner_id = p_owner_id,
           assigned_at = case when p_owner_id is null then null else now() end,
           version = version + 1
     where id = v_lead.id;

    -- Pending work moves with the lead; completed work keeps its original attribution.
    update public.follow_ups
       set assignee_id = p_owner_id, version = version + 1
     where lead_id = v_lead.id and status = 'pending';
    get diagnostics v_moved = row_count;

    insert into public.assignment_history
      (lead_id, previous_owner_id, new_owner_id, assigned_by, reason, transferred_follow_ups)
    values (v_lead.id, v_lead.owner_id, p_owner_id, auth.uid(), nullif(btrim(coalesce(p_reason, '')), ''), v_moved);

    perform private.log_event(v_lead.id, case when p_owner_id is null then 'unassigned' else 'assigned' end,
      jsonb_build_object(
        'from_owner_id', v_lead.owner_id, 'from_name', private.staff_name(v_lead.owner_id),
        'to_owner_id', p_owner_id, 'to_name', private.staff_name(p_owner_id),
        'reason', nullif(btrim(coalesce(p_reason, '')), ''), 'transferred_follow_ups', v_moved));

    if v_lead.owner_id is not null and v_lead.owner_id <> auth.uid() then
      v_prev := v_lead.owner_id::text;
      v_prev_counts := jsonb_set(v_prev_counts, array[v_prev], to_jsonb(coalesce((v_prev_counts->>v_prev)::int, 0) + 1));
    end if;

    v_count := v_count + 1;
    if v_first is null then
      v_first := v_lead.id;
      v_first_name := v_lead.customer_name;
    end if;
  end loop;

  if p_owner_id is not null and v_count > 0 and p_owner_id <> auth.uid() then
    if v_count = 1 then
      perform private.notify(p_owner_id, 'lead_assigned', 'New lead assigned: ' || v_first_name,
        'Assigned by ' || coalesce(v_actor_name, 'a manager'), '/leads/' || v_first, v_first);
    else
      perform private.notify(p_owner_id, 'lead_assigned', v_count || ' leads assigned to you',
        'Assigned by ' || coalesce(v_actor_name, 'a manager'), '/leads?view=recently_assigned');
    end if;
  end if;

  for v_prev in select jsonb_object_keys(v_prev_counts) loop
    perform private.notify(v_prev::uuid, 'lead_reassigned_away',
      case when (v_prev_counts->>v_prev)::int = 1 then '1 lead was reassigned'
           else (v_prev_counts->>v_prev) || ' leads were reassigned' end,
      'Reassigned by ' || coalesce(v_actor_name, 'a manager') ||
        coalesce(' to ' || private.staff_name(p_owner_id), ' to the unassigned queue'),
      null);
  end loop;

  return private.finish_request(p_request_id,
    jsonb_build_object('updated', v_count, 'unchanged', v_unchanged,
                       'not_found', array_length(p_lead_ids, 1) - v_count - v_unchanged));
end $function$;

-- Reports and leaderboard: archived leads and everything on them no longer count.
CREATE OR REPLACE FUNCTION public.leaderboard(p_day text, p_desk text DEFAULT NULL::text, p_query text DEFAULT NULL::text, p_limit integer DEFAULT 10, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := private.require_staff();
  v_from timestamptz := private.ist_day_start(p_day);
  v_to timestamptz := private.ist_day_end(p_day);
  v_limit int := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_offset int := greatest(coalesce(p_offset, 0), 0);
  v_q text := nullif(lower(btrim(regexp_replace(left(coalesce(p_query, ''), 100), '\s+', ' ', 'g'))), '');
  v_result jsonb;
begin
  if v_from is null or v_to is null or v_to <= v_from then
    raise exception using errcode = 'CR422', message = 'Choose a day.';
  end if;

  with
  w as (select 1 as call, 2 as connected, 2 as follow_up, 5 as pushed, 5 as quote, 20 as booking),
  people as (
    select id, full_name, desk from public.profiles
     where role = 'salesperson' and is_active and (p_desk is null or desk = p_desk)
  ),
  calls as (
    select caller_id person, count(*) calls, count(*) filter (where outcome = 'connected') connected
      from (select * from public.call_logs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) call_logs where called_at >= v_from and called_at < v_to group by 1
  ),
  fups as (
    select completed_by person, count(*) n
      from (select * from public.follow_ups c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) follow_ups
     where status = 'completed' and completed_at >= v_from and completed_at < v_to group by 1
  ),
  pushes as (
    select from_owner_id person, count(distinct lead_id) n
      from (select * from public.lead_handoffs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_handoffs
     where created_at >= v_from and created_at < v_to
       and private.phase_rank(to_phase) > private.phase_rank(from_phase)
     group by 1
  ),
  stages as (
    select actor_id person,
           count(distinct lead_id) filter (where payload->>'to' = 'quote_sent') quotes,
           count(distinct lead_id) filter (where payload->>'to' = 'booked') bookings
      from (select * from public.lead_events c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_events
     where event_type = 'stage_changed' and created_at >= v_from and created_at < v_to
       and payload->>'to' in ('quote_sent', 'booked')
     group by 1
  ),
  scored as (
    select p.id, p.full_name, p.desk,
           coalesce(c.calls, 0) calls, coalesce(c.connected, 0) connected, coalesce(f.n, 0) follow_ups,
           coalesce(h.n, 0) pushed, coalesce(s.quotes, 0) quotes, coalesce(s.bookings, 0) bookings
      from people p
      left join calls c on c.person = p.id
      left join fups f on f.person = p.id
      left join pushes h on h.person = p.id
      left join stages s on s.person = p.id
  ),
  pts as (
    select sc.*,
           sc.calls * w.call + sc.connected * w.connected + sc.follow_ups * w.follow_up
             + sc.pushed * w.pushed + sc.quotes * w.quote + sc.bookings * w.booking as points
      from scored sc cross join w
  ),
  ranked as (
    select pts.*, rank() over (order by points desc) rnk,
           row_number() over (order by points desc, full_name, id) pos
      from pts
  ),
  rows as (
    select r.id, r.pos, r.full_name,
           jsonb_build_object('rank', r.rnk, 'person_id', r.id, 'name', r.full_name, 'desk', r.desk, 'points', r.points,
                              'calls', r.calls, 'connected', r.connected, 'follow_ups', r.follow_ups,
                              'pushed', r.pushed, 'quotes', r.quotes, 'bookings', r.bookings) j
      from ranked r
  ),
  matched as (
    select j, row_number() over (order by pos) mpos
      from rows where v_q is null or strpos(lower(full_name), v_q) > 0
  )
  select jsonb_build_object(
           'points', (select to_jsonb(w) from w),
           'desks', coalesce((select jsonb_agg(jsonb_build_object('desk', desk, 'people', n) order by desk)
                                from (select desk, count(*) n from public.profiles
                                       where role = 'salesperson' and is_active and desk is not null group by desk) d), '[]'::jsonb),
           'people', (select count(*) from rows),
           'matches', (select count(*) from matched),
           'me', (select j from rows where id = auth.uid()),
           'rows', coalesce((select jsonb_agg(j order by mpos) from matched
                              where mpos > v_offset and mpos <= v_offset + v_limit), '[]'::jsonb))
    into v_result;

  return v_result;
end $function$;

CREATE OR REPLACE FUNCTION public.loss_reasons_page(p_from text, p_to text, p_desk text DEFAULT NULL::text, p_query text DEFAULT NULL::text, p_limit integer DEFAULT 10, p_offset integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := private.require_staff();
  v_person uuid := case when v_role in ('admin', 'manager') then null else auth.uid() end;
  v_from timestamptz := private.ist_day_start(p_from);
  v_to timestamptz := private.ist_day_end(p_to);
  v_limit int := least(greatest(coalesce(p_limit, 10), 1), 50);
  v_offset int := greatest(coalesce(p_offset, 0), 0);
  v_q text := nullif(btrim(regexp_replace(lower(left(coalesce(p_query, ''), 100)), '\s+', ' ', 'g'), ' .,;:!-'), '');
  v_result jsonb;
begin
  if v_from is null or v_to is null or v_to <= v_from then
    raise exception using errcode = 'CR422', message = 'Choose a date range.';
  end if;
  if v_to - v_from > interval '400 days' then
    raise exception using errcode = 'CR422', message = 'Choose a range of at most 400 days.';
  end if;

  with
  ev as (
    select e.payload->>'phase' desk, e.lead_id,
           coalesce(nullif(btrim(e.payload->>'reason'), ''), 'No reason') raw
      from (select * from public.lead_events c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) e
     where e.event_type = 'stage_changed' and e.payload->>'to' in ('lost', 'unqualified')
       and e.payload ? 'phase' and e.created_at >= v_from and e.created_at < v_to
       and (v_person is null or e.actor_id = v_person)
       and (p_desk is null or e.payload->>'phase' = p_desk)
  ),
  keyed as (
    select desk, lead_id, raw,
           coalesce(nullif(btrim(regexp_replace(lower(raw), '\s+', ' ', 'g'), ' .,;:!-'), ''), 'no reason') k
      from ev
  ),
  grouped as (
    select desk, k, mode() within group (order by raw) label, count(distinct lead_id) n
      from keyed group by desk, k
  ),
  totals as (
    select t.desk, t.lost, r.reasons
      from (select desk, count(distinct lead_id) lost from keyed group by desk) t
      join (select desk, count(*) reasons from grouped group by desk) r using (desk)
  ),
  matched as (
    select desk, label, n,
           row_number() over (partition by desk order by n desc, label) rn,
           count(*) over (partition by desk) matches
      from grouped
     where v_q is null or strpos(k, v_q) > 0
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'desk', t.desk,
           'lost', t.lost,
           'reasons', t.reasons,
           'matches', coalesce((select max(m.matches) from matched m where m.desk = t.desk), 0),
           'rows', coalesce((select jsonb_agg(jsonb_build_object('reason', m.label, 'leads', m.n) order by m.rn)
                               from matched m
                              where m.desk = t.desk and m.rn > v_offset and m.rn <= v_offset + v_limit), '[]'::jsonb)
         ) order by t.desk), '[]'::jsonb)
    into v_result
    from totals t;

  return v_result;
end $function$;

CREATE OR REPLACE FUNCTION public.pipeline_kpis(p_from text, p_to text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  v_role text := private.require_staff();
  v_person uuid := case when v_role in ('admin', 'manager') then null else auth.uid() end;
  v_from timestamptz := private.ist_day_start(p_from);
  v_to timestamptz := private.ist_day_end(p_to);
  v_sla int := coalesce((select first_call_sla_minutes from public.business_settings where id = 1), 15);
  v_flows jsonb;
  v_result jsonb;
begin
  if v_from is null or v_to is null or v_to <= v_from then
    raise exception using errcode = 'CR422', message = 'Choose a date range.';
  end if;
  if v_to - v_from > interval '400 days' then
    raise exception using errcode = 'CR422', message = 'Choose a range of at most 400 days.';
  end if;

  with
  h as (select * from (select * from public.lead_handoffs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_handoffs where created_at >= v_from and created_at < v_to),
  created as (
    select l.id, l.first_call_logged_at, fa.new_owner_id as first_owner,
           coalesce(fa.created_at, l.created_at) as first_assigned_at
      from (select * from public.leads where archived_at is null) l
      left join lateral (
        select ah.new_owner_id, ah.created_at from (select * from public.assignment_history c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) ah
         where ah.lead_id = l.id and ah.new_owner_id is not null
         order by ah.created_at, ah.id limit 1) fa on true
     where l.created_at >= v_from and l.created_at < v_to
  ),
  lost as (
    select e.lead_id, e.actor_id, e.payload->>'phase' as phase
      from (select * from public.lead_events c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) e
     where e.event_type = 'stage_changed' and e.payload->>'to' in ('lost', 'unqualified')
       and e.payload ? 'phase' and e.created_at >= v_from and e.created_at < v_to
  ),
  in_ops as (select distinct lead_id from (select * from public.lead_handoffs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_handoffs where to_phase = 'operations'),
  facts as (
    select first_owner as person, 'lead_desk'::text as desk, 'received'::text as metric, id as lead_id from created
    union all select first_owner, 'lead_desk', 'attended', id from created where first_call_logged_at is not null
    union all select first_owner, 'lead_desk', 'within_sla', id from created
      where first_call_logged_at <= first_assigned_at + make_interval(mins => v_sla)
    union all select to_owner_id, to_phase, 'received', lead_id from h
    union all select from_owner_id, from_phase, 'pushed', lead_id from h
      where private.phase_rank(to_phase) > private.phase_rank(from_phase)
    union all select actor_id, phase, 'lost', lead_id from lost
    union all select h.to_owner_id, 'operations', 'acknowledged', h.lead_id
      from h join (select * from public.leads where archived_at is null) l on l.id = h.lead_id
     where h.to_phase = 'operations' and l.handover_acknowledged_at is not null
    union all select h.to_owner_id, 'operations', 'chef_assigned', h.lead_id
      from h join (select * from public.leads where archived_at is null) l on l.id = h.lead_id
     where h.to_phase = 'operations' and l.chef_name is not null
    union all select l.owner_id, 'operations', 'completed', l.id from (select * from public.leads where archived_at is null) l
     where l.event_completed_at >= v_from and l.event_completed_at < v_to
    union all select l.owner_id, l.phase, 'open', l.id from (select * from public.leads where archived_at is null) l
     where l.stage not in ('booked', 'lost', 'unqualified')
    union all select l.owner_id, 'operations', 'open', l.id from (select * from public.leads where archived_at is null) l
     where l.stage = 'booked' and l.event_completed_at is null and l.id in (select lead_id from in_ops)
  ),
  mine as (select * from facts where v_person is null or person = v_person)
  select jsonb_build_object(
    'desks', coalesce((select jsonb_agg(jsonb_build_object('desk', desk, 'metric', metric, 'leads', n))
                         from (select desk, metric, count(distinct lead_id) n from mine group by desk, metric) d), '[]'),
    'people', coalesce((select jsonb_agg(jsonb_build_object('person_id', person, 'desk', desk, 'metric', metric, 'leads', n))
                          from (select person, desk, metric, count(distinct lead_id) n from mine
                                 where person is not null group by person, desk, metric) p), '[]'),
    'loss_reasons', coalesce((select jsonb_agg(jsonb_build_object('desk', desk, 'reason', reason, 'leads', n) order by n desc)
                          from (select e.payload->>'phase' desk, coalesce(e.payload->>'reason', '') reason, count(distinct e.lead_id) n
                                  from (select * from public.lead_events c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) e
                                 where e.event_type = 'stage_changed' and e.payload->>'to' in ('lost', 'unqualified')
                                   and e.payload ? 'phase' and e.created_at >= v_from and e.created_at < v_to
                                   and (v_person is null or e.actor_id = v_person)
                                 group by 1, 2) r), '[]')
  ) into v_flows;

  select v_flows || jsonb_build_object(
    'calls', (select jsonb_build_object(
                'attempted', count(*), 'connected', count(*) filter (where outcome = 'connected'),
                'leads', count(distinct lead_id))
                from (select * from public.call_logs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) call_logs
               where called_at >= v_from and called_at < v_to and (v_person is null or caller_id = v_person)),
    'quotes', (select jsonb_build_object('sent', count(*), 'value', coalesce(sum(l.quoted_amount_inr), 0))
                 from (select * from public.leads where archived_at is null) l
                where exists (select 1 from (select * from public.lead_events c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) e
                               where e.lead_id = l.id and e.event_type = 'stage_changed' and e.payload->>'to' = 'quote_sent'
                                 and e.created_at >= v_from and e.created_at < v_to
                                 and (v_person is null or e.actor_id = v_person))),
    'follow_ups', jsonb_build_object(
       'due', (select count(*) from (select * from public.follow_ups c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) follow_ups where due_at >= v_from and due_at < v_to and status <> 'cancelled'
                 and (v_person is null or assignee_id = v_person)),
       'completed', (select count(*) from (select * from public.follow_ups c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) follow_ups where status = 'completed' and completed_at >= v_from
                       and completed_at < v_to and (v_person is null or completed_by = v_person)),
       'overdue_now', (select count(*) from (select * from public.follow_ups c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) follow_ups where status = 'pending' and due_at < now()
                         and (v_person is null or assignee_id = v_person))),
    'bookings', (select jsonb_build_object(
                   'count', count(*), 'gross', coalesce(sum(l.booking_value_inr), 0),
                   'by_service', coalesce((select jsonb_agg(jsonb_build_object('service', s, 'count', c, 'gross', g))
                     from (select coalesce(l2.service_type, '') s, count(*) c, coalesce(sum(l2.booking_value_inr), 0) g
                             from (select distinct lead_id, from_owner_id from (select * from public.lead_handoffs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_handoffs
                                    where to_phase = 'operations' and created_at >= v_from and created_at < v_to
                                      and (v_person is null or from_owner_id = v_person)) b2
                             join (select * from public.leads where archived_at is null) l2 on l2.id = b2.lead_id group by 1) x), '[]'))
                   from (select distinct lead_id from (select * from public.lead_handoffs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_handoffs
                          where to_phase = 'operations' and created_at >= v_from and created_at < v_to
                            and (v_person is null or from_owner_id = v_person)) b
                   join (select * from public.leads where archived_at is null) l on l.id = b.lead_id),
    'payments', (select jsonb_build_object(
                   'advance', coalesce(sum(amount_inr) filter (where kind = 'advance'), 0),
                   'balance', coalesce(sum(amount_inr) filter (where kind = 'balance'), 0),
                   'refund', coalesce(sum(amount_inr) filter (where kind = 'refund'), 0))
                   from public.lead_payments
                  where paid_on >= p_from::date and paid_on <= p_to::date
                    and (v_person is null or recorded_by = v_person)),
    'realized', (select coalesce(sum(booking_value_inr), 0) from (select * from public.leads where archived_at is null) leads
                  where event_completed_at >= v_from and event_completed_at < v_to
                    and (v_person is null or owner_id = v_person)),
    'outstanding', (select coalesce(sum(greatest(l.booking_value_inr - private.lead_paid_total(l.id), 0)), 0)
                      from (select * from public.leads where archived_at is null) l
                     where l.stage = 'booked' and l.booking_value_inr is not null
                       and exists (select 1 from public.lead_payments p where p.lead_id = l.id)
                       and (v_person is null or l.owner_id = v_person)),
    'hygiene', jsonb_build_object(
       'no_next_action', (select count(*) from (select * from public.leads where archived_at is null) leads where stage not in ('booked', 'lost', 'unqualified')
                            and next_follow_up_at is null and (v_person is null or owner_id = v_person)),
       'unassigned', (select count(*) from (select * from public.leads where archived_at is null) leads where stage not in ('booked', 'lost', 'unqualified')
                        and owner_id is null and v_person is null),
       'sla_breaches', (select count(*) from (select * from public.leads where archived_at is null) leads where stage not in ('booked', 'lost', 'unqualified')
                          and phase = 'lead_desk' and first_call_logged_at is null and owner_id is not null
                          and coalesce(assigned_at, created_at) < now() - make_interval(mins => v_sla)
                          and (v_person is null or owner_id = v_person)),
       'awaiting_handover', (select count(*) from (select * from public.leads where archived_at is null) l where l.stage = 'booked'
                               and l.handover_acknowledged_at is null and l.id in (select lead_id from (select * from public.lead_handoffs c where not exists (select 1 from public.leads a where a.id = c.lead_id and a.archived_at is not null)) lead_handoffs where to_phase = 'operations')
                               and (v_person is null or l.owner_id = v_person))),
    'sla_minutes', v_sla,
    'scope', case when v_person is null then 'team' else 'me' end,
    'generated_at', now()
  ) into v_result;
  return v_result;
end $function$;

-- Admin: archive leads (one or many).
create or replace function public.archive_leads(p_lead_ids uuid[], p_reason text default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := nullif(btrim(left(coalesce(p_reason, ''), 300)), '');
  v_id uuid;
  v_n int := 0;
begin
  perform private.require_admin();
  if coalesce(cardinality(p_lead_ids), 0) = 0 then
    raise exception using errcode = 'CR422', message = 'Choose at least one lead.';
  end if;
  if cardinality(p_lead_ids) > 1000 then
    raise exception using errcode = 'CR422', message = 'Archive at most 1,000 leads at a time.';
  end if;
  for v_id in
    update public.leads set archived_at = now(), archived_by = auth.uid(), updated_at = now()
     where id = any (p_lead_ids) and archived_at is null
    returning id
  loop
    perform private.log_event(v_id, 'lead_archived', jsonb_build_object('reason', v_reason));
    v_n := v_n + 1;
  end loop;
  perform private.audit('leads_archived', 'lead', null, jsonb_build_object('count', v_n, 'ids', to_jsonb(p_lead_ids), 'reason', v_reason));
  return jsonb_build_object('archived', v_n);
end $$;

-- Admin: bring an archived lead back exactly as it was.
create or replace function public.restore_lead(p_lead_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  perform private.require_admin();
  update public.leads set archived_at = null, archived_by = null, updated_at = now()
   where id = p_lead_id and archived_at is not null;
  if not found then
    raise exception using errcode = 'CR404', message = 'This lead is not archived.';
  end if;
  perform private.log_event(p_lead_id, 'lead_restored', '{}'::jsonb);
  perform private.audit('lead_restored', 'lead', p_lead_id::text, '{}'::jsonb);
  return jsonb_build_object('restored', true);
end $$;

-- Admin: the archived leads, newest first, with an optional name/phone/lead number search.
create or replace function public.archived_leads(p_query text default null, p_limit int default 50, p_offset int default 0) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_q text := nullif(lower(btrim(left(coalesce(p_query, ''), 100))), '');
  v_digits text := nullif(regexp_replace(coalesce(p_query, ''), '\D', '', 'g'), '');
  v_limit int := least(greatest(coalesce(p_limit, 50), 1), 200);
  v_offset int := greatest(coalesce(p_offset, 0), 0);
begin
  perform private.require_admin();
  return (
    with m as (
      select l.* from public.leads l
       where l.archived_at is not null
         and (v_q is null or strpos(lower(l.customer_name), v_q) > 0
              or (v_digits is not null and (strpos(l.phone_e164, v_digits) > 0 or l.lead_number::text = v_digits)))
    )
    select jsonb_build_object(
      'total', (select count(*) from m),
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object(
                 'id', x.id, 'lead_number', x.lead_number, 'customer_name', x.customer_name, 'phone_e164', x.phone_e164,
                 'stage', x.stage, 'owner_name', o.full_name, 'archived_at', x.archived_at, 'archived_by_name', b.full_name,
                 'reason', (select e.payload->>'reason' from public.lead_events e
                             where e.lead_id = x.id and e.event_type = 'lead_archived' order by e.created_at desc limit 1))
               order by x.archived_at desc, x.lead_number desc)
          from (select * from m order by archived_at desc, lead_number desc limit v_limit offset v_offset) x
          left join public.profiles o on o.id = x.owner_id
          left join public.profiles b on b.id = x.archived_by), '[]'::jsonb))
  );
end $$;

revoke all on function public.archive_leads(uuid[], text) from public, anon;
revoke all on function public.restore_lead(uuid) from public, anon;
revoke all on function public.archived_leads(text, int, int) from public, anon;
grant execute on function public.archive_leads(uuid[], text) to authenticated;
grant execute on function public.restore_lead(uuid) to authenticated;
grant execute on function public.archived_leads(text, int, int) to authenticated;
