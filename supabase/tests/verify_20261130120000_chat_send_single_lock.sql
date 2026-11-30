-- Behavioural contract for 20261130120000_chat_send_single_lock.sql.
--
-- Run on the disposable full-chain SQL fixture:
--   node scripts/sql-behavior.mjs --apply-chain \
--     --probe supabase/tests/verify_20261130120000_chat_send_single_lock.sql
--
-- Synthetic accounts and devices only; every write rolls back. This proves the
-- outcomes a single SEND keeps after the send path stops re-reading what it
-- already holds: the same accepted id, the same audience/mailbox/wake rows, one
-- publication position per participant, the same 40001/42501 answers, and a
-- replay that still ignores the head contract.
--
-- Statement count is NOT asserted here. The CI container does not load
-- pg_stat_statements and leaves track_functions off, so no probe can observe it;
-- the reduction is source-level evidence (seven fewer written statements on the
-- CONNECTED path, eight counting the bypassed `findback_chat_send_internal`
-- call). This file pins the behaviour those removed statements used to establish.
begin;

create function pg_temp.lock_check(p_name text,p_passed boolean) returns void
language plpgsql as $$
begin
 if not coalesce(p_passed,false) then raise exception 'failed check: %',p_name; end if;
end $$;
create function pg_temp.lock_claim(p_user text,p_session text) returns void language plpgsql as $$
begin
 perform set_config('request.jwt.claim.sub',p_user,true);
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',p_session)::text,true);
end $$;
create function pg_temp.lock_id(n int) returns text language sql immutable as $$
 select '00000000-0000-4000-9976-'||lpad(n::text,12,'0')
$$;
create function pg_temp.lock_session(n int) returns uuid language sql immutable as $$
 select ('00000000-0000-4000-9977-'||lpad(n::text,12,'0'))::uuid
$$;
create function pg_temp.lock_device(n int) returns text language sql immutable as $$
 select '00000000-0000-4000-9978-'||lpad(n::text,12,'0')
$$;
grant execute on function pg_temp.lock_check(text,boolean),pg_temp.lock_claim(text,text),
 pg_temp.lock_id(int),pg_temp.lock_session(int),pg_temp.lock_device(int) to authenticated;

insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (pg_temp.lock_id(1),'lock_a','lock_a@example.invalid','+8801997600001',1,now(),now()),
 (pg_temp.lock_id(2),'lock_b','lock_b@example.invalid','+8801997600002',1,now(),now());
insert into auth.users(id,email)
 select id::uuid,email from public.users where id in (pg_temp.lock_id(1),pg_temp.lock_id(2));
insert into auth.sessions(id,user_id) values
 (pg_temp.lock_session(1),pg_temp.lock_id(1)::uuid),
 (pg_temp.lock_session(2),pg_temp.lock_id(2)::uuid);
insert into public.chat_devices(user_id,device_id,platform,public_key,auth_session_id,enrollment_generation) values
 (pg_temp.lock_id(1),pg_temp.lock_device(1),'web','04'||repeat('ab',64),pg_temp.lock_session(1),pg_temp.lock_session(1)),
 (pg_temp.lock_id(2),pg_temp.lock_device(2),'web','04'||repeat('ab',64),pg_temp.lock_session(2),pg_temp.lock_session(2));
insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch) values
 ('lock-9976-connected',pg_temp.lock_id(1),pg_temp.lock_id(2),'CONNECTED',pg_temp.lock_id(1),
  'lock-9976-request','lock-9976-connection');
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 ('lock-9976-connected',pg_temp.lock_id(1),'CONNECTED','NONE',null),
 ('lock-9976-connected',pg_temp.lock_id(2),'CONNECTED','NONE',null);

-- ---------------------------------------------------------------------------
-- Happy path, the two replays, and the recipient's own head, as the client does.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.lock_claim(pg_temp.lock_id(1),pg_temp.lock_session(1)::text);
select set_config('lock.head0',public.findback_chat_exchange(pg_temp.lock_id(1),
 pg_temp.lock_device(1),'HEAD',jsonb_build_object('conversationId','lock-9976-connected'))::text,true);
select set_config('lock.send1',public.findback_chat_exchange(pg_temp.lock_id(1),
 pg_temp.lock_device(1),'SEND',jsonb_build_object(
  'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
  'messageId',pg_temp.lock_id(101),'body','single lock send','messageType','TEXT',
  'expectedEpoch',current_setting('lock.head0')::jsonb->>'epoch',
  'expectedHead',current_setting('lock.head0')::jsonb))::text,true);
select set_config('lock.head_a1',public.findback_chat_exchange(pg_temp.lock_id(1),
 pg_temp.lock_device(1),'HEAD',jsonb_build_object('conversationId','lock-9976-connected'))::text,true);
