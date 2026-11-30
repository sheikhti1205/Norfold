-- One lock, one message probe, one enqueue read for a single chat send.
--
-- WHY. A send took the conversation row lock three times before it wrote
-- anything: the exchange's admission read, the HEAD observation the exchange
-- copied to verify `expectedHead`, and the send owner's own admission read. It
-- also looked the client message id up twice (the exchange's replay probe and
-- the send owner's replay probe), and `findback_enqueue_chat_mailbox` then
-- re-read the message row, re-read the conversation row and re-evaluated the
-- block/contact decision that the send owner had just computed. Every one of
-- those statements runs while the conversation row is locked, so each removed
-- statement is time a concurrent read or send spends waiting rather than work
-- the message needs.
--
-- WHAT CHANGES.
--   * The exchange takes the conversation row lock once, in the read it already
--     made for the recipient check, and hands that row to the send owner. The
--     send owner has accepted an already-locked row since
--     20261128190000_chat_burst_resilience.sql (that is how SEND_BATCH works),
--     so this reuses the existing admission path instead of adding one. The
--     lock is still held through commit; only the re-acquisitions are gone.
--     The one re-take that stays is
--     `findback_chat_append_position_internal`'s (20261103020000:38-40),
--     because it also serializes callers that do NOT hold the lock: media
--     publication, state events and the migration backfill. Removing it would
--     desynchronize those writers, so it is deliberately left alone.
--   * The send owner's probe is the only message-id lookup in a send. The
--     exchange no longer pre-probes to decide whether `expectedHead` applies;
--     the owner decides after its probe, so replaying an accepted id still
--     bypasses the head contract exactly as before.
--   * `findback_enqueue_chat_mailbox` accepts the inserted message row, the
--     locked conversation row and the already-computed withheld decision. It
--     then performs only the two inserts that are its actual job. The
--     one-argument call used by the media-attachment trigger and by the
--     migration path is unchanged: every new parameter is trailing and
--     optional.
--   * `p_expected_head bigint default null` is an optional observation of the
--     conversation position the caller last applied. Null behaves exactly as
--     today. When supplied and it does not match the position the owner
--     computed, the owner returns its existing stale-gate answer 'REFUSED' -
--     the same value `p_batch_gate` already produces for a stale head - and the
--     exchange turns that into the pre-existing 40001 'Conversation changed'.
--     No new outcome, no new status string and no new payload field.
--
-- ORDER OF VALIDATION. The head contract used to be checked before the send
-- owner validated the body. It now runs after that validation, because the head
-- can only be compared once the replay probe has answered. A request that is
-- both malformed (22023) and stale (40001) therefore reports 22023, which is
-- what SEND_BATCH already did per item. The same precedence applies to a
-- colliding message id: a foreign id now answers 22023 'Message identity
-- conflict' before a stale head is considered. A well-formed request is
-- unaffected: a stale head is still 40001 and a matching head is still accepted.
--
-- UNCHANGED, and asserted by the existing probes: a success returns the same
-- scalar accepted id, message and publication ordering, ACK, the
-- `lock_timeout` bound, the success payload, every RPC name and every grant.
-- `findback_chat_send_internal` keeps its signature and body byte for byte: it
-- is the direct-call wrapper, and its six-argument form is part of the installed
-- contract.
begin;

-- The admission owner gained three optional trailing parameters, so the old
-- signature is dropped first: two overloads differing only by defaults would
-- make every existing nine-argument call ambiguous.
drop function if exists public.findback_chat_send_item_internal(text,text,text,text,text,jsonb,
 public.chat_conversations,text,text);

-- Single SEND and SEND_BATCH share payload identity, admission, and insertion.
-- The private batch coordinator and the private SEND branch can supply an
-- already-locked row and gate; a direct call still takes the lock itself.
create or replace function public.findback_chat_send_item_internal(
 p_conversation_id text, p_body text, p_client_message_id text, p_message_type text,
 p_expected_epoch text, p_context jsonb, p_locked public.chat_conversations, p_batch_gate text, p_actor text,
 p_expected_head bigint default null, p_expected_head_json jsonb default null,
 p_single_send boolean default false
) returns text language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_uid text:=p_actor; c public.chat_conversations%rowtype; m public.chat_messages%rowtype;
 v_digest text; v_first boolean; v_epoch text; v_blocked boolean; v_peer text;
 v_report text; v_lat double precision; v_lng double precision; v_accuracy double precision;
 v_reply text; v_identity text; v_client timestamptz; v_head jsonb;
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
 -- A caller that already locked the row (SEND and SEND_BATCH) hands it in; a
 -- direct call takes the same lock itself. Never twice: the caller holds it to
 -- commit, and this function writes nothing before the insert below.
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
 -- The one replay probe of a send. Its row is reused for the enqueue below.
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
 -- The observed head, compared once and only when the caller supplied one. The
 -- head reader is the existing locked-row owner (the one SEND_BATCH uses), so
 -- no second conversation lock is taken to observe it.
 if p_expected_head is not null or p_expected_head_json is not null then
  insert into public.chat_conversation_heads(user_id,conversation_id) values(v_uid,c.id) on conflict do nothing;
  v_head:=public.findback_chat_batch_head_internal(v_uid,c);
  if v_head is null then raise exception 'Conversation unavailable' using errcode='42501'; end if;
  if p_expected_head is not null then
   if (v_head->>'position')::bigint is distinct from p_expected_head then return 'REFUSED'; end if;
  elsif jsonb_typeof(p_expected_head_json) is distinct from 'object'
   or (v_head-'serverTime') is distinct from (p_expected_head_json-'serverTime') then
   return 'REFUSED'; end if;
 end if;
 if v_report is not null and not public.findback_can_read_post(v_report) then
  raise exception 'Report unavailable' using errcode='42501'; end if;
 -- A direct call keeps requiring the relationship epoch for new work; a caller
 -- that already gated the relationship (batch) or computed it under the same
 -- lock (reply token) does not pay for it again.
 if p_single_send or p_locked.id is null then
  if p_expected_epoch is null
   or p_expected_epoch is distinct from public.findback_chat_relationship_epoch(c) then
   raise exception 'Conversation unavailable' using errcode='42501'; end if;
 end if;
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
  v_report,v_lat,v_lng,v_accuracy,v_reply,v_client)
 returning * into m;
 -- The rows this enqueue would re-read are the ones already in hand: the row
 -- just inserted, the row this call locked, and the withheld decision computed
 -- above. Same audience and mailbox rows, three fewer reads under the lock.
 perform public.findback_enqueue_chat_mailbox(p_client_message_id,m,c,v_blocked);
 return 'ACCEPTED';
