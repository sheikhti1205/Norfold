-- TEST-FIRST contract for batched plain-text sending on the canonical chat
-- exchange, written against the final SEND_BATCH interface.
--
-- Run after the full migration chain on a disposable loopback database:
--   node scripts/sql-behavior.mjs --apply-chain \
--     --probe supabase/tests/verify_norfold_chat_send_batch.sql
-- or against an already-migrated disposable database:
--   node scripts/sql-behavior.mjs --probe supabase/tests/verify_norfold_chat_send_batch.sql
--
-- SEND_BATCH args:
--   {conversationId, recipientId, expectedEpoch, expectedHead,
--    messages:[{messageId, body, createdAt?}, ...]}
--
-- Final response shape (an OBJECT, not an array):
--   {head: <fresh head observation>,
--    outcomes: [{messageId, status: ACCEPTED|REPLAY|CONFLICT|REFUSED, code?}, ...]}
-- `outcomes` is in input order with exactly one entry per submitted message.
-- `head` is the post-batch observation: position/messageHead advance by the
-- number of ACCEPTED items only; replays never advance it.
--
-- Contract under test:
--   * envelope validity: messages array of 1..50 objects with UUID ids unique
--     inside the batch; body text is TEXT; a malformed envelope raises and
--     inserts nothing;
--   * the combined body cap is 100000 CHARACTERS (length), not octets; the
--     per-message bound stays 100000 characters; a message is refused, never
--     truncated;
--   * a batch item is TEXT only: any item whose messageType is present and not
--     TEXT comes back REFUSED with code UNSUPPORTED_MESSAGE_TYPE, inserts
--     nothing, and does not roll back its siblings;
--   * expectedHead is a server observation, never an applied client checkpoint:
--     its serverTime is ignored, and replaying accepted IDs with the original
--     (now stale) head still returns REPLAY with no new rows;
--   * a message id already stored with a different payload is CONFLICT with
--     code MESSAGE_ID_CONFLICT and never rewrites the body;
--   * REQUEST state refuses a batch from the non-initiator, while the
--     initiator's first approach is exactly what single SEND already allows and
--     never bypasses consent; a stale epoch, a stale head for new IDs, a wrong
--     recipient and an unsupported envelope insert nothing (no recast into
--     newer authority); a gate refusal is a per-item REFUSED, not a raise;
--   * one coalesced, content-free foreground hint per participant per batch,
--     regardless of item count; an exact replay emits none;
--   * one `chat_external_wakes` row per accepted batch for the recipient,
--     naming the oldest eligible accepted message; single SEND still enqueues
--     one per message;
--   * no delivery receipts, no read-progress movement, no body in realtime.
-- Existing single SEND keeps its shape and semantics: a batch-accepted ID is
-- replayable through SEND, and a SEND recast still raises.
--
-- Synthetic accounts and devices only. The whole file runs in one transaction
-- and ROLLBACKs. This is local PostgreSQL/RPC evidence, never hosted/JWT
-- acceptance, and it never sends a live request.
begin;

-- ---------------------------------------------------------------------------
-- Recording shim for foreground hints. Replacing the local realtime.send shim
-- inside this rolled-back transaction observes the server's hint calls without
-- depending on realtime extension internals. The table keeps every call so a
-- final sweep can prove no hint ever carried a body.
-- ---------------------------------------------------------------------------
create temporary table batch_hints(
 id bigint generated always as identity primary key,
 payload jsonb, event text, topic text, private boolean);
create or replace function realtime.send(payload jsonb,event text,topic text,private boolean default false)
returns void language plpgsql as $$ begin
  insert into pg_temp.batch_hints(payload,event,topic,private) values($1,$2,$3,$4);
end $$;

-- ---------------------------------------------------------------------------
-- Fixture helpers. Invoker rights except enrollment and the two wake readers,
-- which are synthetic elevated readers of private internal state. No production
-- grant is created by this file.
-- ---------------------------------------------------------------------------
create function pg_temp.batch_id(p_n integer) returns text language sql immutable as
$$ select '00000000-0000-4000-9955-'||lpad(p_n::text,12,'0') $$;
create function pg_temp.batch_claim(p_user text,p_device text) returns text language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub',p_user,true);
  perform set_config('request.jwt.claims',jsonb_build_object('session_id',p_device)::text,true);
  perform set_config('batch.device',p_device,true);
  return 'ok';
end $$;
create function pg_temp.batch_enroll(p_device text) returns text language plpgsql
security definer set search_path=public,pg_temp as $$ declare c jsonb; begin
  c:=public.findback_device_enrollment_challenge(p_device,'04'||repeat('ab',64),'Batch fixture','web');
  perform public.findback_device_enrollment_commit(auth.uid()::text,(auth.jwt()->>'session_id')::uuid,
   (c->>'challengeId')::uuid);
  return 'ok';
end $$;
create function pg_temp.batch_register(p_platform text) returns jsonb language plpgsql as $$
begin
  return public.findback_chat_exchange(auth.uid()::text,current_setting('batch.device'),'REGISTER',
   jsonb_build_object('platform',p_platform));
end $$;
create function pg_temp.batch_head(p_conversation text) returns jsonb language plpgsql as $$
begin
  return public.findback_chat_exchange(auth.uid()::text,current_setting('batch.device'),'HEAD',
   jsonb_build_object('conversationId',p_conversation));
end $$;
create function pg_temp.batch_position(p_conversation text) returns bigint language plpgsql as $$
begin
  return (pg_temp.batch_head(p_conversation)->>'position')::bigint;
end $$;
create function pg_temp.batch_args(p_conversation text,p_recipient text,p_messages jsonb,
 p_overrides jsonb default '{}'::jsonb) returns jsonb language plpgsql as $$
declare h jsonb;
begin
  h:=pg_temp.batch_head(p_conversation);
  return jsonb_build_object('conversationId',p_conversation,'recipientId',p_recipient,
   'expectedEpoch',h->>'epoch','expectedHead',h)
   ||coalesce(p_overrides,'{}'::jsonb)||jsonb_build_object('messages',p_messages);
end $$;
create function pg_temp.batch_call(p_args jsonb) returns jsonb language plpgsql as $$
begin
  return public.findback_chat_exchange(auth.uid()::text,current_setting('batch.device'),'SEND_BATCH',p_args);
end $$;
create function pg_temp.batch_send(p_conversation text,p_recipient text,p_messages jsonb,
 p_overrides jsonb default '{}'::jsonb) returns jsonb language plpgsql as $$
begin
  return pg_temp.batch_call(pg_temp.batch_args(p_conversation,p_recipient,p_messages,p_overrides));