-- A replay of an accepted id is still accepted without the head contract: the
-- first one sends the head the sender had BEFORE its own accepted message, the
-- second omits `expectedHead` entirely.
select set_config('lock.replay1',public.findback_chat_exchange(pg_temp.lock_id(1),
 pg_temp.lock_device(1),'SEND',jsonb_build_object(
  'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
  'messageId',pg_temp.lock_id(101),'body','single lock send','messageType','TEXT',
  'expectedEpoch',current_setting('lock.head0')::jsonb->>'epoch',
  'expectedHead',current_setting('lock.head0')::jsonb))::text,true);
select set_config('lock.replay2',public.findback_chat_exchange(pg_temp.lock_id(1),
 pg_temp.lock_device(1),'SEND',jsonb_build_object(
  'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
  'messageId',pg_temp.lock_id(101),'body','single lock send','messageType','TEXT',
  'expectedEpoch',current_setting('lock.head0')::jsonb->>'epoch'))::text,true);
select set_config('lock.head_a2',public.findback_chat_exchange(pg_temp.lock_id(1),
 pg_temp.lock_device(1),'HEAD',jsonb_build_object('conversationId','lock-9976-connected'))::text,true);
select pg_temp.lock_claim(pg_temp.lock_id(2),pg_temp.lock_session(2)::text);
select set_config('lock.head_b',public.findback_chat_exchange(pg_temp.lock_id(2),
 pg_temp.lock_device(2),'HEAD',jsonb_build_object('conversationId','lock-9976-connected'))::text,true);
reset role;

