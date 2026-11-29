-- The chat wake names the message it is about, not only the conversation.
--
-- WHY. A wake is addressed to one conversation; its payload carried the wake
-- id, the conversation and the recipient, but not the message. A device that
-- holds a notification for a message still in flight therefore cannot tell its
-- own wake apart from a later read position that moved past an earlier message:
-- a different message being read looks exactly like this wake's message being
-- read, and the pending notification is cancelled before it can be shown.
--
-- WHAT CHANGES. The delivery reader gains one key, `messageId`, the text of the
-- wake's own `chat_external_wakes.message_id`. Nothing else is added, renamed or
-- removed, and every existing key keeps its value and type, so a consumer that
-- ignores the new key behaves exactly as before. The value is a column of the
-- wake row this call already reads and locks, so the caller's double-read
-- comparison still sees the same answer twice.
--
-- Additive only and re-appliable: the one definition replaced here is the
-- delivery reader, copied byte for byte from
-- 20261128210000_chat_reply_tokens.sql:42-89 except for the added key. Its
-- volatility, security-definer flag, search_path and grants are unchanged.
begin;

create or replace function public.findback_chat_external_wake_delivery_authority_legacy_internal(
 p_wake_id text,p_device_id text,p_claim_token text
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare w public.chat_external_wakes%rowtype; d public.chat_external_wake_devices%rowtype;
 c public.chat_conversations%rowtype; m public.chat_messages%rowtype; v_token text;
 v_sender text; v_preview text;
begin
 select * into d from public.chat_external_wake_devices where wake_id=p_wake_id and device_id=p_device_id;
 if not found or d.state<>'CLAIMED' or d.claim_token is distinct from p_claim_token
  or d.lease_until<=clock_timestamp() then return null; end if;
 select * into w from public.chat_external_wakes where id=p_wake_id and expires_at>clock_timestamp();
 if not found then return null; end if;
 select * into c from public.chat_conversations where id=w.conversation_id;
 select * into m from public.chat_messages where id=w.message_id and conversation_id=w.conversation_id;
 if c.id is null or m.id is null or m.unsent_at is not null or w.recipient_id not in(c.user_a,c.user_b)
  or m.sender_id not in(c.user_a,c.user_b) or m.sender_id=w.recipient_id
  or not exists(select 1 from public.chat_message_audience a where a.message_id=m.id and a.user_id=w.recipient_id)
  or public.findback_is_blocked_pair(c.user_a,c.user_b)
  or exists(select 1 from public.notification_preferences p where p.user_id=w.recipient_id and p.push_enabled=0)
  or (w.kind='CHAT_REQUEST' and (c.state<>'REQUEST' or c.request_epoch is distinct from w.request_epoch
    or not m.first_approach or not exists(select 1 from public.chat_member_state v
      where v.conversation_id=c.id and v.user_id=w.recipient_id and v.request_direction='INCOMING'
       and not v.hidden and not v.declined and not v.muted)))
  or (w.kind='CHAT_CONNECTED' and (c.state<>'CONNECTED'
    or c.receipt_connection_epoch is distinct from w.connection_epoch
    or exists(select 1 from public.notification_preferences p
      where p.user_id=w.recipient_id and p.messages=0))) then return null; end if;
 select token into v_token from public.device_tokens where id=p_device_id and user_id=w.recipient_id;
 if v_token is null then return null; end if;
 -- The name the recipient already sees in the conversation: the profile display
 -- name, else the username, whitespace-collapsed and bounded.
 select left(regexp_replace(coalesce(nullif(btrim(u.display_name),''),u.username,''),
   '[[:space:]]+',' ','g'),64) into v_sender
  from public.users u where u.id=m.sender_id;
 -- A non-TEXT message states its kind instead of shipping a storage object, a
 -- voice container or coordinates. A conversation file is an encoded payload
 -- that embeds storage identity, so it is named rather than decoded here.
 v_preview:=case m.message_type
  when 'MEDIA' then 'Photo'
  when 'VOICE' then 'Voice message'
  when 'LOCATION' then 'Location shared'
  else case when btrim(m.body) like 'norfold-file:%' then 'File'
   else left(regexp_replace(btrim(m.body),'[[:space:]]+',' ','g'),200) end
 end;
 if v_preview is null or v_preview='' then v_preview:='Message'; end if;
 return jsonb_build_object('wakeId',w.id,'recipientId',w.recipient_id,'conversationId',w.conversation_id,
  'kind',w.kind,'token',v_token,'sender',coalesce(v_sender,''),'preview',v_preview,'messageId',w.message_id);
end $$;

notify pgrst, 'reload schema';

commit;