end $$;
create function pg_temp.batch_state_args(p_args jsonb) returns text language plpgsql as $$
begin
  begin perform pg_temp.batch_call(p_args); return null;
  exception when others then return sqlstate;
  end;
end $$;
create function pg_temp.batch_state(p_conversation text,p_recipient text,p_messages jsonb,
 p_overrides jsonb default '{}'::jsonb) returns text language plpgsql as $$
begin
  return pg_temp.batch_state_args(
   pg_temp.batch_args(p_conversation,p_recipient,p_messages,p_overrides));
end $$;

-- Response-shape readers. The interface is an object with an ordered
-- `outcomes` array; every assertion goes through these four so a shape change
-- fails once, in one place, instead of as scattered cast errors.
create function pg_temp.batch_outcomes(p_result jsonb) returns jsonb language plpgsql immutable as $$
begin
  if p_result is null or jsonb_typeof(p_result) is distinct from 'object' then return null; end if;
  if jsonb_typeof(p_result->'outcomes') is distinct from 'array' then return null; end if;
  return p_result->'outcomes';
end $$;
create function pg_temp.batch_count(p_result jsonb) returns integer language plpgsql immutable as $$
declare o jsonb;
begin
  o:=pg_temp.batch_outcomes(p_result);
  if o is null then return -1; end if;
  return jsonb_array_length(o);
end $$;
create function pg_temp.batch_status(p_result jsonb,p_index integer) returns text language plpgsql immutable as $$
begin
  return (pg_temp.batch_outcomes(p_result)->p_index)->>'status';
end $$;
create function pg_temp.batch_code(p_result jsonb,p_index integer) returns text language plpgsql immutable as $$
begin
  return (pg_temp.batch_outcomes(p_result)->p_index)->>'code';
end $$;
create function pg_temp.batch_all(p_result jsonb,p_status text) returns boolean language plpgsql immutable as $$
declare o jsonb;
begin
  o:=pg_temp.batch_outcomes(p_result);
  if o is null or jsonb_array_length(o)=0 then return false; end if;
  return not exists(select 1 from jsonb_array_elements(o) x where x->>'status' is distinct from p_status);
end $$;
create function pg_temp.batch_head_pos(p_result jsonb) returns bigint language plpgsql immutable as $$
begin
  return (p_result->'head'->>'position')::bigint;
end $$;
create function pg_temp.batch_head_msg(p_result jsonb) returns bigint language plpgsql immutable as $$
begin
  return (p_result->'head'->>'messageHead')::bigint;
end $$;

create function pg_temp.batch_single(p_conversation text,p_recipient text,p_message text,p_body text)
returns jsonb language plpgsql as $$
declare h jsonb;
begin
  h:=pg_temp.batch_head(p_conversation);
  return public.findback_chat_exchange(auth.uid()::text,current_setting('batch.device'),'SEND',
   jsonb_build_object('conversationId',p_conversation,'recipientId',p_recipient,'messageId',p_message,
    'body',p_body,'expectedEpoch',h->>'epoch','expectedHead',h));
end $$;
create function pg_temp.batch_single_try(p_conversation text,p_recipient text,p_message text,p_body text)
returns jsonb language plpgsql as $$
begin
  begin return pg_temp.batch_single(p_conversation,p_recipient,p_message,p_body);
  exception when others then return null;
  end;
end $$;
-- Accepted-ID replay through the unchanged single SEND shape: no head/epoch.
create function pg_temp.batch_send_bare(p_conversation text,p_recipient text,p_message text,p_body text)
returns jsonb language plpgsql as $$
begin
  return public.findback_chat_exchange(auth.uid()::text,current_setting('batch.device'),'SEND',
   jsonb_build_object('conversationId',p_conversation,'recipientId',p_recipient,'messageId',p_message,
    'body',p_body));
end $$;
create function pg_temp.batch_hint_mark() returns bigint language sql as
$$ select coalesce(max(id),0) from pg_temp.batch_hints $$;
-- Private wake queue readers, so deltas can be measured around each call.
create function pg_temp.batch_wake_count(p_recipient text) returns bigint
language sql stable security definer set search_path=public,pg_temp as
$$ select count(*) from public.chat_external_wakes where recipient_id=p_recipient $$;
create function pg_temp.batch_wake_last(p_recipient text) returns text
language sql stable security definer set search_path=public,pg_temp as
$$ select w.message_id from public.chat_external_wakes w where w.recipient_id=p_recipient
    order by w.created_at desc,w.message_id desc limit 1 $$;

grant execute on function
 pg_temp.batch_id(integer),pg_temp.batch_claim(text,text),pg_temp.batch_enroll(text),
 pg_temp.batch_register(text),pg_temp.batch_head(text),pg_temp.batch_position(text),
 pg_temp.batch_args(text,text,jsonb,jsonb),pg_temp.batch_call(jsonb),
 pg_temp.batch_send(text,text,jsonb,jsonb),pg_temp.batch_state_args(jsonb),
 pg_temp.batch_state(text,text,jsonb,jsonb),pg_temp.batch_outcomes(jsonb),
 pg_temp.batch_count(jsonb),pg_temp.batch_status(jsonb,integer),pg_temp.batch_code(jsonb,integer),
 pg_temp.batch_all(jsonb,text),
 pg_temp.batch_head_pos(jsonb),pg_temp.batch_head_msg(jsonb),
 pg_temp.batch_single(text,text,text,text),pg_temp.batch_single_try(text,text,text,text),
 pg_temp.batch_send_bare(text,text,text,text),pg_temp.batch_hint_mark(),
 pg_temp.batch_wake_count(text),pg_temp.batch_wake_last(text)
 to authenticated;
grant select on pg_temp.batch_hints to authenticated;

-- The cap is characters, so the multibyte acceptance case needs a real
-- two-byte character. Fail loudly instead of silently weakening the probe.
do $$ begin
  if octet_length(chr(233))<>2 then raise exception 'character-cap probe requires a UTF8 database'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- Fixtures: A sends, B is the connected recipient, C owns a separate REQUEST.
-- ---------------------------------------------------------------------------
insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 ('00000000-0000-4000-9955-000000000001','batch_a','batch_a@example.invalid','+8801995500001',1,now(),now()),
 ('00000000-0000-4000-9955-000000000002','batch_b','batch_b@example.invalid','+8801995500002',1,now(),now()),
 ('00000000-0000-4000-9955-000000000003','batch_c','batch_c@example.invalid','+8801995500003',1,now(),now());
