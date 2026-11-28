begin;

-- Batch triggers defer hints only while the private batch function is running.
-- Audience, mailbox, and publication positions are still written for every item.
--
-- The deferral flag is a relation in the caller's temp schema, not a custom
-- parameter: hosted postgres is not a superuser, and a dotted SET clause on a
-- function definition is validated at DDL time and refused with SQLSTATE 42501,
-- which is exactly how this migration failed in production. A temp relation
-- needs no privilege beyond the session that created it, and the batch drops it
-- before returning so single SEND in the same transaction keeps its own wakes.
create or replace function public.findback_chat_batch_wakes_deferred() returns boolean
language sql stable set search_path=pg_catalog,pg_temp as $$
 select exists(select 1 from pg_catalog.pg_class
  where relnamespace=pg_catalog.pg_my_temp_schema() and relname='norfold_chat_batch_wakes')
$$;

create or replace function public.findback_chat_wake_message_audience() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare v_conversation text; v_message text;
begin
 if public.findback_chat_batch_wakes_deferred() then return null; end if;
 select m.conversation_id,m.id into v_conversation,v_message
  from public.chat_messages m where m.id=new.message_id;
 perform public.findback_chat_wake_internal_targeted(new.user_id,v_conversation,v_message);
 return null;
end $$;

create or replace function public.findback_enqueue_chat_external_wake() returns trigger
language plpgsql volatile security definer set search_path=public,pg_temp as $$
begin
 if public.findback_chat_batch_wakes_deferred() then return null; end if;
 perform public.findback_chat_enqueue_external_wake_internal(new.message_id,new.user_id);
 return null;
end $$;

create or replace function public.findback_chat_wake_member() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare v_peer text;
begin
 -- SEND can only publish member changes for the author and admitted peer.
 -- Both are covered by the batch's audience hint for the triggering message.
 if public.findback_chat_batch_wakes_deferred() then return null; end if;
 if tg_op='INSERT' then
  perform public.findback_chat_wake_internal(new.user_id);
  return null;
 end if;
 if new.mode is distinct from old.mode or new.request_direction is distinct from old.request_direction
  or new.request_epoch is distinct from old.request_epoch or new.hidden is distinct from old.hidden
  or new.declined is distinct from old.declined or new.revision is distinct from old.revision then
  perform public.findback_chat_wake_internal(new.user_id);
 end if;
 if new.read_context is distinct from old.read_context or new.read_through is distinct from old.read_through then
  select case when c.user_a=new.user_id then c.user_b else c.user_a end into v_peer
   from public.chat_conversations c where c.id=new.conversation_id and new.user_id in(c.user_a,c.user_b);
  perform public.findback_chat_wake_internal(v_peer);
 end if;
 return null;
end $$;

-- Single SEND and SEND_BATCH share payload identity, admission, and insertion.
-- Only the private batch coordinator can supply an already-locked row and gate.
create or replace function public.findback_chat_send_item_internal(
 p_conversation_id text, p_body text, p_client_message_id text, p_message_type text,
 p_expected_epoch text, p_context jsonb, p_locked public.chat_conversations, p_batch_gate text, p_actor text
) returns text language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_uid text:=p_actor; c public.chat_conversations%rowtype; m public.chat_messages%rowtype;
 v_digest text; v_first boolean; v_epoch text; v_blocked boolean; v_peer text;
 v_report text; v_lat double precision; v_lng double precision; v_accuracy double precision;
 v_reply text; v_identity text; v_client timestamptz;