end $$;
revoke all on function public.findback_chat_send_item_internal(text,text,text,text,text,jsonb,
 public.chat_conversations,text,text,bigint,jsonb,boolean) from public,anon,authenticated,service_role;

-- The enqueue gained optional trailing parameters, so the one-argument
-- signature is dropped first for the same overload reason.
drop function if exists public.findback_enqueue_chat_mailbox(text);

-- Audience and mailbox owner for every accepted message. A first approach in
-- REQUEST state is withheld from the peer when a global block or the
-- recipient's contact rules refuse it; the author always receives audience and
-- echo rows.
--
-- A caller that has already read the message row, locked the conversation row
-- and evaluated the same withholding decision passes them in and this function
-- only writes. That decision is exactly the one this function would recompute:
-- 20261128200000_contact_denied_mailbox.sql:10-21 proves state-at-enqueue equals
-- the send owner's decision while the same conversation row is locked, and the
-- only field the send owner can change first (state REQUEST -> CONNECTED) can
-- only do so when it already found the pair permitted, so both answers are
-- `not blocked` either way. A caller that has none of that (the media-attachment
-- trigger, the migration path) passes only the id and gets the reads above,
-- exactly as before.
create or replace function public.findback_enqueue_chat_mailbox(
 p_message_id text, p_message public.chat_messages default null,
 p_conversation public.chat_conversations default null, p_withheld boolean default null
) returns void language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare m public.chat_messages%rowtype; c public.chat_conversations%rowtype;
 v_blocked boolean; v_peer text; v_withheld boolean;
begin
 if p_message is null then
  select * into m from public.chat_messages where id=p_message_id;
  if not found then return; end if;
 else
  m:=p_message;
 end if;
 if p_conversation is null then
  select * into c from public.chat_conversations where id=m.conversation_id;
 else
  c:=p_conversation;
 end if;
 if p_withheld is not null then
  v_withheld:=p_withheld;
 else
  v_blocked:=public.findback_is_blocked_pair(c.user_a,c.user_b);
  -- The peer is the participant who did not write the message. A REQUEST first
  -- approach is withheld exactly when the recipient's rules refuse a stranger,
  -- matching the send owner; the author's audience and echo stay unconditional.
  v_peer:=case when c.user_a=m.sender_id then c.user_b else c.user_a end;
  v_withheld:=v_blocked or (c.state='REQUEST'
   and not public.findback_contact_permits_internal(v_peer,c.id));
 end if;
 insert into public.chat_message_audience(message_id,user_id)
 select m.id,u.id from public.users u where u.id=m.sender_id or (not v_withheld and u.id in(c.user_a,c.user_b))
 on conflict do nothing;
 insert into public.chat_mailbox(device_id,message_id,conversation_id)
 select d.id,m.id,c.id from public.chat_devices d where
  d.user_id=m.sender_id or (not v_withheld and d.user_id in(c.user_a,c.user_b))
 on conflict(device_id,message_id) do nothing;