insert into auth.users(id,email) select id::uuid,email from public.users
 where username in('batch_a','batch_b','batch_c');
insert into auth.sessions(id,user_id) values
 ('00000000-0000-4000-9955-000000000011','00000000-0000-4000-9955-000000000001'),
 ('00000000-0000-4000-9955-000000000022','00000000-0000-4000-9955-000000000002'),
 ('00000000-0000-4000-9955-000000000033','00000000-0000-4000-9955-000000000003');

insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch) values
 ('batch-9955-connected','00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000002',
  'CONNECTED','00000000-0000-4000-9955-000000000001','batch-request-epoch','batch-connection-epoch'),
 ('batch-9955-request','00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000003',
  'REQUEST','00000000-0000-4000-9955-000000000001','batch-open-request-epoch','batch-open-connection');
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 ('batch-9955-connected','00000000-0000-4000-9955-000000000001','CONNECTED','NONE',null),
 ('batch-9955-connected','00000000-0000-4000-9955-000000000002','CONNECTED','NONE',null),
 ('batch-9955-request','00000000-0000-4000-9955-000000000001','REQUEST','OUTGOING','batch-open-request-epoch'),
 ('batch-9955-request','00000000-0000-4000-9955-000000000003','REQUEST','INCOMING','batch-open-request-epoch');
-- Pin the peer's open-inbox consent off, so a REQUEST-state bypass cannot
-- auto-connect instead of merely inserting.
insert into public.chat_preferences(user_id,open_messages) values
 ('00000000-0000-4000-9955-000000000003',false) on conflict(user_id) do nothing;

-- Synthetic elevated commit models the separately verified Edge signature.
select pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
select pg_temp.batch_enroll('00000000-0000-4000-9955-000000000011');
select pg_temp.batch_claim('00000000-0000-4000-9955-000000000002','00000000-0000-4000-9955-000000000022');
select pg_temp.batch_enroll('00000000-0000-4000-9955-000000000022');
select pg_temp.batch_claim('00000000-0000-4000-9955-000000000003','00000000-0000-4000-9955-000000000033');
select pg_temp.batch_enroll('00000000-0000-4000-9955-000000000033');

set local role authenticated;
do $$ begin
  if pg_temp.batch_register('web') is null then raise exception 'fixture device A did not register'; end if;
end $$;
do $$ begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000002','00000000-0000-4000-9955-000000000022');
  if pg_temp.batch_register('web') is null then raise exception 'fixture device B did not register'; end if;
end $$;
do $$ begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000003','00000000-0000-4000-9955-000000000033');
  if pg_temp.batch_register('web') is null then raise exception 'fixture device C did not register'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 1. Three fresh texts: object shape, input order, head advances by the number
--    of ACCEPTED items, one coalesced content-free hint per participant, and
--    one external wake naming the oldest accepted message.
-- ---------------------------------------------------------------------------
do $$
declare v_args jsonb; v_res jsonb; v_head0 jsonb; v_claim bigint; v_mark bigint;
  v_wakes0 bigint; v_n integer;
begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_head0:=pg_temp.batch_head('batch-9955-connected');
  perform set_config('batch.head0',v_head0::text,true);
  v_claim:=round(extract(epoch from clock_timestamp())*1000)::bigint-5000;
  perform set_config('batch.claim101',v_claim::text,true);
  v_args:=pg_temp.batch_args('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(101),'body','BODYTOKEN-alpha-9955',
     'createdAt',v_claim::text),
    jsonb_build_object('messageId',pg_temp.batch_id(102),'body','BODYTOKEN-bravo-9955'),
    jsonb_build_object('messageId',pg_temp.batch_id(103),'body','BODYTOKEN-charlie-9955')),'{}');
  -- expectedHead is only an observation: a fabricated serverTime must be ignored.
  v_args:=jsonb_set(v_args,'{expectedHead,serverTime}','0');
  v_mark:=pg_temp.batch_hint_mark();
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_call(v_args);
  if jsonb_typeof(v_res) is distinct from 'object' then
    raise exception 'SEND_BATCH must return an object, got %',v_res; end if;
  if pg_temp.batch_count(v_res)<>3 then
    raise exception 'SEND_BATCH must return three ordered outcomes, got %',v_res; end if;
  for i in 0..2 loop
    if pg_temp.batch_outcomes(v_res)->i->>'messageId'
     is distinct from (v_args->'messages'->i->>'messageId') then
      raise exception 'outcome % is not the input item: %',i,v_res; end if;
    if pg_temp.batch_status(v_res,i) is distinct from 'ACCEPTED' then
      raise exception 'outcome % is not ACCEPTED: %',i,v_res; end if;
  end loop;
  if pg_temp.batch_head_pos(v_res) is distinct from (v_head0->>'position')::bigint+3
   or pg_temp.batch_head_msg(v_res) is distinct from (v_head0->>'messageHead')::bigint+3 then
    raise exception 'batch head did not advance by three ACCEPTED items: % -> %',v_head0,v_res->'head'; end if;
  if pg_temp.batch_position('batch-9955-connected')<>pg_temp.batch_head_pos(v_res) then
    raise exception 'returned head is not the server observation'; end if;
  select count(*) into v_n from pg_temp.batch_hints where id>v_mark;
  if v_n<>2 then
    raise exception 'three-message batch must coalesce to two hints (one per participant), got %',v_n; end if;
  if exists(select 1 from pg_temp.batch_hints where id>v_mark
   and topic not in('notification:00000000-0000-4000-9955-000000000001',
    'notification:00000000-0000-4000-9955-000000000002')) then
    raise exception 'batch hint reached a non-participant'; end if;
  if not exists(select 1 from pg_temp.batch_hints where id>v_mark
   and topic='notification:00000000-0000-4000-9955-000000000001')
   or not exists(select 1 from pg_temp.batch_hints where id>v_mark
   and topic='notification:00000000-0000-4000-9955-000000000002') then
    raise exception 'batch lost a participant foreground hint'; end if;
  if exists(select 1 from pg_temp.batch_hints where id>v_mark
   and (payload ? 'body' or payload::text like '%BODYTOKEN%')) then
    raise exception 'foreground hint carried message content'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0<>1 then
    raise exception 'accepted batch must enqueue one external wake, got %',
     pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002')
   is distinct from pg_temp.batch_id(101) then
    raise exception 'batch wake must name the oldest accepted message, got %',
     pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002'); end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. Exact replay with the original (now stale) head yields REPLAY and moves