begin
 if p_locked.id is null and v_uid is null then raise exception 'Not authenticated' using errcode='28000'; end if;
 if p_message_type is null or p_message_type not in ('TEXT','MEDIA','LOCATION','VOICE') then
  raise exception 'Invalid message type' using errcode='22023'; end if;
 if p_client_message_id is null
  or p_client_message_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
  raise exception 'Invalid message' using errcode='22023'; end if;
 p_body:=coalesce(p_body,'');
 if length(p_body)>100000 or (p_message_type='TEXT' and btrim(p_body)='') then
  raise exception 'Invalid message' using errcode='22023'; end if;
 if p_context is null or jsonb_typeof(p_context)<>'object' then
  raise exception 'Invalid message' using errcode='22023'; end if;
 v_report:=nullif(p_context->>'reportId','');
 v_reply:=nullif(p_context->>'replyToId','');
 if p_context->>'createdAt' ~ '^[0-9]{1,15}$' then
  v_client:=to_timestamp((p_context->>'createdAt')::bigint/1000.0);
  if v_client < clock_timestamp() - interval '7 days'
   or v_client > clock_timestamp() + interval '60 seconds' then
   v_client:=null; end if;
 end if;
 if v_report is not null and p_message_type<>'TEXT' then
  raise exception 'Invalid message' using errcode='22023'; end if;
 if p_message_type='LOCATION' then
  if jsonb_typeof(p_context->'location') is distinct from 'object' then
   raise exception 'Location required' using errcode='22023'; end if;
  v_lat:=(p_context->'location'->>'lat')::double precision;
  v_lng:=(p_context->'location'->>'lng')::double precision;
  v_accuracy:=(p_context->'location'->>'accuracy')::double precision;
  if v_lat is null or v_lng is null or v_lat not between -90 and 90 or v_lng not between -180 and 180
   or v_accuracy<=0 or v_accuracy>100000 then
   raise exception 'Location required' using errcode='22023'; end if;
 elsif jsonb_typeof(p_context->'location') is not null then
  raise exception 'Invalid message' using errcode='22023'; end if;
 if p_locked.id is null then
  select * into c from public.chat_conversations where id=p_conversation_id and v_uid in(user_a,user_b) for update;
  if not found then raise exception 'Conversation unavailable' using errcode='42501'; end if;
 else
  c:=p_locked;
 end if;
 if v_reply is not null and not exists(select 1 from public.chat_messages t
  where t.id=v_reply and t.conversation_id=c.id) then
  raise exception 'Invalid reply target' using errcode='22023'; end if;
 v_digest:=encode(sha256(convert_to(p_body,'UTF8')),'hex');
 v_identity:=public.findback_chat_payload_identity(p_body,p_message_type,v_report,v_lat,v_lng,v_accuracy);
 select * into m from public.chat_messages where id=p_client_message_id;
 if found then
  -- The stored identity, not the current body or report, authorizes replay.
  if m.sender_id=v_uid and m.conversation_id=c.id and m.message_type=p_message_type
   and m.payload_identity=v_identity then return 'REPLAY'; end if;
  -- Don't expose whether another account or conversation owns a colliding id.
  if p_locked.id is not null then return 'CONFLICT'; end if;
  raise exception 'Message identity conflict' using errcode='22023';
 end if;
 if p_batch_gate is not null then return 'REFUSED'; end if;
 if v_report is not null and not public.findback_can_read_post(v_report) then
  raise exception 'Report unavailable' using errcode='42501'; end if;
 if p_locked.id is null and (p_expected_epoch is null
  or p_expected_epoch is distinct from public.findback_chat_relationship_epoch(c)) then
  raise exception 'Conversation unavailable' using errcode='42501'; end if;
 if c.state not in ('REQUEST','CONNECTED') then raise exception 'Conversation unavailable' using errcode='42501'; end if;
 if p_message_type in ('MEDIA','LOCATION','VOICE') and c.state<>'CONNECTED' then
  raise exception 'Conversation unavailable' using errcode='42501'; end if;
 if c.state='REQUEST' and c.initiated_by is not null and c.initiated_by<>v_uid then
  raise exception 'Conversation unavailable' using errcode='42501'; end if;
 v_peer:=case when c.user_a=v_uid then c.user_b else c.user_a end;
 v_blocked:=public.findback_is_blocked_pair(c.user_a,c.user_b);
 if c.state='REQUEST' and not v_blocked then
  v_blocked:=not public.findback_contact_permits_internal(v_peer,c.id);
 end if;
 v_first:=false;
 if c.state='REQUEST' then
  v_epoch:=c.request_epoch;
  if v_epoch is null then
   v_epoch:=gen_random_uuid()::text;
   update public.chat_conversations set request_epoch=v_epoch where id=c.id;
  end if;
  v_first:=not v_blocked and not c.request_nudged;
  perform public.findback_chat_publish_member(c.id,v_uid,'REQUEST','OUTGOING',v_epoch);
  if not v_blocked then
   if exists(select 1 from public.chat_preferences where user_id=v_peer and open_messages) then
    update public.chat_conversations set state='CONNECTED',initiated_by=v_uid,request_epoch=v_epoch,
     request_nudged=true,updated_at=clock_timestamp() where id=c.id;
    perform public.findback_chat_publish_member(c.id,v_uid,'CONNECTED','NONE',null);
    perform public.findback_chat_publish_member(c.id,v_peer,'CONNECTED','NONE',null);
   else
    update public.chat_conversations set initiated_by=v_uid,request_epoch=v_epoch,request_nudged=true
     where id=c.id;
    perform public.findback_chat_publish_member(c.id,v_peer,'REQUEST','INCOMING',v_epoch);
   end if;
  end if;
 end if;
 -- The auto-connect message itself still has request provenance.
 insert into public.chat_messages(id,conversation_id,sender_id,body,payload_digest,payload_identity,
  first_approach,message_type,receipt_connection_epoch,context_report_id,location_lat,location_lng,location_accuracy_m,reply_to_id,client_sent_at)
 values(p_client_message_id,c.id,v_uid,p_body,v_digest,v_identity,v_first,p_message_type,
  case when c.state='CONNECTED' then c.receipt_connection_epoch else null end,
  v_report,v_lat,v_lng,v_accuracy,v_reply,v_client);
 perform public.findback_enqueue_chat_mailbox(p_client_message_id);
 return 'ACCEPTED';
