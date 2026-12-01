-- AI calling (2026-12-01): an AI call counts as Interested (ANSWERED_QUALIFIED) only when the customer
-- shared at least one event detail; otherwise it is a call-back request. Unchanged from the live
-- definition apart from that check.

CREATE OR REPLACE FUNCTION public.ai_call_result(p_id uuid, p_token text, p_result jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
  -- "Interested" needs at least one event detail: a bare "no" or a failed extraction (which the
  -- backend reports as ANSWERED_QUALIFIED) became a WhatsApp-quote promise on 2026-12-01.
  if v_outcome = 'ANSWERED_QUALIFIED' and not exists (
       select 1 from jsonb_each(case when jsonb_typeof(p_result->'answers') = 'object' then p_result->'answers' else '{}'::jsonb end) a
        where a.key <> 'call_outcome' and a.value not in ('null'::jsonb, '""'::jsonb, '[]'::jsonb, '{}'::jsonb)) then
    v_outcome := 'CALLBACK_REQUESTED';
  end if;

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
end $function$;
