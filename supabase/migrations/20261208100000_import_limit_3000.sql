-- Raise the per-import row limit from 1,000 to 3,000.
-- Bodies are unchanged from 20261030100000_round_robin.sql / 20261019100000_sheet_sync.sql except the limit.

-- The column check on import_batches.total_rows (auto-named) capped it at 1,000.
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
     where conrelid = 'public.import_batches'::regclass and contype = 'c'
       and pg_get_constraintdef(oid) ilike '%total_rows%'
  loop
    execute format('alter table public.import_batches drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.import_batches
  add constraint import_batches_total_rows_check check (total_rows between 0 and 3000);

create or replace function private.import_create_batch_core(p_actor uuid, p_origin text, p_client_token uuid, p_meta jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_batch public.import_batches;
  v_owner uuid := nullif(p_meta->>'default_owner_id', '')::uuid;
  v_total int := coalesce((p_meta->>'total_rows')::int, 0);
begin
  if v_total < 1 then
    raise exception using errcode = 'CR422', message = 'The file has no data rows to import.';
  end if;
  if v_total > 3000 then
    raise exception using errcode = 'CR422',
      message = format('This file has %s data rows. The limit is 3,000 per import — split the file and import each part.', v_total);
  end if;
  if v_owner is not null and not exists (select 1 from public.profiles where id = v_owner and is_active) then
    raise exception using errcode = 'CR422', message = 'The selected owner is not active.';
  end if;

  insert into public.import_batches (
    client_token, file_name, file_size, file_sha256, sheet_name, column_mapping,
    event_year_choice, default_owner_id, uploaded_by, total_rows, origin, assign_round_robin
  ) values (
    p_client_token, left(coalesce(p_meta->>'file_name', 'upload'), 255), (p_meta->>'file_size')::bigint,
    p_meta->>'file_sha256', p_meta->>'sheet_name', coalesce(p_meta->'column_mapping', '{}'::jsonb),
    p_meta->'event_year_choice', v_owner, p_actor, v_total, p_origin,
    v_owner is null and coalesce(p_meta->>'assign', '') = 'round_robin'
  )
  on conflict (client_token) do nothing
  returning * into v_batch;

  if v_batch.id is null then
    select * into v_batch from public.import_batches where client_token = p_client_token;
    return to_jsonb(v_batch) || jsonb_build_object('existing', true);
  end if;
  return to_jsonb(v_batch) || jsonb_build_object('existing', false);
end $$;

create or replace function private.import_stage_rows_core(p_batch_id uuid, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_batch public.import_batches;
  v_staged int;
begin
  select * into v_batch from public.import_batches where id = p_batch_id for update;
  if not found then
    raise exception using errcode = 'CR404', message = 'Import not found.';
  end if;
  if v_batch.status <> 'staging' then
    -- Already fully staged (e.g. a retried request): report current state.
    return jsonb_build_object('staged', v_batch.staged_rows, 'total', v_batch.total_rows, 'status', v_batch.status);
  end if;

  insert into public.import_rows (batch_id, row_number, raw, normalized, issues, warnings, decision, status, skip_reason)
  select p_batch_id, (r->>'row_number')::int, r->'raw', r->'normalized',
         coalesce(r->'issues', '[]'::jsonb), coalesce(r->'warnings', '[]'::jsonb),
         coalesce(r->>'decision', 'import'), coalesce(r->>'status', 'pending'), r->>'skip_reason'
  from jsonb_array_elements(p_rows) r
  where coalesce(r->>'status', 'pending') in ('pending', 'invalid', 'skipped')
  on conflict (batch_id, row_number) do nothing;

  select count(*) into v_staged from public.import_rows where batch_id = p_batch_id;
  if v_staged > 3000 or v_staged > v_batch.total_rows then
    raise exception using errcode = 'CR422', message = 'More rows were sent than the import declared (limit 3,000).';
  end if;

  update public.import_batches
     set staged_rows = v_staged,
         status = case when v_staged = total_rows then 'ready' else 'staging' end,
         warning_count = (select count(*) from public.import_rows
                          where batch_id = p_batch_id and jsonb_array_length(warnings) > 0),
         last_heartbeat_at = now()
   where id = p_batch_id
  returning * into v_batch;
  return jsonb_build_object('staged', v_batch.staged_rows, 'total', v_batch.total_rows, 'status', v_batch.status);
end $$;
