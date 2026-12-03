-- A first approach answered straight from the notification shade: Accept or
-- Decline without opening the app and without signing in.
--
-- The CHAT_REQUEST wake is content-free, but its notification still needs two
-- actions a person can tap while the app is closed. A single-use, expiring
-- action token rides in the same payload as the reply token and is consumed by
-- the same `chat-reply` endpoint; only its SHA-256 hash is stored, and the raw
-- value never reaches the database.
--
-- This is a sibling of `chat_reply_tokens`, not a column on it. The connected
-- chat reply keeps its own table, its own mint predicate and its own consume
-- contract, so an action mint can never perturb an inline reply; the two tables
-- share a shape and a service-role-only posture, nothing else.
--
-- Only `user_id` is a foreign key, for the same reason as the reply table: a
-- deleted account takes its tokens with it, while a wake row's expiry must not
-- cancel an action that is still inside its own window. The consume path
-- re-reads the conversation row, re-checks that the token's user is the
-- approached side, and deletes a row the moment it is found expired.
begin;

create table if not exists public.chat_request_action_tokens (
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
 constraint chat_request_action_tokens_wake_device_key unique (wake_id, device_id)
);

-- The bounded sweep below deletes in expiry order.
create index if not exists idx_chat_request_action_tokens_expiry
 on public.chat_request_action_tokens (expires_at);

alter table public.chat_request_action_tokens enable row level security;

revoke all on table public.chat_request_action_tokens from public, anon, authenticated;

comment on table public.chat_request_action_tokens
 is $cmt$Single-use, expiring accept/decline tokens minted for one claimed CHAT_REQUEST wake. Service-role only, stored as a SHA-256 hash, one row per (wake, device); the account cascade removes a deleted user's rows.$cmt$;

comment on column public.chat_request_action_tokens.token_hash
 is $cmt$SHA-256 hex of the raw token that travelled in the FCM payload; the unique constraint is also the consume lookup index.$cmt$;

-- Mint is the reply mint's compare-and-set on (wake, device) with one changed
-- predicate: only a first approach qualifies. A CHAT_REQUEST wake names the
-- request the recipient may accept or decline, and a connected-chat wake must
-- never mint an action token. Refusals are answers, not errors.
create or replace function public.norfold_chat_issue_request_action_token(
 p_wake_id text, p_device_id text, p_claim_token text, p_token_hash text
) returns boolean language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare v_delivery jsonb; v_recipient text; v_conversation text;
begin
 if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then return false; end if;
 -- The same predicate the FCM send just passed, with the request kind demanded
 -- here: claimed by this device with this claim token, lease live, wake
 -- unexpired, kind accepted, pair unblocked, recipient in the audience, message
 -- current for its conversation state.
 v_delivery:=public.norfold_chat_external_wake_delivery_authority_legacy_internal(
  p_wake_id,p_device_id,p_claim_token);
 if v_delivery is null or (v_delivery->>'kind') is distinct from 'CHAT_REQUEST' then return false; end if;
 v_recipient:=v_delivery->>'recipientId';
 v_conversation:=v_delivery->>'conversationId';
 if v_recipient is null or v_conversation is null then return false; end if;
 insert into public.chat_request_action_tokens(id,user_id,conversation_id,device_id,wake_id,token_hash)
 values(gen_random_uuid()::text,v_recipient,v_conversation,p_device_id,p_wake_id,p_token_hash)
 on conflict (wake_id, device_id) do nothing;
 -- The mint path is the only writer, so it also carries the bounded expiry
 -- sweep: the same delete-on-claim shape the wake queue already uses, capped so
 -- one delivery can never sweep an unbounded set.
 delete from public.chat_request_action_tokens
  where id in (select t.id from public.chat_request_action_tokens t
   where t.expires_at<=clock_timestamp() order by t.expires_at limit 50);
 return exists(select 1 from public.chat_request_action_tokens t
  where t.wake_id=p_wake_id and t.device_id=p_device_id and t.token_hash=p_token_hash);
