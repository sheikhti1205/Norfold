-- The request notification must be answerable from the shade.
--
-- WHY. 20261203140000 minted and consumed a single-use accept/decline token, and
-- chat-reply already serves the ACCEPT/DECLINE branch, but nothing produced it:
-- the delivery reader did not return the relationship epoch the notification must
-- bind to, and the browser lane named neither the sender nor an epoch. The first
-- approach therefore reached the recipient without the data either lane needs to
-- act on it.
--
-- WHAT CHANGES.
-- 1. `norfold_chat_external_wake_delivery_authority_legacy_internal` gains one
--    key: `epoch`, `norfold_chat_relationship_epoch(c)` for the conversation. The
--    body is copied verbatim from 20261129150000:23-70 except for that one key,
--    so every existing key keeps its value and type. The return type is
--    unchanged, so `create or replace` is valid; its volatility, security-definer
--    flag, search_path and grants are untouched (the tail of 20261129150000
--    restated only `notify pgrst`, which is restated below).
-- 2. `norfold_web_push_wakes` now returns `sender` for BOTH kinds (the guard to
--    CHAT_CONNECTED is dropped) and appends `epoch` last. `preview` stays NULL
--    for a request, so a request names who is asking and keeps its message
--    withheld. A `returns table(...)` change needs `drop function` first; the
--    revoke/grant pair is restated because a freshly created function starts with
--    EXECUTE granted to PUBLIC.
--
-- Only the sender and the epoch are added here; the action token is minted in the
-- function code so its raw value never reaches the database. The browser lane
-- carries it forward when a token is available.
begin;

create or replace function public.norfold_chat_external_wake_delivery_authority_legacy_internal(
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
  or public.norfold_is_blocked_pair(c.user_a,c.user_b)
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
  'kind',w.kind,'token',v_token,'sender',coalesce(v_sender,''),'preview',v_preview,'messageId',w.message_id,
  'epoch',public.norfold_chat_relationship_epoch(c));
end $$;

drop function if exists public.norfold_web_push_wakes(integer);

create or replace function public.norfold_web_push_wakes(p_limit integer default 50)
returns table (
  wake_id text,
  recipient_id text,
  conversation_id text,
  kind text,
  endpoint text,
  p256dh text,
  auth text,
  sender text,
  preview text,
  epoch text
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  return query
  select w.id, w.recipient_id, w.conversation_id, w.kind, s.endpoint, s.p256dh, s.auth,
    (
      select left(regexp_replace(coalesce(nullif(btrim(u.display_name), ''), u.username, ''),
        '[[:space:]]+', ' ', 'g'), 64)
      from public.users u where u.id = m.sender_id
    ) as sender,
    case when w.kind = 'CHAT_CONNECTED' then coalesce(nullif(
      case m.message_type
        when 'MEDIA' then 'Photo'
        when 'VOICE' then 'Voice message'
        when 'LOCATION' then 'Location shared'
        else case when btrim(m.body) like 'norfold-file:%' then 'File'
          else left(regexp_replace(btrim(m.body), '[[:space:]]+', ' ', 'g'), 200) end
      end, ''), 'Message') end as preview,
    public.norfold_chat_relationship_epoch(c) as epoch
  from public.chat_external_wakes w
  join public.chat_conversations c on c.id = w.conversation_id
  join public.chat_messages m on m.id = w.message_id and m.conversation_id = w.conversation_id
  join public.web_push_subscriptions s on s.user_id = w.recipient_id
  where w.web_notified_at is null
    and w.expires_at > clock_timestamp()
    and m.unsent_at is null
    and w.recipient_id in (c.user_a, c.user_b)
    and m.sender_id in (c.user_a, c.user_b)
    and m.sender_id <> w.recipient_id
    and exists (
      select 1 from public.chat_message_audience a
      where a.message_id = m.id and a.user_id = w.recipient_id
    )
    and not public.norfold_is_blocked_pair(c.user_a, c.user_b)
    and not exists (
      select 1 from public.notification_preferences p
      where p.user_id = w.recipient_id and p.push_enabled = 0
    )
    and (w.kind <> 'CHAT_CONNECTED' or not exists (
      select 1 from public.notification_preferences p
      where p.user_id = w.recipient_id and p.messages = 0
    ))
    and (w.kind <> 'CHAT_CONNECTED' or (
      c.state = 'CONNECTED' and c.receipt_connection_epoch is not distinct from w.connection_epoch
    ))
    and (w.kind <> 'CHAT_REQUEST' or (
      c.state = 'REQUEST'
      and c.request_epoch is not distinct from w.request_epoch
      and m.first_approach
      and exists (
        select 1 from public.chat_member_state v
        where v.conversation_id = c.id and v.user_id = w.recipient_id
          and v.request_direction = 'INCOMING' and not v.hidden and not v.declined
          and not v.muted
      )
    ))
  order by w.created_at
  limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;

revoke all on function public.norfold_web_push_wakes(integer) from public, anon, authenticated;
grant execute on function public.norfold_web_push_wakes(integer) to service_role;

-- Both functions' return shapes changed, so the PostgREST schema cache must be
-- rebuilt.
notify pgrst, 'reload schema';

commit;
