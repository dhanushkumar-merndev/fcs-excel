-- "Why leads were lost", one page at a time.
--
-- pipeline_kpis returns every free-text loss reason in the range (hundreds of rows). The Targets
-- page only shows the top few per desk, so this returns a page per desk instead, with:
--   * spellings merged: lower-cased, whitespace collapsed, edge punctuation trimmed, so
--     "NOT ANSWERING", "Not answering." and "not  answering" count as one reason (labelled with
--     the spelling used most);
--   * an optional search over the merged reason text;
--   * per-desk totals so the page can say "212 lost · 140 reasons" and "N left".
-- Same scope as pipeline_kpis: managers and admins see everyone, salespeople see their own.
-- Keep the normalisation in step with src/lib/domain/loss-reasons.ts (the fallback).

create or replace function public.loss_reasons_page(
  p_from text,
  p_to text,
  p_desk text default null,
  p_query text default null,
  p_limit int default 10,
  p_offset int default 0
) returns jsonb language plpgsql stable security definer set search_path = '' as $$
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
      from public.lead_events e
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
end $$;

revoke all on function public.loss_reasons_page(text, text, text, text, int, int) from public, anon;
grant execute on function public.loss_reasons_page(text, text, text, text, int, int) to authenticated;
