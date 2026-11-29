-- One round trip for a conversation the server has already named.
--
-- WHAT WAS WRONG. A targeted wake tells the client which conversation changed
-- but not where its publication stream now ends. The client therefore read
-- `HEAD` (and the account state page) first, only to learn the target that
-- `CONVERSATION_SYNC` requires, and then asked for the range in a second
-- exchange. A wake that carried a single new message paid two serial round
-- trips for one page.
--
-- WHAT THIS ADDS. `CONVERSATION_FOLLOW` names only the conversation and the
-- position the installation has already applied. The server reads the current
-- head itself and returns it together with the next bounded page:
--
--   * The target is never accepted from the caller. `findback_chat_follow_internal`
--     obtains it from `findback_chat_head_internal`, exactly as `HEAD` does, so
--     the membership check, the device admission check and the stream identity
--     are the ones the existing conversation reads already enforce. A caller
--     cannot ask for a prefix the account does not own or invent one that the
--     publication log does not contain.
--   * The page is produced by `findback_chat_conversation_sync_internal`
--     unchanged: the same `limit 100`, the same requirement that the range be
--     contiguous from the applied position, the same honest UNAVAILABLE
--     disposition for a body this installation cannot receive.
--   * `hasMore` is `throughPosition < head.position`, computed from the position
--     the page loop actually applied and the head this call read. It is not
--     inferred from the number of rows, so a full page that also reaches the
--     head reports false and a partial page that does not reports true.
--
-- ADDITIVE ONLY. `CONVERSATION_SYNC`, `HEAD`, `STATE_SYNC`, `SEND` and
-- `SEND_BATCH` keep their signatures and their bodies byte for byte. The one
-- changed definition is the exchange dispatcher, which gains a single `when`
-- branch; its other branches are copied unchanged from
-- 20261128190000_chat_burst_resilience.sql:299-378. Settlement is untouched:
-- `findback_chat_ack_conversation` remains its own RPC and is not an exchange
-- action. Every function here is `create or replace`, so the migration is
-- re-appliable.
begin;

create or replace function public.findback_chat_follow_internal(p_user text,p_device text,p_conversation text,p_after bigint)
returns jsonb language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_head jsonb; v_page jsonb; v_position bigint; v_through bigint;
begin
 if p_after is null or p_after<0 or p_after>9007199254740991 then
  raise exception 'Invalid conversation cursor' using errcode='22023'; end if;
 -- The target is the server's, never the caller's: the same owner HEAD uses.
 v_head:=public.findback_chat_head_internal(p_user,p_device,p_conversation);
 v_position:=(v_head->>'position')::bigint;
 if p_after>v_position then raise exception 'Conversation changed' using errcode='40001'; end if;
 v_page:=public.findback_chat_conversation_sync_internal(p_user,p_device,v_head,p_after);
 -- The page loop stops at the position it actually applied, so this is the
 -- same cap the entries obey: a page that reached the head reports no more.
 v_through:=(v_page->>'throughPosition')::bigint;
 return v_page||jsonb_build_object('hasMore',v_through<v_position);
end $$;
revoke all on function public.findback_chat_follow_internal(text,text,text,bigint)
 from public,anon,authenticated,service_role;

-- The exchange gains one branch. Every other branch below is byte-identical to
-- 20261128190000_chat_burst_resilience.sql:299-378.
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

revoke all on function public.findback_chat_exchange(text,text,text,jsonb) from public,anon;
grant execute on function public.findback_chat_exchange(text,text,text,jsonb) to authenticated;

notify pgrst, 'reload schema';
commit;