--    nothing. A mixed replay+new batch keeps input order and advances the head
--    by exactly one.
-- ---------------------------------------------------------------------------
do $$
declare v_args jsonb; v_res jsonb; v_head jsonb; v_mark bigint; v_wakes0 bigint; v_n integer;
begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_args:=pg_temp.batch_args('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(101),'body','BODYTOKEN-alpha-9955',
     'createdAt',current_setting('batch.claim101')),
    jsonb_build_object('messageId',pg_temp.batch_id(102),'body','BODYTOKEN-bravo-9955'),
    jsonb_build_object('messageId',pg_temp.batch_id(103),'body','BODYTOKEN-charlie-9955')),'{}');
  v_args:=jsonb_set(v_args,'{expectedHead}',current_setting('batch.head0')::jsonb);
  v_args:=jsonb_set(v_args,'{expectedHead,serverTime}','0');
  v_head:=pg_temp.batch_head('batch-9955-connected');
  if (v_head->>'position')::bigint<=(current_setting('batch.head0')::jsonb->>'position')::bigint then
    raise exception 'replay head was not stale'; end if;
  v_mark:=pg_temp.batch_hint_mark();
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_call(v_args);
  if pg_temp.batch_count(v_res)<>3 then
    raise exception 'exact replay did not return three outcomes: %',v_res; end if;
  if not pg_temp.batch_all(v_res,'REPLAY') then
    raise exception 'exact replay with a stale head did not return REPLAY: %',v_res; end if;
  if pg_temp.batch_head_pos(v_res) is distinct from (v_head->>'position')::bigint then
    raise exception 'exact replay advanced the returned head'; end if;
  if pg_temp.batch_position('batch-9955-connected')<>(v_head->>'position')::bigint then
    raise exception 'exact replay appended a position'; end if;
  select count(*) into v_n from pg_temp.batch_hints where id>v_mark;
  if v_n<>0 then raise exception 'exact replay emitted % foreground hints',v_n; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')<>v_wakes0 then
    raise exception 'exact replay enqueued an external wake'; end if;

  -- A retry that also introduces one new id keeps input order: REPLAY then ACCEPTED.
  v_head:=pg_temp.batch_head('batch-9955-connected');
  v_mark:=pg_temp.batch_hint_mark();
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(101),'body','BODYTOKEN-alpha-9955'),
    jsonb_build_object('messageId',pg_temp.batch_id(104),'body','BODYTOKEN-delta-9955')),'{}');
  if pg_temp.batch_count(v_res)<>2
   or pg_temp.batch_status(v_res,0) is distinct from 'REPLAY'
   or pg_temp.batch_status(v_res,1) is distinct from 'ACCEPTED' then
    raise exception 'mixed replay/new batch lost ordered statuses: %',v_res; end if;
  if pg_temp.batch_head_pos(v_res) is distinct from (v_head->>'position')::bigint+1 then
    raise exception 'mixed batch head did not advance by exactly one: %',v_res; end if;
  if pg_temp.batch_position('batch-9955-connected')<>(v_head->>'position')::bigint+1 then
    raise exception 'mixed batch did not append exactly one position'; end if;
  select count(*) into v_n from pg_temp.batch_hints where id>v_mark;
  if v_n<>2 then raise exception 'mixed batch must emit two coalesced hints, got %',v_n; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0<>1 then
    raise exception 'mixed batch must enqueue exactly one external wake'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002')
   is distinct from pg_temp.batch_id(104) then
    raise exception 'mixed batch wake must name the newly accepted message'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. A stored id with a different payload is CONFLICT with a code and never
--    rewrites the body. A colliding id from another conversation is CONFLICT
--    too and inserts nothing.
-- ---------------------------------------------------------------------------
do $$
declare v_res jsonb; v_head jsonb; v_mark bigint; v_wakes0 bigint; v_n integer;
begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_head:=pg_temp.batch_head('batch-9955-connected');
  v_mark:=pg_temp.batch_hint_mark();
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(101),
    'body','BODYTOKEN-recast-9955')),'{}');
  if pg_temp.batch_count(v_res)<>1 then
    raise exception 'recast did not return one outcome: %',v_res; end if;
  if pg_temp.batch_status(v_res,0) is distinct from 'CONFLICT' then
    raise exception 'recast was not CONFLICT: %',v_res; end if;
  if pg_temp.batch_code(v_res,0) is distinct from 'MESSAGE_ID_CONFLICT' then
    raise exception 'recast conflict carries no MESSAGE_ID_CONFLICT code: %',v_res; end if;
  if pg_temp.batch_head_pos(v_res) is distinct from (v_head->>'position')::bigint then
    raise exception 'recast advanced the returned head'; end if;
  if pg_temp.batch_position('batch-9955-connected')<>(v_head->>'position')::bigint then
    raise exception 'recast appended a position'; end if;
  select count(*) into v_n from pg_temp.batch_hints where id>v_mark;
  if v_n<>0 then raise exception 'recast emitted % foreground hints',v_n; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')<>v_wakes0 then
    raise exception 'recast enqueued an external wake'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. Existing single SEND is unchanged, and a stale head cannot insert a new id
--    while an accepted id still replays through SEND without a head.
-- ---------------------------------------------------------------------------
do $$
declare v_head jsonb; v_args jsonb; v_res jsonb; v_sent jsonb; v_expected bigint;
  v_wakes0 bigint;
begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_head:=pg_temp.batch_head('batch-9955-connected');
  v_expected:=(v_head->>'position')::bigint+1;
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_sent:=pg_temp.batch_single('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   pg_temp.batch_id(201),'BODYTOKEN-single-9955');
  if v_sent#>>'{}' is distinct from pg_temp.batch_id(201) then
    raise exception 'single SEND no longer returns the accepted id string: %',v_sent; end if;
  if pg_temp.batch_position('batch-9955-connected')<>v_expected then
    raise exception 'single SEND did not commit exactly one message'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0<>1 then
    raise exception 'single SEND must still enqueue one wake per message'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002')
   is distinct from pg_temp.batch_id(201) then
    raise exception 'single SEND wake did not name its own message'; end if;

  -- 202 was never accepted; the head from before 201 is stale for new work.
  v_args:=pg_temp.batch_args('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(202),'body','BODYTOKEN-stale-head-9955')),'{}');
  v_args:=jsonb_set(v_args,'{expectedHead}',v_head);
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_call(v_args);
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'REFUSED'
   or pg_temp.batch_code(v_res,0) is distinct from 'STALE_HEAD' then
    raise exception 'stale head did not REFUSE with STALE_HEAD: %',v_res; end if;
  if pg_temp.batch_head_pos(v_res) is distinct from (v_head->>'position')::bigint+1 then
    raise exception 'stale-head refusal did not return the current head'; end if;
  if pg_temp.batch_position('batch-9955-connected')<>v_expected then
    raise exception 'stale-head batch inserted a new message'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')<>v_wakes0 then
    raise exception 'stale-head refusal enqueued a wake'; end if;

  -- A lost-response retry of an accepted id is still idempotent through SEND.
  v_sent:=pg_temp.batch_single('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   pg_temp.batch_id(201),'BODYTOKEN-single-9955');
  if v_sent#>>'{}' is distinct from pg_temp.batch_id(201) then
    raise exception 'single SEND replay broke: %',v_sent; end if;
  if pg_temp.batch_position('batch-9955-connected')<>v_expected then
    raise exception 'single SEND replay appended a message'; end if;

  -- A batch-accepted id replays through bare SEND: the accepted-ID bypass is intact.
  v_sent:=pg_temp.batch_send_bare('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   pg_temp.batch_id(104),'BODYTOKEN-delta-9955');
  if v_sent#>>'{}' is distinct from pg_temp.batch_id(104) then
    raise exception 'batch-accepted id is not replayable through SEND: %',v_sent; end if;

  -- Single SEND recast still raises and keeps the body.
  if pg_temp.batch_single_try('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   pg_temp.batch_id(201),'BODYTOKEN-recast-single-9955') is not null then
    raise exception 'single SEND recast was accepted'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5. REQUEST is a hard fence for the non-initiator; the initiator's batch can
--    only carry the same first approach single SEND already allows, without
--    bypassing consent. After ACCEPT, a stale epoch cannot be recast into the
--    new connection.
-- ---------------------------------------------------------------------------
do $$
declare v_head jsonb; v_e1 text; v_e2 text; v_res jsonb; v_next bigint; v_wakes0 bigint;
begin
  -- The peer, not the initiator, tries to send in REQUEST: one REFUSED item,
  -- nothing inserted, no nudge and no external wake.
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000003','00000000-0000-4000-9955-000000000033');
  v_head:=pg_temp.batch_head('batch-9955-request');
  v_e1:=v_head->>'epoch';
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000001');
  v_res:=pg_temp.batch_send('batch-9955-request','00000000-0000-4000-9955-000000000001',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(301),
    'body','BODYTOKEN-request-noninitiator-9955')),'{}');
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'REFUSED'
   or pg_temp.batch_code(v_res,0) is distinct from 'MESSAGE_UNAVAILABLE' then
    raise exception 'REQUEST state admitted the non-initiator: %',v_res; end if;
  if pg_temp.batch_position('batch-9955-request')<>(v_head->>'position')::bigint then
    raise exception 'REQUEST fence mutated the conversation'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000001')<>v_wakes0 then
    raise exception 'REQUEST fence enqueued an external wake'; end if;

  -- The initiator's first approach is the one SEND already allows; consent is
  -- off, so it nudges instead of connecting.
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_head:=pg_temp.batch_head('batch-9955-request');
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000003');
  v_res:=pg_temp.batch_send('batch-9955-request','00000000-0000-4000-9955-000000000003',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(301),
    'body','BODYTOKEN-request-first-9955')),'{}');
  if pg_temp.batch_count(v_res)<>1 or pg_temp.batch_status(v_res,0) is distinct from 'ACCEPTED' then
    raise exception 'initiator first approach was not accepted: %',v_res; end if;
  if pg_temp.batch_position('batch-9955-request')<>(v_head->>'position')::bigint+1 then
    raise exception 'first approach did not append exactly one message'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000003')-v_wakes0<>1 then
    raise exception 'first approach must enqueue one request wake'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000003')
   is distinct from pg_temp.batch_id(301) then
    raise exception 'request wake did not name the first approach'; end if;

  -- The peer accepts; the relationship epoch moves and the connection is warm.
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000003','00000000-0000-4000-9955-000000000033');
  v_head:=pg_temp.batch_head('batch-9955-request');
  perform public.findback_chat_exchange(auth.uid()::text,current_setting('batch.device'),'ACCEPT',
   jsonb_build_object('conversationId','batch-9955-request','expectedEpoch',v_head->>'epoch'));
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_head:=pg_temp.batch_head('batch-9955-request');
  v_e2:=v_head->>'epoch';
  if v_e2 is not distinct from v_e1 then raise exception 'accept did not move the relationship epoch'; end if;

  -- Stale epoch for new ids: REFUSED with STALE_EPOCH, even though the thread is warm.
  v_res:=pg_temp.batch_send('batch-9955-request','00000000-0000-4000-9955-000000000003',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(302),'body','BODYTOKEN-request-stale-9955')),
   jsonb_build_object('expectedEpoch',v_e1));
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'REFUSED'
   or pg_temp.batch_code(v_res,0) is distinct from 'STALE_EPOCH' then
    raise exception 'stale epoch did not REFUSE with STALE_EPOCH: %',v_res; end if;
  if pg_temp.batch_position('batch-9955-request')<>(v_head->>'position')::bigint then
    raise exception 'stale-epoch batch inserted a message'; end if;

  -- Fresh authority is the only way through, and it enqueues one peer wake.
  v_next:=(v_head->>'position')::bigint+1;
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000003');
  v_res:=pg_temp.batch_send('batch-9955-request','00000000-0000-4000-9955-000000000003',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(303),'body','BODYTOKEN-request-fresh-9955')),'{}');
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'ACCEPTED'
   or pg_temp.batch_position('batch-9955-request')<>v_next then
    raise exception 'fresh-epoch batch was not accepted: %',v_res; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000003')-v_wakes0<>1 then
    raise exception 'fresh-epoch batch must enqueue one external wake'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000003')
   is distinct from pg_temp.batch_id(303) then
    raise exception 'request wake did not name the accepted message'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Wrong recipient, wrong epoch, TEXT-only items and malformed envelopes
--    cannot mutate. Per-item refusals keep their siblings; envelope errors are
--    atomic 22023 raises.
-- ---------------------------------------------------------------------------
do $$
declare v_head jsonb; v_res jsonb; v_args jsonb; v_st text; v_msgs jsonb;
  v_wakes0 bigint; v_mark bigint; v_n integer;
begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_head:=pg_temp.batch_head('batch-9955-connected');

  -- A non-covering recipient is not this conversation's peer: 42501, no insert.
  v_st:=pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000003',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(401),'body','BODYTOKEN-wrong-recipient-9955')),'{}');
  if v_st is distinct from '42501' then
    raise exception 'wrong recipient did not raise 42501, got %',v_st; end if;

  -- A plainly wrong epoch is a gate refusal, not a raise.
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(402),'body','BODYTOKEN-wrong-epoch-9955')),
   jsonb_build_object('expectedEpoch',repeat('0',64)));
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'REFUSED'
   or pg_temp.batch_code(v_res,0) is distinct from 'STALE_EPOCH' then
    raise exception 'wrong epoch did not REFUSE with STALE_EPOCH: %',v_res; end if;

  -- TEXT only: a MEDIA item is UNSUPPORTED_MESSAGE_TYPE, inserts nothing and
  -- leaves its TEXT sibling accepted.
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_mark:=pg_temp.batch_hint_mark();
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(403),'body','BODYTOKEN-media-9955','messageType','MEDIA'),
    jsonb_build_object('messageId',pg_temp.batch_id(901),'body','BODYTOKEN-sibling-9955')),'{}');
  if pg_temp.batch_count(v_res)<>2 then
    raise exception 'MEDIA sibling batch did not return two outcomes: %',v_res; end if;
  if pg_temp.batch_status(v_res,0) is distinct from 'REFUSED'
   or pg_temp.batch_code(v_res,0) is distinct from 'UNSUPPORTED_MESSAGE_TYPE' then
    raise exception 'non-TEXT item was not REFUSED/UNSUPPORTED_MESSAGE_TYPE: %',v_res; end if;
  if pg_temp.batch_status(v_res,1) is distinct from 'ACCEPTED' then
    raise exception 'a refused sibling rolled back the accepted item: %',v_res; end if;
  if pg_temp.batch_position('batch-9955-connected')<>(v_head->>'position')::bigint+1 then
    raise exception 'MEDIA refusal did not leave exactly the sibling behind'; end if;
  select count(*) into v_n from pg_temp.batch_hints where id>v_mark;
  if v_n<>2 then raise exception 'MEDIA sibling batch must emit two coalesced hints, got %',v_n; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0<>1 then
    raise exception 'MEDIA sibling batch must enqueue exactly one external wake'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002')
   is distinct from pg_temp.batch_id(901) then
    raise exception 'MEDIA sibling wake must name the accepted sibling'; end if;

  -- A missing body is not a valid TEXT payload: per-item REFUSED, no insert.
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array('{"messageId":"00000000-0000-4000-9955-000000000404","body":null}'::jsonb),'{}');
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'REFUSED'
   or pg_temp.batch_code(v_res,0) is distinct from 'INVALID_MESSAGE' then
    raise exception 'null body was not REFUSED/INVALID_MESSAGE: %',v_res; end if;

  -- An id that belongs to another conversation is a conflict, not a recast.
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(303),
    'body','BODYTOKEN-request-fresh-9955')),'{}');
  if pg_temp.batch_count(v_res)<>1
   or pg_temp.batch_status(v_res,0) is distinct from 'CONFLICT'
   or pg_temp.batch_code(v_res,0) is distinct from 'MESSAGE_ID_CONFLICT' then
    raise exception 'cross-conversation id was not CONFLICT/MESSAGE_ID_CONFLICT: %',v_res; end if;
  if pg_temp.batch_position('batch-9955-connected')<>(v_head->>'position')::bigint+1 then
    raise exception 'a per-item refusal inserted a message'; end if;

  -- Envelope errors are atomic 22023 raises.
  v_args:=pg_temp.batch_args('batch-9955-connected','00000000-0000-4000-9955-000000000002','[]','{}');
  v_args:=jsonb_set(v_args,'{messages}','{}'::jsonb);
  if pg_temp.batch_state_args(v_args) is distinct from '22023' then
    raise exception 'non-array messages did not raise 22023'; end if;
  v_args:=pg_temp.batch_args('batch-9955-connected','00000000-0000-4000-9955-000000000002','[]','{}')-'messages';
  if pg_temp.batch_state_args(v_args) is distinct from '22023' then
    raise exception 'missing messages did not raise 22023'; end if;
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002','[]','{}')
   is distinct from '22023' then raise exception 'empty batch did not raise 22023'; end if;

  select jsonb_agg(jsonb_build_object('messageId',pg_temp.batch_id(n),'body','bulk9955-over-'||n) order by n)
   into v_msgs from generate_series(841,891) n;
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',v_msgs,'{}')
   is distinct from '22023' then raise exception '51-message batch did not raise 22023'; end if;

  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(601),'body','BODYTOKEN-dup-first-9955'),
    jsonb_build_object('messageId',pg_temp.batch_id(601),'body','BODYTOKEN-dup-second-9955'),
    jsonb_build_object('messageId',pg_temp.batch_id(602),'body','BODYTOKEN-dup-sibling-9955')),'{}')
   is distinct from '22023' then raise exception 'duplicate ids did not raise 22023'; end if;

  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId','not-a-uuid','body','x')),'{}')
   is distinct from '22023' then raise exception 'invalid id did not raise 22023'; end if;
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('body','no id')),'{}')
   is distinct from '22023' then raise exception 'missing id did not raise 22023'; end if;
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array('not-a-message'),'{}')
   is distinct from '22023' then raise exception 'non-object item did not raise 22023'; end if;

  if pg_temp.batch_position('batch-9955-connected')<>(v_head->>'position')::bigint+1 then
    raise exception 'a malformed envelope inserted a message'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7. Character caps. The combined cap is length(body), not octets: two 50000