end $$;

-- Consume-and-act in one transaction. The token row is locked first, so two taps
-- on one notification serialise and the second reads `used`. The conversation
-- row is locked next, before any decision, so a block, an end or an erase cannot
-- interleave between the authority check and the accept or decline.
--
-- The request owners read `auth.uid()`, and a service-role call carries no JWT,
-- so the verified recipient is impersonated for the length of the savepoint.
-- The claim is transaction-local, rolls back with the savepoint, and is only
-- reachable after the participant and direction checks above.
create or replace function public.norfold_consume_chat_request_action_token(
 p_token_hash text, p_action text, p_expected_epoch text
) returns jsonb language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare t public.chat_request_action_tokens%rowtype; c public.chat_conversations%rowtype;
 v_reason text;
begin
 if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 if p_action is null or p_action not in ('ACCEPT','DECLINE') then
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 select * into t from public.chat_request_action_tokens where token_hash=p_token_hash for update;
 if not found then return jsonb_build_object('ok',false,'reason','invalid'); end if;
 if t.used_at is not null then return jsonb_build_object('ok',false,'reason','used'); end if;
 if t.expires_at<=clock_timestamp() then
  -- A stale notification answers once and leaves nothing behind.
  delete from public.chat_request_action_tokens where id=t.id;
  return jsonb_build_object('ok',false,'reason','invalid'); end if;
 -- The row lock every conversation transition takes, held through commit: a
 -- block, an end or an erase cannot interleave between this decision and the act.
 select * into c from public.chat_conversations where id=t.conversation_id for update;
 if not found then return jsonb_build_object('ok',false,'reason','conversation_unavailable'); end if;
 if t.user_id not in (c.user_a,c.user_b) then
  return jsonb_build_object('ok',false,'reason','conversation_unavailable'); end if;
 -- An old notification binds to the request it showed. A replacement epoch is a
 -- different request, so this token stays unused for the newer one.
 if p_expected_epoch is null
  or p_expected_epoch is distinct from public.norfold_chat_relationship_epoch(c) then
  return jsonb_build_object('ok',false,'reason','stale'); end if;
 -- Only the approached side acts, and only while the approach is live. An
 -- initiator must not accept their own request.
 if c.state<>'REQUEST' or c.initiated_by is null or c.initiated_by=t.user_id
  or not exists(select 1 from public.chat_member_state v
   where v.conversation_id=c.id and v.user_id=t.user_id
    and v.mode='REQUEST' and v.request_direction='INCOMING') then
  return jsonb_build_object('ok',false,'reason','conversation_unavailable'); end if;
 begin
  perform set_config('request.jwt.claim.sub',t.user_id,true);
  if p_action='ACCEPT' then
   perform public.norfold_accept_conversation(c.id,p_expected_epoch);
  else
   perform public.norfold_chat_private_state(c.id,'DECLINE');
  end if;
 exception
  -- The owners' own refusal vocabulary. The savepoint rolls their partial
  -- effects back, and the token is stamped only after an accepted action, so a
  -- refusal never consumes it.
  when insufficient_privilege or sqlstate '28000' then v_reason:='conversation_unavailable';
  when invalid_parameter_value or invalid_text_representation
   or numeric_value_out_of_range or unique_violation then v_reason:='invalid';
 end;
 if v_reason is not null then return jsonb_build_object('ok',false,'reason',v_reason); end if;
 update public.chat_request_action_tokens set used_at=clock_timestamp() where id=t.id;
 return jsonb_build_object('ok',true,'action',p_action);
end $$;

revoke all on function public.norfold_chat_issue_request_action_token(text,text,text,text) from public, anon, authenticated;
grant execute on function public.norfold_chat_issue_request_action_token(text,text,text,text) to service_role;
revoke all on function public.norfold_consume_chat_request_action_token(text,text,text) from public, anon, authenticated;
grant execute on function public.norfold_consume_chat_request_action_token(text,text,text) to service_role;

notify pgrst, 'reload schema';

commit;
