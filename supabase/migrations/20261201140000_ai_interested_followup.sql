-- An interested customer was promised the quote on WhatsApp and a call back (the agent's script
-- in src/lib/voice/map.ts), but FCS only created a follow-up for "call me back". Now an
-- ANSWERED_QUALIFIED AI call gives the lead's owner a follow-up due in 30 minutes, and the summary
-- note says what was promised. Otherwise unchanged from 20261201100000_ai_calling.sql.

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
    values (v_lead.id, v_owner, 'AI call summary: ' || p_call.summary
            || case when p_call.outcome = 'ANSWERED_QUALIFIED' then E'\n\nPromised on the call: our team sends the quote on WhatsApp and calls back.' else '' end);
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

  -- Interested: the agent promised the quote on WhatsApp and a call back, so the owner gets a task.
  if p_call.outcome = 'ANSWERED_QUALIFIED' and v_owner is not null
     and v_lead.phase = 'lead_desk' and not private.is_closed_stage(v_lead.stage) then
    insert into public.follow_ups (lead_id, assignee_id, created_by, due_at, purpose)
    values (v_lead.id, v_owner, v_owner, now() + interval '30 minutes',
            'Send the quote on WhatsApp and call back: the AI promised it on the call')
    returning id into v_fu;
    perform private.log_event(v_lead.id, 'follow_up_created', jsonb_build_object(
      'follow_up_id', v_fu, 'due_at', now() + interval '30 minutes',
      'purpose', 'Send the quote on WhatsApp and call back: the AI promised it on the call',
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