select pg_temp.lock_check('send returns the accepted client id',
 current_setting('lock.send1')::jsonb#>>'{}'=pg_temp.lock_id(101));
select pg_temp.lock_check('send keeps one audience row and one mailbox row per participant',
 (select count(*)=2 from public.chat_message_audience where message_id=pg_temp.lock_id(101))
 and (select count(*)=2 from public.chat_mailbox where message_id=pg_temp.lock_id(101)));
select pg_temp.lock_check('send keeps one external wake, for the recipient only',
 (select count(*)=1 from public.chat_external_wakes where message_id=pg_temp.lock_id(101)
   and recipient_id=pg_temp.lock_id(2)));
select pg_temp.lock_check('send advances the author head by exactly one',
 (current_setting('lock.head_a1')::jsonb->>'position')::bigint=1);
select pg_temp.lock_check('the SEND branch still arms the 250ms lock wait',
 current_setting('lock_timeout')='250ms');
select pg_temp.lock_check('a replay with a stale head returns the same id',
 current_setting('lock.replay1')::jsonb#>>'{}'=pg_temp.lock_id(101));
select pg_temp.lock_check('a replay without expectedHead returns the same id',
 current_setting('lock.replay2')::jsonb#>>'{}'=pg_temp.lock_id(101));
select pg_temp.lock_check('replays neither insert nor move the author head',
 (current_setting('lock.head_a2')::jsonb->>'position')::bigint=1
 and (select count(*)=1 from public.chat_messages where id=pg_temp.lock_id(101)));
select pg_temp.lock_check('the accepted message reached the recipient head',
 (current_setting('lock.head_b')::jsonb->>'position')::bigint=1);

-- ---------------------------------------------------------------------------
-- Refusals and the compatibility wrapper. The exchange is executable by
-- `authenticated`; the send owner and the enqueue are not.
-- ---------------------------------------------------------------------------
do $$
declare c public.chat_conversations%rowtype; v_pos bigint; v_stale jsonb; v_id text;
begin
 perform set_config('request.jwt.claim.sub',pg_temp.lock_id(1),true);
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',pg_temp.lock_session(1))::text,true);
 select * into c from public.chat_conversations where id='lock-9976-connected';
 v_stale:=current_setting('lock.head0')::jsonb;

 -- A stale observation object is the pre-existing 40001 and writes nothing.
 begin
  perform public.findback_chat_exchange(pg_temp.lock_id(1),pg_temp.lock_device(1),'SEND',jsonb_build_object(
   'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
   'messageId',pg_temp.lock_id(103),'body','stale head','messageType','TEXT',
   'expectedEpoch',current_setting('lock.head_b')::jsonb->>'epoch','expectedHead',v_stale));
  raise exception 'a stale expectedHead object was accepted';
 exception when sqlstate '40001' then null; end;
 assert not exists(select 1 from public.chat_messages where id=pg_temp.lock_id(103)),
  'a stale head wrote a message';

 -- A missing observation is still refused: a new message needs a head.
 begin
  perform public.findback_chat_exchange(pg_temp.lock_id(1),pg_temp.lock_device(1),'SEND',jsonb_build_object(
   'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
   'messageId',pg_temp.lock_id(104),'body','no head','messageType','TEXT',
   'expectedEpoch',current_setting('lock.head_b')::jsonb->>'epoch'));
  raise exception 'a missing expectedHead was accepted';
 exception when sqlstate '40001' then null; end;
 assert not exists(select 1 from public.chat_messages where id=pg_temp.lock_id(104)),
  'a headless send wrote a message';

 -- The bare position is accepted as the observation it carries.
 v_pos:=(current_setting('lock.head_b')::jsonb->>'position')::bigint;
 v_id:=(public.findback_chat_exchange(pg_temp.lock_id(1),pg_temp.lock_device(1),'SEND',jsonb_build_object(
  'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
  'messageId',pg_temp.lock_id(105),'body','numeric head','messageType','TEXT',
  'expectedEpoch',current_setting('lock.head_b')::jsonb->>'epoch','expectedHead',v_pos)))#>>'{}';
 assert v_id=pg_temp.lock_id(105),'a matching numeric head did not accept';

 -- A numeric head that already moved on is refused with the same 40001.
 begin
  perform public.findback_chat_exchange(pg_temp.lock_id(1),pg_temp.lock_device(1),'SEND',jsonb_build_object(
   'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(2),
   'messageId',pg_temp.lock_id(106),'body','numeric stale','messageType','TEXT',
   'expectedEpoch',current_setting('lock.head_b')::jsonb->>'epoch','expectedHead',0));
  raise exception 'a stale numeric head was accepted';
 exception when sqlstate '40001' then null; end;
 assert not exists(select 1 from public.chat_messages where id=pg_temp.lock_id(106)),
  'a stale numeric head wrote a message';

 -- The recipient check still happens before anything else.
 begin
  perform public.findback_chat_exchange(pg_temp.lock_id(1),pg_temp.lock_device(1),'SEND',jsonb_build_object(
   'conversationId','lock-9976-connected','recipientId',pg_temp.lock_id(1),
   'messageId',pg_temp.lock_id(107),'body','wrong peer','messageType','TEXT',
   'expectedEpoch',current_setting('lock.head_b')::jsonb->>'epoch'));
  raise exception 'a wrong recipientId was accepted';
 exception when sqlstate '42501' then null; end;

 -- The six-argument direct-call wrapper keeps its contract, its epoch
 -- requirement and its return value.
 v_id:=public.findback_chat_send_internal('lock-9976-connected','compat wrapper',
  pg_temp.lock_id(108),'TEXT',public.findback_chat_relationship_epoch(c),'{}'::jsonb);
 assert v_id=pg_temp.lock_id(108),'the direct-call wrapper did not return the id';
 assert exists(select 1 from public.chat_messages where id=pg_temp.lock_id(108)),
  'the direct-call wrapper wrote nothing';

 -- Only the canonical exchange is a client endpoint.
 assert has_function_privilege('authenticated','public.findback_chat_exchange(text,text,text,jsonb)','EXECUTE'),
  'the exchange is no longer executable by authenticated';
 assert not has_function_privilege('anon','public.findback_chat_exchange(text,text,text,jsonb)','EXECUTE'),
  'the exchange became executable by anon';
 assert not has_function_privilege('authenticated',
  'public.findback_chat_send_item_internal(text,text,text,text,text,jsonb,public.chat_conversations,text,text,bigint,jsonb,boolean)',
  'EXECUTE'),'the send owner became client-executable';
 assert not has_function_privilege('authenticated',
  'public.findback_enqueue_chat_mailbox(text,public.chat_messages,public.chat_conversations,boolean)',
  'EXECUTE'),'the enqueue became client-executable';

 -- The old signatures are gone, so no call can land on a stale overload.
 assert to_regprocedure('public.findback_chat_send_item_internal(text,text,text,text,text,jsonb,public.chat_conversations,text,text)') is null,
  'the nine-argument send owner survived';
 assert to_regprocedure('public.findback_chat_send_item_internal(text,text,text,text,text,jsonb,public.chat_conversations,text,text,bigint,jsonb,boolean)') is not null,
  'the twelve-argument send owner is missing';
 assert to_regprocedure('public.findback_enqueue_chat_mailbox(text)') is null,
  'the one-argument enqueue survived';
 assert to_regprocedure('public.findback_enqueue_chat_mailbox(text,public.chat_messages,public.chat_conversations,boolean)') is not null,
  'the four-argument enqueue is missing';
end $$;

select 'PASS single chat SEND: one accepted id, unchanged fan-out and wake, replay bypasses the head contract, 40001/42501 unchanged' as result;
rollback;