end $$;
revoke all on function public.findback_enqueue_chat_mailbox(text,public.chat_messages,
 public.chat_conversations,boolean) from public, anon, authenticated;

-- The old one-argument definition carried this comment; the drop above removed
-- it with the function, so the new signature carries it forward unchanged.
comment on function public.findback_enqueue_chat_mailbox(text,public.chat_messages,
 public.chat_conversations,boolean) is
 'Audience and mailbox owner for every accepted message. A first approach in REQUEST state is withheld from the peer when a global block or the recipient''s contact rules refuse it; the author always receives audience and echo rows.';

-- The exchange keeps every other branch byte-identical to
-- 20261129140000_chat_conversation_follow.sql:60-140. Only SEND changes.
create or replace function public.findback_chat_exchange(p_account_id text,p_device_id text,p_action text,p_args jsonb)
returns jsonb language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_uid text:=auth.uid()::text; v_result jsonb; v_other text; v_after bigint; v_id text;
 v_locked public.chat_conversations%rowtype; v_status text; v_expected_head bigint; v_expected_head_json jsonb;
begin
 if v_uid is null then raise exception 'Not authenticated' using errcode='28000'; end if;
 if p_account_id is null or p_account_id<>v_uid then raise exception 'Session changed' using errcode='42501'; end if;
 case p_action
 when 'SEND_BATCH' then
  perform set_config('lock_timeout','250ms',true);
  return public.findback_chat_send_batch_internal(v_uid,p_device_id,p_args);
 when 'HEAD' then return public.findback_chat_head_internal(v_uid,p_device_id,p_args->>'conversationId');
 when 'CONVERSATION_SYNC' then return public.findback_chat_conversation_sync_internal(v_uid,p_device_id,p_args->'head',(p_args->>'afterPosition')::bigint);
 when 'CONVERSATION_FOLLOW' then return public.findback_chat_follow_internal(v_uid,p_device_id,p_args->>'conversationId',(p_args->>'afterPosition')::bigint);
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
  -- The one conversation lock of a send. The admission check, the head
  -- observation and the publish all read this row; nothing below takes it
  -- again, and it is held to commit exactly as before.
  select * into v_locked from public.chat_conversations
   where id=p_args->>'conversationId' and v_uid in(user_a,user_b) for update;
  if not found then raise exception 'Conversation unavailable' using errcode='42501'; end if;
  v_other:=case when v_locked.user_a=v_uid then v_locked.user_b else v_locked.user_a end;
  if (p_args->>'recipientId') is distinct from v_other then raise exception 'Conversation unavailable' using errcode='42501'; end if;
  -- `expectedHead` is accepted as the observation object it has always been, or
  -- as the bare position it carries. A replay of an accepted id bypasses it
  -- inside the send owner, exactly as the exchange's pre-probe did.
  v_expected_head:=case when jsonb_typeof(p_args->'expectedHead')='number'
   and (p_args->>'expectedHead') ~ '^[0-9]{1,16}$' then (p_args->>'expectedHead')::bigint end;
  v_expected_head_json:=case when v_expected_head is null
   then coalesce(p_args->'expectedHead','null'::jsonb) end;
  v_status:=public.findback_chat_send_item_internal(p_args->>'conversationId',p_args->>'body',p_args->>'messageId',
   coalesce(p_args->>'messageType','TEXT'),p_args->>'expectedEpoch',
   jsonb_strip_nulls(jsonb_build_object('reportId',p_args->>'contextReportId','location',p_args->'location',
    'replyToId',p_args->>'replyToId','createdAt',p_args->>'createdAt')),
   v_locked,null,v_uid,v_expected_head,v_expected_head_json,true);
  -- The send owner's own two refusal vocabularies, mapped to the outcomes SEND
  -- has always raised. 'REFUSED' is its stale-gate answer; 'CONFLICT' is the
  -- colliding-id answer it raises directly when the caller did not lock a row.
  if v_status='REFUSED' then raise exception 'Conversation changed' using errcode='40001'; end if;
  if v_status='CONFLICT' then raise exception 'Message identity conflict' using errcode='22023'; end if;
  return to_jsonb(p_args->>'messageId');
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

revoke all on function public.findback_chat_exchange(text,text,text,jsonb) from public,anon;
grant execute on function public.findback_chat_exchange(text,text,text,jsonb) to authenticated;

notify pgrst, 'reload schema';

commit;