end $$;

create or replace function public.findback_chat_send_internal(
 p_conversation_id text, p_body text, p_client_message_id text, p_message_type text,
 p_expected_epoch text, p_context jsonb default '{}'::jsonb
) returns text language plpgsql volatile security definer set search_path=public,pg_temp as $$
begin
 perform public.findback_chat_send_item_internal(p_conversation_id,p_body,p_client_message_id,
  p_message_type,p_expected_epoch,p_context,null,null,auth.uid()::text);
 return p_client_message_id;
end $$;

-- Caller already validated the device and holds the conversation lock.
create or replace function public.findback_chat_batch_head_internal(p_user text,c public.chat_conversations)
returns jsonb language sql volatile security definer set search_path=public,pg_temp as $$
 select jsonb_build_object('accountId',p_user,'conversationId',(c).id,'streamId',h.stream_id,
  'epoch',public.findback_chat_relationship_epoch(c),'revision',s.revision,
  'position',h.position,'messageHead',h.message_head,'stateHead',h.state_head,
  'serverTime',floor(extract(epoch from clock_timestamp())*1000)::bigint)
 from public.chat_conversation_heads h join public.chat_member_state s
  on s.user_id=h.user_id and s.conversation_id=h.conversation_id
 where h.user_id=p_user and h.conversation_id=(c).id
$$;

create or replace function public.findback_chat_send_batch_internal(p_uid text,p_device text,p_args jsonb)
returns jsonb language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare
 c public.chat_conversations%rowtype; v_conversation text:=p_args->>'conversationId';
 v_recipient text:=p_args->>'recipientId'; v_items jsonb:=p_args->'messages';
 v_item jsonb; v_id text; v_status text; v_code text; v_gate text; v_constraint text;
 v_head jsonb; v_outcomes jsonb:='[]'; v_written text[]:='{}'; w record;
