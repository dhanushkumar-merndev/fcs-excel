-- Leaderboard desk tabs: leaderboard() gains p_desk (rank one BDE desk on its own) and returns
-- the head count per desk. Replaces the 4-argument version from 20261122110000_leaderboard.sql;
-- a new argument means a new signature, so the old one is dropped rather than overloaded
-- (PostgREST can't choose between overloads that differ only by an optional argument).
-- Only the function changes; no data is touched.

drop function if exists public.leaderboard(text, text, int, int);

-- Daily sales leaderboard: points per active salesperson for one IST day.
--
-- Points (change them here; the page reads them from the response, so its legend follows):
--   call logged 1 · connected call +2 · follow-up completed 2 · lead pushed to the next desk 5
--   · quotation sent 5 · booking confirmed 20
-- Every active salesperson is ranked (ties share a rank), so a zero day still shows a place.
-- p_desk ranks one BDE desk on its own (BDE 1 earns from calls, BDE 3 from bookings, so desks are
-- fairer compared within themselves); 'desks' gives the head count per desk for the tabs.
-- Any signed-in staff member can read it: it exposes names, desks and activity counts only.
-- Paged and searchable by name; ranks are always the overall ranks, not ranks within the search.

create or replace function public.leaderboard(
  p_day text,
  p_desk text default null,
  p_query text default null,
  p_limit int default 10,
  p_offset int default 0
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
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
      from public.call_logs where called_at >= v_from and called_at < v_to group by 1
  ),
  fups as (
    select completed_by person, count(*) n
      from public.follow_ups
     where status = 'completed' and completed_at >= v_from and completed_at < v_to group by 1
  ),
  pushes as (
    select from_owner_id person, count(distinct lead_id) n
      from public.lead_handoffs
     where created_at >= v_from and created_at < v_to
       and private.phase_rank(to_phase) > private.phase_rank(from_phase)
     group by 1
  ),
  stages as (
    select actor_id person,
           count(distinct lead_id) filter (where payload->>'to' = 'quote_sent') quotes,
           count(distinct lead_id) filter (where payload->>'to' = 'booked') bookings
      from public.lead_events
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
end $$;

revoke all on function public.leaderboard(text, text, text, int, int) from public, anon;
grant execute on function public.leaderboard(text, text, text, int, int) to authenticated;
