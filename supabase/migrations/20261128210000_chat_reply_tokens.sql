-- Chat notifications that say who wrote and what they said, and a reply taken
-- straight from the notification shade.
--
-- The Android chat wake carried ids only, so the shade could not say anything
-- but "open the app". Two additive pieces close that gap without a second
-- delivery path:
--
--   1. The wake delivery reader also returns the sender name and a one-line
--      preview, so the FCM data of an accepted CHAT_CONNECTED wake carries the
--      text the recipient is already allowed to read. A CHAT_REQUEST (a first
--      approach from a stranger) still ships a content-free payload: the values
--      travel in the delivery for shape alone and the sender omits them. The
--      caller reads this function twice and refuses the send when the two
--      answers differ, so every field added here is derived from immutable
--      message columns and the sender profile only - no clock, no sequence, no
--      per-call value.
--
--   2. A single-use, expiring reply token rides in the same payload, and
--      `chat-reply` consumes it through the very send function a client SEND
--      uses. Only the SHA-256 hash is stored; the raw value never reaches the
--      database, and the send runs inside the consuming transaction so a
--      refused reply cannot burn the token.
--
-- Reply content and tokens belong to one recipient's device: RLS is on with no
-- policies, and every path here is service-role only.
--
-- Only `user_id` is a foreign key. A deleted account takes its tokens with it,
-- which is the one referential guarantee worth paying for here: a row that
-- outlived its account would be a private artefact nothing can act on. The
-- other three ids are plain text on purpose. A wake row is deleted when it
-- expires, so a cascade from it could silently cancel a reply action that is
-- still inside its own window; a device token churns on every logout, though
-- that path is already covered by the account cascade; and the consume path
-- re-reads the conversation row, re-checks that the token's user is a
-- participant, and deletes the row the moment it is found expired.
begin;

-- Eligibility is unchanged from the mute release, and the returned object now
-- also names the sender and previews the message. Both additions are pure
-- functions of rows the call already locks and reads: the same wake returns the
-- same two strings, which is what the caller's double-read comparison needs.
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
  'kind',w.kind,'token',v_token,'sender',coalesce(v_sender,''),'preview',v_preview);
end $$;

-- One reply token per (wake, device). The raw value is minted by the sender and
-- never stored here, so this table can prove possession but never reveal it.
-- `expires_at` bounds every row: twelve hours is long enough for a notification
-- left in the shade and short enough that an abandoned token cannot linger.
create table if not exists public.chat_reply_tokens (
 id text primary key,
 user_id text not null references public.users(id) on delete cascade,
 conversation_id text not null,
 device_id text not null,
 wake_id text not null,
 token_hash text not null unique,
 created_at timestamptz not null default clock_timestamp(),
 expires_at timestamptz not null default clock_timestamp() + interval '12 hours',
 used_at timestamptz,
 -- Mint is a compare-and-set on the wake and the device that delivered it.
 constraint chat_reply_tokens_wake_device_key unique (wake_id, device_id)
);

-- The bounded sweep below deletes in expiry order.
create index if not exists idx_chat_reply_tokens_expiry
 on public.chat_reply_tokens (expires_at);

alter table public.chat_reply_tokens enable row level security;

revoke all on table public.chat_reply_tokens from public, anon, authenticated;

comment on table public.chat_reply_tokens
 is $cmt$Single-use, expiring chat reply tokens minted for one claimed CHAT_CONNECTED wake. Service-role only, stored as a SHA-256 hash, one row per (wake, device); the account cascade removes a deleted user's rows.$cmt$;

comment on column public.chat_reply_tokens.token_hash
 is $cmt$SHA-256 hex of the raw token that travelled in the FCM payload; the unique constraint is also the consume lookup index.$cmt$;