begin
 -- Raised before any insert that can fire a wake trigger, and removed before the
 -- batch returns: this call alone suppresses the per-row hint triggers. A failed
 -- batch rolls the creation back with its own writes, so no flag outlives it.
 create temp table if not exists pg_temp.norfold_chat_batch_wakes ();
 if not exists(select 1 from public.chat_devices where user_id=p_uid and device_id=p_device) then
  raise exception 'Device unavailable' using errcode='42501'; end if;
 if jsonb_typeof(v_items) is distinct from 'array' then
  raise exception 'Invalid batch messages' using errcode='22023'; end if;
 if jsonb_array_length(v_items) not between 1 and 50 or octet_length(p_args::text)>1048576 then
  raise exception 'Batch exceeds size limit' using errcode='22023'; end if;
 if exists(select 1 from jsonb_array_elements(v_items) x
   where jsonb_typeof(x) is distinct from 'object'
    or jsonb_typeof(x->'messageId') is distinct from 'string'
    or x->>'messageId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$')
  or exists(select 1 from jsonb_array_elements(v_items) x group by x->>'messageId' having count(*)>1) then
  raise exception 'Invalid or duplicate batch message id' using errcode='22023'; end if;
 if (select sum(coalesce(length(x->>'body'),0)) from jsonb_array_elements(v_items) x)>100000 then
  raise exception 'Batch bodies exceed size limit' using errcode='22023'; end if;

 -- Same row lock as SEND, remove, relationship changes and publication. Hold
 -- through commit so no write can interleave between the gate and the last
 -- publication position. Envelope validation above needs no conversation lock.
 select * into c from public.chat_conversations where id=v_conversation
   and ((user_a=p_uid and user_b=v_recipient) or (user_b=p_uid and user_a=v_recipient)) for update;
 if not found then raise exception 'Conversation unavailable' using errcode='42501'; end if;
 insert into public.chat_conversation_heads(user_id,conversation_id) values(p_uid,c.id) on conflict do nothing;
 v_head:=public.findback_chat_batch_head_internal(p_uid,c);
 if v_head is null then raise exception 'Conversation unavailable' using errcode='42501'; end if;
 if jsonb_typeof(p_args->'expectedHead') is distinct from 'object'
  or (v_head-'serverTime') is distinct from ((p_args->'expectedHead')-'serverTime') then
  v_gate:='STALE_HEAD';
 elsif (p_args->>'expectedEpoch') is distinct from (v_head->>'epoch') then
  v_gate:='STALE_EPOCH';
 end if;

 for v_item in select x.value from jsonb_array_elements(v_items) with ordinality x(value,n) order by x.n loop
  v_id:=v_item->>'messageId';
  v_code:=null;
  begin
   if coalesce(v_item->>'messageType','TEXT')<>'TEXT' then
    v_status:='REFUSED'; v_code:='UNSUPPORTED_MESSAGE_TYPE';
   else
    v_status:=public.findback_chat_send_item_internal(c.id,v_item->>'body',v_id,'TEXT',null,
     jsonb_strip_nulls(jsonb_build_object('reportId',v_item->>'contextReportId','location',v_item->'location',
      'replyToId',v_item->>'replyToId','createdAt',v_item->>'createdAt')),c,v_gate,p_uid);
    if v_status='CONFLICT' then v_code:='MESSAGE_ID_CONFLICT'; end if;
   end if;
  exception
   when unique_violation then
    -- The same id can race a different conversation; its earlier item effects
    -- are rolled back by this savepoint. Other constraints are not item errors.
    get stacked diagnostics v_constraint=constraint_name;
    if v_constraint is distinct from 'chat_messages_pkey' then raise; end if;
    v_status:='CONFLICT'; v_code:='MESSAGE_ID_CONFLICT';
   when invalid_parameter_value or invalid_text_representation or numeric_value_out_of_range then
    v_status:='REFUSED'; v_code:='INVALID_MESSAGE';
   when insufficient_privilege then
    v_status:='REFUSED'; v_code:='MESSAGE_UNAVAILABLE';
  end;
  -- A stale gate never authorizes new work or reports a recast. Only an exact
  -- replay may succeed; every other item gets the same convergence signal.
  if v_gate is not null and v_status<>'REPLAY' then
   v_status:='REFUSED'; v_code:=v_gate;
  end if;
  if v_status='ACCEPTED' then
   v_written:=array_append(v_written,v_id);
   -- Only our own request publication can change the locked row. In particular
   -- an auto-connect is not a concurrent boundary and needs no second gate.
   if c.state='REQUEST' then select * into c from public.chat_conversations where id=v_conversation; end if;
  end if;
  v_outcomes:=v_outcomes||jsonb_build_array(jsonb_strip_nulls(
   jsonb_build_object('messageId',v_id,'status',v_status,'code',v_code)));
 end loop;

 if cardinality(v_written)>0 then
  for w in select distinct on (a.user_id) a.user_id,a.message_id
   from unnest(v_written) with ordinality i(id,n) join public.chat_message_audience a on a.message_id=i.id
   order by a.user_id,i.n loop
   perform public.findback_chat_wake_internal_targeted(w.user_id,c.id,w.message_id);
  end loop;
  -- Keep the oldest eligible external hint (including first-approach semantics).
  select m.id into v_id from unnest(v_written) with ordinality i(id,n)
   join public.chat_messages m on m.id=i.id
   join public.chat_message_audience a on a.message_id=m.id and a.user_id=v_recipient
   where c.state='CONNECTED' or m.first_approach
   order by i.n limit 1;
  if found then perform public.findback_chat_enqueue_external_wake_internal(v_id,v_recipient); end if;
  v_head:=public.findback_chat_batch_head_internal(p_uid,c);
 end if;
 drop table pg_temp.norfold_chat_batch_wakes;
 return jsonb_build_object('head',v_head,'outcomes',v_outcomes);