--    character e-acute bodies are 200000 bytes but exactly 100000 characters.
-- ---------------------------------------------------------------------------
do $$
declare v_res jsonb; v_msgs jsonb; v_p0 bigint; v_p1 bigint; v_wakes0 bigint; v_i integer;
begin
  perform pg_temp.batch_claim('00000000-0000-4000-9955-000000000001','00000000-0000-4000-9955-000000000011');
  v_p0:=pg_temp.batch_position('batch-9955-connected');

  -- 3x70000 = 210000 characters.
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(701),'body',repeat('a',70000)),
    jsonb_build_object('messageId',pg_temp.batch_id(702),'body',repeat('a',70000)),
    jsonb_build_object('messageId',pg_temp.batch_id(703),'body',repeat('a',70000))),'{}')
   is distinct from '22023' then raise exception '3x70000 characters did not raise 22023'; end if;

  -- 2x60000 = 120000 characters, over the combined cap even though each item is
  -- inside the per-message bound.
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(711),'body',repeat('b',60000)),
    jsonb_build_object('messageId',pg_temp.batch_id(712),'body',repeat('b',60000))),'{}')
   is distinct from '22023' then raise exception '2x60000 characters did not raise 22023'; end if;

  -- Over the combined cap by exactly one character.
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(721),'body',repeat('c',100000)),
    jsonb_build_object('messageId',pg_temp.batch_id(722),'body',repeat('d',100000)),
    jsonb_build_object('messageId',pg_temp.batch_id(723),'body','e')),'{}')
   is distinct from '22023' then raise exception '100000+100000+1 did not raise 22023'; end if;

  -- The per-message bound is still 100000 characters, and it is also over the
  -- combined cap, so the envelope rejects it before any item runs.
  if pg_temp.batch_state('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(731),'body',repeat('f',100001))),'{}')
   is distinct from '22023' then raise exception '100001-character message did not raise 22023'; end if;

  if pg_temp.batch_position('batch-9955-connected')<>v_p0 then
    raise exception 'an atomically rejected batch inserted a message'; end if;

  -- Exactly 100000 characters in two multibyte bodies is accepted, which a
  -- byte-counted cap would refuse (200000 octets).
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(
    jsonb_build_object('messageId',pg_temp.batch_id(801),'body',repeat(chr(233),50000)),
    jsonb_build_object('messageId',pg_temp.batch_id(802),'body',repeat(chr(233),50000))),'{}');
  if pg_temp.batch_count(v_res)<>2 or not pg_temp.batch_all(v_res,'ACCEPTED') then
    raise exception 'two 50000-character bodies were not accepted: %',v_res; end if;
  if pg_temp.batch_head_pos(v_res) is distinct from v_p0+2 then
    raise exception 'multibyte batch did not advance the head by two'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0<>1 then
    raise exception 'multibyte batch must enqueue exactly one external wake'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002')
   is distinct from pg_temp.batch_id(801) then
    raise exception 'multibyte wake must name the oldest accepted message'; end if;

  -- Exactly 100000 characters in one body is accepted, untouched.
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',
   jsonb_build_array(jsonb_build_object('messageId',pg_temp.batch_id(803),'body',repeat('z',100000))),'{}');
  if pg_temp.batch_count(v_res)<>1 or pg_temp.batch_status(v_res,0) is distinct from 'ACCEPTED' then
    raise exception 'exactly 100000 characters was not accepted: %',v_res; end if;

  -- Exactly 50 items, accepted in order.
  v_p1:=pg_temp.batch_position('batch-9955-connected');
  select jsonb_agg(jsonb_build_object('messageId',pg_temp.batch_id(n),'body','bulk9955-'||n) order by n)
   into v_msgs from generate_series(501,550) n;
  v_wakes0:=pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002');
  v_res:=pg_temp.batch_send('batch-9955-connected','00000000-0000-4000-9955-000000000002',v_msgs,'{}');
  if pg_temp.batch_count(v_res)<>50 then
    raise exception '50-message batch did not return 50 outcomes: %',v_res; end if;
  for v_i in 0..49 loop
    if pg_temp.batch_status(v_res,v_i) is distinct from 'ACCEPTED'
     or pg_temp.batch_outcomes(v_res)->v_i->>'messageId' is distinct from pg_temp.batch_id(501+v_i) then
      raise exception '50-message order lost at %',v_i; end if;
  end loop;
  if pg_temp.batch_head_pos(v_res) is distinct from v_p1+50 then
    raise exception '50-message batch head did not advance by fifty'; end if;
  if pg_temp.batch_wake_count('00000000-0000-4000-9955-000000000002')-v_wakes0<>1 then
    raise exception '50-message batch must still enqueue exactly one external wake'; end if;
  if pg_temp.batch_wake_last('00000000-0000-4000-9955-000000000002')
   is distinct from pg_temp.batch_id(501) then
    raise exception '50-message wake must name the oldest accepted message'; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 8. Durable state: exactly the accepted rows, in order, with preserved payload;
--    nothing from any refused envelope; authority rows untouched; no hint
--    content; no receipts; no read progress; no second client endpoint.
-- ---------------------------------------------------------------------------
reset role;
do $$
declare v_claim bigint; v_ids text[]; v_bulk text[]; v_expect text[]; v_actual text[];
  v_state text; v_nudged boolean; v_init text;