-- Mint is a compare-and-set on (wake, device): the first caller stores the hash
-- it minted and can prove it, and a second invocation with a different hash gets
-- false instead of a competing token. Refusals are answers, not errors, so a
-- lease race can never fail the wake that already passed delivery.
create or replace function public.findback_chat_issue_reply_token(
 p_wake_id text, p_device_id text, p_claim_token text, p_token_hash text
) returns boolean language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_delivery jsonb; v_recipient text; v_conversation text;
begin
 if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then return false; end if;
 -- The same predicate the FCM send just passed: claimed by this device with
 -- this claim token, lease live, wake unexpired, kind accepted, pair unblocked,
 -- recipient in the audience, message current for its conversation state.
 v_delivery:=public.findback_chat_external_wake_delivery_authority_legacy_internal(
  p_wake_id,p_device_id,p_claim_token);
 if v_delivery is null or (v_delivery->>'kind') is distinct from 'CHAT_CONNECTED' then return false; end if;
 v_recipient:=v_delivery->>'recipientId';
 v_conversation:=v_delivery->>'conversationId';
 if v_recipient is null or v_conversation is null then return false; end if;
 insert into public.chat_reply_tokens(id,user_id,conversation_id,device_id,wake_id,token_hash)
 values(gen_random_uuid()::text,v_recipient,v_conversation,p_device_id,p_wake_id,p_token_hash)
 on conflict (wake_id, device_id) do nothing;
 -- The mint path is the only writer, so it also carries the bounded expiry
 -- sweep: the same delete-on-claim shape the wake queue already uses, capped so
 -- one delivery can never sweep an unbounded set.
 delete from public.chat_reply_tokens
  where id in (select t.id from public.chat_reply_tokens t
   where t.expires_at<=clock_timestamp() order by t.expires_at limit 50);
 return exists(select 1 from public.chat_reply_tokens t
  where t.wake_id=p_wake_id and t.device_id=p_device_id and t.token_hash=p_token_hash);
end $$;

-- Consume-and-send in one transaction. The token row is locked first, so two
-- shade replies for one token serialise and the second reads `used`. The
-- message is written by the canonical single-send owner with the conversation
-- row already locked, which keeps block, state, epoch, audience, hints and
-- external wakes exactly as a client SEND. The notification knew nothing about
-- heads, so the epoch is computed here instead of being demanded from the
-- device.
create or replace function public.findback_consume_chat_reply_token(
 p_token_hash text, p_text text, p_client_message_id text
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare t public.chat_reply_tokens%rowtype; c public.chat_conversations%rowtype;
 v_body text; v_epoch text; v_status text; v_reason text;
begin
 if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 if p_text is null or char_length(btrim(p_text))<1 or char_length(btrim(p_text))>1000 then
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 if p_client_message_id is null
  or p_client_message_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' then
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 v_body:=btrim(p_text);
 select * into t from public.chat_reply_tokens where token_hash=p_token_hash for update;
 if not found then return jsonb_build_object('ok',false,'reason','invalid'); end if;
 if t.used_at is not null then return jsonb_build_object('ok',false,'reason','used'); end if;
 if t.expires_at<=clock_timestamp() then
  -- A stale notification answers once and leaves nothing behind.
  delete from public.chat_reply_tokens where id=t.id;
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 -- The row lock SEND takes, held through commit: a block, an end or an erase
 -- cannot interleave between this decision and the insert.
 select * into c from public.chat_conversations where id=t.conversation_id for update;
 if not found then return jsonb_build_object('ok',false,'reason','conversation_unavailable'); end if;
 -- With a pre-locked row the send owner trusts its caller, so the participant
 -- check has to happen here.
 if t.user_id not in (c.user_a,c.user_b) then
  return jsonb_build_object('ok',false,'reason','conversation_unavailable'); end if;
 v_epoch:=public.findback_chat_relationship_epoch(c);
 begin
  v_status:=public.findback_chat_send_item_internal(c.id,v_body,p_client_message_id,'TEXT',
   v_epoch,'{}'::jsonb,c,null,t.user_id);
 exception
  -- The send owner's own refusal vocabulary. The savepoint rolls its partial
  -- effects back, and the token is stamped only after an accepted reply, so a
  -- refusal never consumes it.
  when insufficient_privilege then v_reason:='conversation_unavailable';
  when invalid_parameter_value or invalid_text_representation
   or numeric_value_out_of_range or unique_violation then v_reason:='invalid';
 end;
 if v_reason is not null then return jsonb_build_object('ok',false,'reason',v_reason); end if;
 if v_status='REFUSED' then return jsonb_build_object('ok',false,'reason','conversation_unavailable'); end if;
 if v_status='CONFLICT' then return jsonb_build_object('ok',false,'reason','invalid'); end if;
 if v_status not in ('ACCEPTED','REPLAY') then
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 update public.chat_reply_tokens set used_at=clock_timestamp() where id=t.id;
 return jsonb_build_object('ok',true);
end $$;

revoke all on function public.findback_chat_issue_reply_token(text,text,text,text) from public, anon, authenticated;
grant execute on function public.findback_chat_issue_reply_token(text,text,text,text) to service_role;
revoke all on function public.findback_consume_chat_reply_token(text,text,text) from public, anon, authenticated;
grant execute on function public.findback_consume_chat_reply_token(text,text,text) to service_role;

notify pgrst, 'reload schema';

commit;