end $$;

-- The Data API's hard statement ceiling is the existing role-level 8s
-- statement_timeout on authenticated and authenticator. An RPC cannot arm a
-- shorter deadline from inside its already-running statement. Burst protection
-- comes from the send-only 250ms lock wait and the bounded batch.
create or replace function public.findback_chat_exchange(p_account_id text,p_device_id text,p_action text,p_args jsonb)
returns jsonb language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_uid text:=auth.uid()::text; v_result jsonb; v_other text; v_after bigint; v_id text; v_head jsonb;
begin
 if v_uid is null then raise exception 'Not authenticated' using errcode='28000'; end if;
 if p_account_id is null or p_account_id<>v_uid then raise exception 'Session changed' using errcode='42501'; end if;
 case p_action
 when 'SEND_BATCH' then
  perform set_config('lock_timeout','250ms',true);
  return public.findback_chat_send_batch_internal(v_uid,p_device_id,p_args);
 when 'HEAD' then return public.findback_chat_head_internal(v_uid,p_device_id,p_args->>'conversationId');
 when 'CONVERSATION_SYNC' then return public.findback_chat_conversation_sync_internal(v_uid,p_device_id,p_args->'head',(p_args->>'afterPosition')::bigint);
 when 'REGISTER' then return to_jsonb(public.findback_register_chat_device(p_device_id,p_args->>'platform'));
 when 'VIEWS' then return public.findback_chat_views(p_args->>'afterId');
 when 'PRIVATE' then perform public.findback_chat_private_state(p_args->>'conversationId',p_args->>'operation');
 when 'CREATE' then return to_jsonb(public.findback_create_conversation(p_args->>'otherId'));
 when 'ACCEPT' then perform public.findback_accept_conversation(p_args->>'conversationId',p_args->>'expectedEpoch');
 when 'END' then perform public.findback_end_conversation(p_args->>'conversationId');
 when 'BLOCK' then perform public.findback_block_conversation(p_args->>'conversationId');
 when 'RECEIPTS' then perform public.findback_set_chat_receipts((p_args->>'enabled')::boolean);
 when 'PREFERENCES' then
  select jsonb_build_object('readReceipts',coalesce((select enabled from public.chat_preferences where user_id=v_uid),false),
   'openMessages',coalesce((select open_messages from public.chat_preferences where user_id=v_uid),false)) into v_result;
  return v_result;
 when 'CONTACT_MODE' then
  if jsonb_typeof(p_args->'enabled') is distinct from 'boolean' then raise exception 'Preference required' using errcode='22023'; end if;
  insert into public.chat_preferences(user_id,open_messages) values(v_uid,(p_args->>'enabled')::boolean)
   on conflict(user_id) do update set open_messages=excluded.open_messages;
 when 'SEND' then
  perform set_config('lock_timeout','250ms',true);
  if not exists(select 1 from public.chat_devices where user_id=v_uid and device_id=p_device_id) then
   raise exception 'Device unavailable' using errcode='42501'; end if;
  select case when user_a=v_uid then user_b else user_a end into v_other from public.chat_conversations
   where id=p_args->>'conversationId' and v_uid in(user_a,user_b) for update;
  if not found or (p_args->>'recipientId') is distinct from v_other then raise exception 'Conversation unavailable' using errcode='42501'; end if;
  -- Stable accepted IDs remain replayable after a boundary; immutable payload
  -- validation is still performed by the canonical send owner below.
  if not exists(select 1 from public.chat_messages
   where id=p_args->>'messageId' and conversation_id=p_args->>'conversationId' and sender_id=v_uid) then
   v_head:=public.findback_chat_head_internal(v_uid,p_device_id,p_args->>'conversationId');
   if jsonb_typeof(p_args->'expectedHead') is distinct from 'object'
    or (v_head-'serverTime') is distinct from ((p_args->'expectedHead')-'serverTime') then
    raise exception 'Conversation changed' using errcode='40001'; end if;
  end if;
  return to_jsonb(public.findback_chat_send_internal(p_args->>'conversationId',p_args->>'body',p_args->>'messageId',
   coalesce(p_args->>'messageType','TEXT'),p_args->>'expectedEpoch',
   jsonb_strip_nulls(jsonb_build_object('reportId',p_args->>'contextReportId','location',p_args->'location',
    'replyToId',p_args->>'replyToId','createdAt',p_args->>'createdAt'))));
 when 'SYNC' then
  select coalesce(jsonb_agg(e),'[]'::jsonb) into v_result from public.findback_fetch_chat_mailbox(p_device_id) e;
  return v_result;
 when 'ACK' then perform public.findback_ack_chat_message(p_args->>'mailboxId',p_device_id);
 when 'STATE_SYNC' then
  if not exists(select 1 from public.chat_devices where user_id=v_uid and device_id=p_device_id) then raise exception 'Device unavailable' using errcode='42501'; end if;
  v_after:=(p_args->>'afterSequence')::bigint;
  if v_after is null or v_after<0 or v_after>9007199254740991 then raise exception 'Invalid state cursor' using errcode='22023'; end if;
  select coalesce(jsonb_agg(page.value order by page.seq),'[]'::jsonb) into v_result from (
   select e.event_sequence as seq,jsonb_build_object('accountId',v_uid,'deviceId',p_device_id,'change',
    jsonb_build_object('eventId',e.id,'sequence',e.event_sequence,'kind',e.kind,'conversationId',e.conversation_id,
     'occurredAt',floor(extract(epoch from e.occurred_at)*1000)::bigint)||case when e.kind='CLEAR_FOR_ME'
     then jsonb_build_object('peerId',e.peer_id,'throughSequence',e.through_sequence)
     else jsonb_build_object('messageId',e.message_id,'authorId',e.author_id,'recipientId',e.recipient_id,'messageSequence',e.message_sequence) end) as value
   from public.chat_state_events e join public.chat_state_audience a on a.event_id=e.id
   where a.user_id=v_uid and e.event_sequence>v_after order by e.event_sequence limit 100
  ) page;
  return v_result;
 when 'STATE_ACK' then
  if not exists(select 1 from public.chat_devices where user_id=v_uid and device_id=p_device_id) then raise exception 'Device unavailable' using errcode='42501'; end if;
  v_after:=(p_args->>'sequence')::bigint;
  if not exists(select 1 from public.chat_state_events e join public.chat_state_audience a on a.event_id=e.id
   where e.id=p_args->>'eventId' and e.event_sequence=v_after and a.user_id=v_uid) then raise exception 'State unavailable' using errcode='42501'; end if;
  update public.chat_devices set state_ack_sequence=greatest(state_ack_sequence,v_after) where user_id=v_uid and device_id=p_device_id;
 when 'UNSEND','DELETE_FOR_ME','CLEAR_FOR_ME' then
  if not exists(select 1 from public.chat_devices where user_id=v_uid and device_id=p_device_id) then raise exception 'Device unavailable' using errcode='42501'; end if;
  v_id:=public.findback_chat_remove(p_action,p_args->>'conversationId',p_args->>'messageId',(p_args->>'throughSequence')::bigint);
  return to_jsonb(v_id);
 else raise exception 'Invalid chat operation' using errcode='22023';
 end case;
 return 'null'::jsonb;
end $$;

revoke all on function public.findback_chat_wake_message_audience(),public.findback_enqueue_chat_external_wake(),
 public.findback_chat_wake_member(),public.findback_chat_batch_wakes_deferred(),
 public.findback_chat_send_item_internal(text,text,text,text,text,jsonb,public.chat_conversations,text,text),
 public.findback_chat_batch_head_internal(text,public.chat_conversations),public.findback_chat_send_batch_internal(text,text,jsonb)
 from public,anon,authenticated,service_role;
revoke all on function public.findback_chat_send_internal(text,text,text,text,text,jsonb) from public,anon,authenticated;
revoke all on function public.findback_chat_exchange(text,text,text,jsonb) from public,anon;
grant execute on function public.findback_chat_exchange(text,text,text,jsonb) to authenticated;

notify pgrst, 'reload schema';

commit;