begin
  v_claim:=current_setting('batch.claim101')::bigint;

  -- Refused ids never landed.
  select array_agg(pg_temp.batch_id(n)) into v_ids
   from unnest(array[202,302,401,402,403,404,601,602,
    701,702,703,711,712,721,722,723,731]::int[]) n;
  v_ids:=v_ids||(select array_agg(pg_temp.batch_id(n)) from generate_series(841,891) n);
  if exists(select 1 from public.chat_messages where id=any(v_ids)) then
    raise exception 'a refused batch id was inserted: %',
     (select string_agg(id,',' order by id) from public.chat_messages where id=any(v_ids)); end if;

  -- The accepted set is exactly the ordered batch plus the single SEND, with no
  -- total count to re-tune when fixture setup changes.
  select array_agg(pg_temp.batch_id(n)) into v_bulk from generate_series(501,550) n;
  v_expect:=array[pg_temp.batch_id(101),pg_temp.batch_id(102),pg_temp.batch_id(103),
    pg_temp.batch_id(104),pg_temp.batch_id(201)]::text[]||v_bulk
    ||array[pg_temp.batch_id(801),pg_temp.batch_id(802),pg_temp.batch_id(803),
      pg_temp.batch_id(901)]::text[];
  select array_agg(m.id order by m.id) into v_actual from public.chat_messages m
   where m.conversation_id='batch-9955-connected';
  if v_actual is distinct from (select array_agg(x order by x) from unnest(v_expect) x) then
    raise exception 'connected conversation holds an unexpected message set: %',v_actual; end if;

  select array_agg(m.id order by m.id) into v_actual from public.chat_messages m
   where m.conversation_id='batch-9955-request';
  if v_actual is distinct from array[pg_temp.batch_id(301),pg_temp.batch_id(303)] then
    raise exception 'request conversation holds an unexpected message set: %',v_actual; end if;

  -- Payload preservation and no truncation.
  if (select body from public.chat_messages where id=pg_temp.batch_id(101)) is distinct from 'BODYTOKEN-alpha-9955'
   or (select body from public.chat_messages where id=pg_temp.batch_id(102)) is distinct from 'BODYTOKEN-bravo-9955'
   or (select body from public.chat_messages where id=pg_temp.batch_id(103)) is distinct from 'BODYTOKEN-charlie-9955'
   or (select body from public.chat_messages where id=pg_temp.batch_id(104)) is distinct from 'BODYTOKEN-delta-9955'
   or (select body from public.chat_messages where id=pg_temp.batch_id(201)) is distinct from 'BODYTOKEN-single-9955'
   or (select body from public.chat_messages where id=pg_temp.batch_id(901)) is distinct from 'BODYTOKEN-sibling-9955' then
    raise exception 'accepted batch payload was not preserved'; end if;
  if (select body from public.chat_messages where id=pg_temp.batch_id(301)) is distinct from 'BODYTOKEN-request-first-9955'
   or (select body from public.chat_messages where id=pg_temp.batch_id(303)) is distinct from 'BODYTOKEN-request-fresh-9955' then
    raise exception 'request conversation payload was not preserved'; end if;
  -- The request-origin first approach keeps its provenance and is never
  -- receipt-eligible in the later connection.
  if (select first_approach from public.chat_messages where id=pg_temp.batch_id(301)) is distinct from true
   or (select receipt_connection_epoch from public.chat_messages where id=pg_temp.batch_id(301)) is not null then
    raise exception 'first approach lost its request provenance'; end if;
  if (select body from public.chat_messages where id=pg_temp.batch_id(501)) is distinct from 'bulk9955-501'
   or (select body from public.chat_messages where id=pg_temp.batch_id(550)) is distinct from 'bulk9955-550' then
    raise exception 'bulk payload or order was not preserved'; end if;
  if (select length(body) from public.chat_messages where id=pg_temp.batch_id(801))<>50000
   or (select length(body) from public.chat_messages where id=pg_temp.batch_id(802))<>50000
   or (select octet_length(body) from public.chat_messages where id=pg_temp.batch_id(801))<>100000
   or (select length(body) from public.chat_messages where id=pg_temp.batch_id(803))<>100000 then
    raise exception 'a character-bound message was truncated or transcoded'; end if;

  -- Independent identities, sender and type.
  if exists(select 1 from public.chat_messages
   where conversation_id in('batch-9955-connected','batch-9955-request')
    and (sender_id<>'00000000-0000-4000-9955-000000000001' or message_type<>'TEXT' or body='')) then
    raise exception 'batch committed a non-TEXT, foreign or empty message'; end if;

  -- Array order is insertion order.
  if (select event_sequence from public.chat_messages where id=pg_temp.batch_id(101))
   >= (select event_sequence from public.chat_messages where id=pg_temp.batch_id(102))
   or (select event_sequence from public.chat_messages where id=pg_temp.batch_id(102))
   >= (select event_sequence from public.chat_messages where id=pg_temp.batch_id(103))
   or (select event_sequence from public.chat_messages where id=pg_temp.batch_id(801))
   >= (select event_sequence from public.chat_messages where id=pg_temp.batch_id(802)) then
    raise exception 'array order was not preserved as insertion order'; end if;

  -- createdAt travelled only where the client supplied it.
  if (select round(extract(epoch from client_sent_at)*1000)::bigint from public.chat_messages
   where id=pg_temp.batch_id(101)) is distinct from v_claim then
    raise exception 'batch dropped the client composition instant'; end if;
  if (select client_sent_at from public.chat_messages where id=pg_temp.batch_id(102)) is not null then
    raise exception 'batch invented a composition instant'; end if;

  -- The REQUEST conversation: the non-initiator's batch inserted nothing, the
  -- initiator's first approach nudged without auto-connecting, and accept then
  -- moved it to CONNECTED with authority intact.
  select state,request_nudged,initiated_by into v_state,v_nudged,v_init
   from public.chat_conversations where id='batch-9955-request';
  if v_state<>'CONNECTED' or not v_nudged or v_init is distinct from '00000000-0000-4000-9955-000000000001' then
    raise exception 'request fence changed conversation authority: % % %',v_state,v_nudged,v_init; end if;

  -- No foreground hint anywhere ever carried a body or reached a stranger.
  if exists(select 1 from pg_temp.batch_hints
   where payload ? 'body' or payload::text like '%BODYTOKEN%' or payload::text like '%bulk9955%'
    or octet_length(payload::text)>=512) then
    raise exception 'a foreground hint carried message content'; end if;
  if exists(select 1 from pg_temp.batch_hints where topic not like 'notification:%') then
    raise exception 'batch hint used an unexpected topic'; end if;

  -- A send manufactures no delivery receipt and never advances read progress.
  if exists(select 1 from public.chat_member_state
   where conversation_id in('batch-9955-connected','batch-9955-request')
    and (read_through<>0 or read_context is not null)) then
    raise exception 'a batch send fabricated delivery receipts'; end if;

  -- Every external wake names a message its recipient can see in that same
  -- conversation, only the two expected kinds appear (a request wake for the
  -- first approach, connected wakes otherwise), and the author never receives
  -- one. Per-call deltas above already pin "one row per batch".
  if exists(select 1 from public.chat_external_wakes w
   where not exists(select 1 from public.chat_messages m
    join public.chat_message_audience a on a.message_id=m.id and a.user_id=w.recipient_id
    where m.id=w.message_id and m.conversation_id=w.conversation_id and m.unsent_at is null)) then
    raise exception 'an external wake references a message its recipient cannot see'; end if;
  if exists(select 1 from public.chat_external_wakes
   where kind not in('CHAT_CONNECTED','CHAT_REQUEST')) then
    raise exception 'a batch wake used an unexpected kind'; end if;
  if exists(select 1 from public.chat_external_wakes
   where recipient_id='00000000-0000-4000-9955-000000000001') then
    raise exception 'the author received an external wake'; end if;

  -- One canonical client endpoint: no separately granted batch RPC.
  if exists(select 1 from pg_proc p where p.pronamespace='public'::regnamespace
   and p.proname in('findback_chat_send_batch_internal','findback_chat_batch_head_internal',
    'findback_chat_send_item_internal','findback_chat_send_internal')
   and has_function_privilege('authenticated',p.oid,'EXECUTE')) then
    raise exception 'a private batch or send helper is client-executable'; end if;
  if exists(select 1 from pg_proc p where p.pronamespace='public'::regnamespace
   and p.proname like '%send%batch%' and has_function_privilege('authenticated',p.oid,'EXECUTE')) then
    raise exception 'SEND_BATCH is exposed as a second client endpoint'; end if;
  if not has_function_privilege('authenticated','public.findback_chat_exchange(text,text,text,jsonb)','EXECUTE')
   or has_function_privilege('anon','public.findback_chat_exchange(text,text,text,jsonb)','EXECUTE') then
    raise exception 'canonical exchange grants changed'; end if;
end $$;

select 'PASS chat SEND_BATCH: object shape, ordered outcomes, character caps, TEXT-only items, per-batch wakes, hard authority fences' as result;
rollback;
