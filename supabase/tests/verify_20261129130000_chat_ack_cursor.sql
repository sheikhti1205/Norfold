-- Applied-position cursor: one device-scoped raise settles a caught-up page.
-- Synthetic accounts/devices only; the whole file rolls back. No hosted Auth or
-- network behavior is claimed. Every client call goes through the canonical
-- exchange or the real RPC under `authenticated`, never as the table owner.
begin;
create function pg_temp.ack_identity(p_user text,p_session text) returns void language plpgsql as $$ begin
 perform set_config('request.jwt.claim.sub',p_user,true);
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',p_session)::text,true);
end $$;
-- Test-only elevated commit models an independently verified enrollment; no
-- real key possession or hosted Auth acceptance is inferred from it.
create function pg_temp.ack_enroll(p_user text,p_device text) returns void language plpgsql security definer as $$
declare c jsonb; begin
 perform pg_temp.ack_identity(p_user,p_device);
 c:=public.findback_device_enrollment_challenge(p_device,'04'||repeat('ab',64),'Cursor fixture','web');
 perform public.findback_device_enrollment_commit(auth.uid()::text,(auth.jwt()->>'session_id')::uuid,(c->>'challengeId')::uuid);
end $$;
create function pg_temp.ack_exchange(p_user text,p_device text,p_action text,p_args jsonb default '{}'::jsonb)
returns jsonb language plpgsql as $$ begin
 perform pg_temp.ack_identity(p_user,p_device);
 if p_action='REGISTER' then perform pg_temp.ack_enroll(p_user,p_device); end if;
 return public.findback_chat_exchange(p_user,p_device,p_action,
  case when p_action='SEND' then p_args||jsonb_build_object('expectedHead',
   public.findback_chat_exchange(p_user,p_device,'HEAD',p_args)) else p_args end);
end
$$;
create function pg_temp.ack_cursor(p_user text,p_device text,p_conversation text,p_through bigint)
returns bigint language plpgsql as $$ begin
 perform pg_temp.ack_identity(p_user,p_device);
 return public.findback_chat_ack_conversation(p_device,p_conversation,p_through);
end $$;
-- Session and named installation are separate so a call can present one
-- session while naming another installation's device.
create function pg_temp.ack_cursor_error(p_user text,p_session text,p_device text,p_conversation text,p_through bigint)
returns text language plpgsql as $$ begin
 perform pg_temp.ack_identity(p_user,p_session);
 begin
  perform public.findback_chat_ack_conversation(p_device,p_conversation,p_through);
  return 'none';
 exception when others then return sqlstate;
 end;
end $$;
create function pg_temp.ack_legacy_error(p_user text,p_session text,p_device text,p_mailbox text)
returns text language plpgsql as $$ begin
 perform pg_temp.ack_identity(p_user,p_session);
 begin
  perform public.findback_chat_exchange(p_user,p_device,'ACK',
   jsonb_build_object('mailboxId',p_mailbox));
  return 'none';
 exception when others then return sqlstate;
 end;
end $$;
grant execute on function pg_temp.ack_identity(text,text),pg_temp.ack_enroll(text,text),
 pg_temp.ack_exchange(text,text,text,jsonb),pg_temp.ack_cursor(text,text,text,bigint),
 pg_temp.ack_cursor_error(text,text,text,text,bigint),pg_temp.ack_legacy_error(text,text,text,text) to authenticated;

insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 ('00000000-0000-4000-9944-000000000001','ack_cursor_a','ack_cursor_a@example.invalid','+8801994400001',1,now(),now()),
 ('00000000-0000-4000-9944-000000000002','ack_cursor_b','ack_cursor_b@example.invalid','+8801994400002',1,now(),now()),
 ('00000000-0000-4000-9944-000000000003','ack_cursor_c','ack_cursor_c@example.invalid','+8801994400003',1,now(),now());
insert into auth.users(id,email) select id::uuid,email from public.users where username like 'ack_cursor_%';
insert into auth.sessions(id,user_id) values
 ('00000000-0000-4000-9944-000000000011','00000000-0000-4000-9944-000000000001'),
 ('00000000-0000-4000-9944-000000000021','00000000-0000-4000-9944-000000000002'),
 ('00000000-0000-4000-9944-000000000022','00000000-0000-4000-9944-000000000002'),
 ('00000000-0000-4000-9944-000000000023','00000000-0000-4000-9944-000000000002'),
 ('00000000-0000-4000-9944-000000000024','00000000-0000-4000-9944-000000000002'),
 ('00000000-0000-4000-9944-000000000031','00000000-0000-4000-9944-000000000003');
insert into public.chat_conversations(id,user_a,user_b,state,receipt_connection_epoch) values
 ('00000000-0000-4000-9944-000000000099','00000000-0000-4000-9944-000000000001',
  '00000000-0000-4000-9944-000000000002','CONNECTED','ack-cursor-connection');
insert into public.chat_member_state(conversation_id,user_id,mode) values
 ('00000000-0000-4000-9944-000000000099','00000000-0000-4000-9944-000000000001','CONNECTED'),
 ('00000000-0000-4000-9944-000000000099','00000000-0000-4000-9944-000000000002','CONNECTED');

-- Catalog: a private table with a primary key and a bounded position, and one
-- authenticated-only definer entry point. No role can read the table directly.
do $$ begin
 if to_regclass('public.chat_conversation_acks') is null then raise exception 'cursor table missing'; end if;
 if not (select relrowsecurity from pg_class where oid='public.chat_conversation_acks'::regclass) then
  raise exception 'cursor table is not row-level secured'; end if;
 if exists(select 1 from information_schema.role_table_grants where table_name='chat_conversation_acks'
   and grantee in('authenticated','anon','service_role')) then raise exception 'cursor table granted'; end if;
 if not exists(select 1 from pg_constraint where conrelid='public.chat_conversation_acks'::regclass and contype='p') then
  raise exception 'cursor primary key missing'; end if;
 if not exists(select 1 from pg_constraint where conrelid='public.chat_conversation_acks'::regclass
   and contype='c' and pg_get_constraintdef(oid) like '%9007199254740991%') then raise exception 'cursor bounds check missing'; end if;
 if not (select prosecdef from pg_proc where oid='public.findback_chat_ack_conversation(text,text,bigint)'::regprocedure) then
  raise exception 'cursor RPC is not security definer'; end if;
 if not has_function_privilege('authenticated','public.findback_chat_ack_conversation(text,text,bigint)','execute') then
  raise exception 'cursor RPC is not callable by authenticated'; end if;
 if has_function_privilege('anon','public.findback_chat_ack_conversation(text,text,bigint)','execute') then
  raise exception 'cursor RPC is callable by anon'; end if;
 -- The legacy single-row acknowledgement is exchange-only: the explicit
 -- privilege surface in 20261029020000 revokes every chat-named routine and
 -- re-grants only the canonical exchange, so this one must not be directly
 -- callable by a client role. The exchange's ACK action still reaches it.
 if has_function_privilege('authenticated','public.findback_ack_chat_message(text,text)','execute')
  or has_function_privilege('anon','public.findback_ack_chat_message(text,text)','execute') then
  raise exception 'legacy acknowledgement escaped the canonical exchange boundary'; end if;
end $$;

set local role authenticated;
do $$ begin
 perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000001','00000000-0000-4000-9944-000000000011','REGISTER','{"platform":"web"}');
 perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021','REGISTER','{"platform":"web"}');
 perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000022','REGISTER','{"platform":"web"}');
 perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000023','REGISTER','{"platform":"web"}');
 perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000024','REGISTER','{"platform":"web"}');
 perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000003','00000000-0000-4000-9944-000000000031','REGISTER','{"platform":"web"}');
end $$;
select set_config('ack.epoch',(select e->>'epoch' from jsonb_array_elements(pg_temp.ack_exchange(
 '00000000-0000-4000-9944-000000000001','00000000-0000-4000-9944-000000000011','VIEWS')) e
 where e->>'conversationId'='00000000-0000-4000-9944-000000000099'),true);
do $$ declare i integer; begin
 for i in 1..3 loop
  perform pg_temp.ack_exchange('00000000-0000-4000-9944-000000000001','00000000-0000-4000-9944-000000000011','SEND',
   jsonb_build_object('conversationId','00000000-0000-4000-9944-000000000099',
    'recipientId','00000000-0000-4000-9944-000000000002',
    'messageId',('00000000-0000-4000-9944-00000000010'||i)::uuid::text,
    'body','cursor row '||i,'expectedEpoch',current_setting('ack.epoch')));
 end loop;
end $$;
-- The envelope names the publication position the cursor is expressed in.
do $$ declare rows jsonb; pos bigint[]; begin
 rows:=pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021','SYNC','{}');
 if jsonb_array_length(rows)<>3 then raise exception 'recipient page size: %',jsonb_array_length(rows); end if;
 if exists(select 1 from jsonb_array_elements(rows) e where e->'position' is null or e->'position'='null'::jsonb) then
  raise exception 'live envelope lost its publication position'; end if;
 select array_agg((e->>'position')::bigint order by (e->>'position')::bigint) into pos from jsonb_array_elements(rows) e;
 if pos is distinct from array[1,2,3]::bigint[] then raise exception 'positions: %',pos; end if;
end $$;
-- A legal raise settles the page below it and nothing above it.
do $$ begin
 if pg_temp.ack_cursor('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000099',2)<>2 then raise exception 'first raise did not return its position'; end if;
end $$;
reset role;
do $$ begin
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id='00000000-0000-4000-9944-000000000021' and b.message_id in(
    '00000000-0000-4000-9944-000000000101','00000000-0000-4000-9944-000000000102') and b.acked_at is not null)<>2 then
  raise exception 'rows below the cursor were not acknowledged'; end if;
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id='00000000-0000-4000-9944-000000000021' and b.message_id='00000000-0000-4000-9944-000000000103'
   and b.acked_at is null)<>1 then raise exception 'a row above the cursor was acknowledged'; end if;
 if (select applied_through from public.chat_conversation_acks where device_id=(
   select id from public.chat_devices where device_id='00000000-0000-4000-9944-000000000021')
   and conversation_id='00000000-0000-4000-9944-000000000099')<>2 then raise exception 'stored cursor is not 2'; end if;
end $$;
set local role authenticated;
-- A replay and a lower raise are the same position: greatest(), never a reset.
do $$ begin
 if pg_temp.ack_cursor('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000099',2)<>2 then raise exception 'duplicate raise changed the cursor'; end if;
 if pg_temp.ack_cursor('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000099',1)<>2 then raise exception 'a lower raise lowered the cursor'; end if;
end $$;
reset role;
do $$ begin
 if (select applied_through from public.chat_conversation_acks a join public.chat_devices d on d.id=a.device_id
   where d.device_id='00000000-0000-4000-9944-000000000021'
   and a.conversation_id='00000000-0000-4000-9944-000000000099')<>2 then raise exception 'out-of-order raise moved the cursor'; end if;
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id='00000000-0000-4000-9944-000000000021' and b.acked_at is null)<>1 then
  raise exception 'duplicate raise scattered acknowledgement'; end if;
end $$;
set local role authenticated;
-- The last row settles; a page read afterwards is empty.
do $$ declare rows jsonb; begin
 if pg_temp.ack_cursor('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000099',3)<>3 then raise exception 'full raise did not reach the head'; end if;
 rows:=pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021','SYNC','{}');
 if jsonb_array_length(rows)<>0 then raise exception 'settled page was redelivered'; end if;
end $$;
-- A caller cannot store a position the account has not published.
do $$ declare stored bigint; head bigint; begin
 head:=(pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021','HEAD',
   '{"conversationId":"00000000-0000-4000-9944-000000000099"}')->>'position')::bigint;
 stored:=pg_temp.ack_cursor('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
  '00000000-0000-4000-9944-000000000099',9007199254740990);
 if head<>3 then raise exception 'fixture head is % not 3',head; end if;
 if stored<>head then raise exception 'over-eager raise stored % instead of head %',stored,head; end if;
end $$;
-- One installation's cursor never settles another installation's rows.
do $$ declare rows jsonb; begin
 rows:=pg_temp.ack_exchange('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000022','SYNC','{}');
 if jsonb_array_length(rows)<>3 then raise exception 'second device page size: %',jsonb_array_length(rows); end if;
end $$;
reset role;
do $$ begin
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id='00000000-0000-4000-9944-000000000022' and b.acked_at is not null)<>0 then
  raise exception 'one device settled another installation'; end if;
end $$;
set local role authenticated;
-- Zero is a legal no-op raise, not an acknowledgement.
do $$ begin
 if pg_temp.ack_cursor('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000023',
   '00000000-0000-4000-9944-000000000099',0)<>0 then raise exception 'zero raise did not return zero'; end if;
end $$;
reset role;
do $$ begin
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id='00000000-0000-4000-9944-000000000023' and b.acked_at is not null)<>0 then
  raise exception 'zero raise acknowledged a row'; end if;
end $$;
-- Wrong session, same account, rows that would otherwise match: refused, and
-- the rows stay exactly as they were. Device 23 has three unacked rows at 1..3.
set local role authenticated;
do $$ begin
 if pg_temp.ack_cursor_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000022',
   '00000000-0000-4000-9944-000000000023','00000000-0000-4000-9944-000000000099',3)<>'42501' then
  raise exception 'a session settled another installation'; end if;
end $$;
reset role;
do $$ begin
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id='00000000-0000-4000-9944-000000000023' and b.acked_at is not null)<>0 then
  raise exception 'a refused wrong-session call acknowledged rows'; end if;
 if (select applied_through from public.chat_conversation_acks a join public.chat_devices d on d.id=a.device_id
   where d.device_id='00000000-0000-4000-9944-000000000023'
   and a.conversation_id='00000000-0000-4000-9944-000000000099')<>0 then
  raise exception 'a refused wrong-session call moved the cursor'; end if;
end $$;
-- A foreign account cannot name this conversation at all.
set local role authenticated;
do $$ begin
 if pg_temp.ack_cursor_error('00000000-0000-4000-9944-000000000003','00000000-0000-4000-9944-000000000031',
   '00000000-0000-4000-9944-000000000031','00000000-0000-4000-9944-000000000099',3)<>'42501' then
  raise exception 'a non-participant advanced a cursor'; end if;
end $$;
reset role;
do $$ begin
 if exists(select 1 from public.chat_conversation_acks a join public.chat_devices d on d.id=a.device_id
   where d.device_id='00000000-0000-4000-9944-000000000031') then raise exception 'foreign cursor row written'; end if;
end $$;
-- The canonical exchange's ACK action reaches the legacy single-row owner with
-- the same admission: a wrong session and a revoked device are refused before
-- it can acknowledge a matching row. The owner itself is not client-callable.
select set_config('ack.legacy23',(select b.id from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
 where d.device_id='00000000-0000-4000-9944-000000000023'
 and b.message_id='00000000-0000-4000-9944-000000000101'),true);
select set_config('ack.legacy24',(select b.id from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
 where d.device_id='00000000-0000-4000-9944-000000000024'
 and b.message_id='00000000-0000-4000-9944-000000000101'),true);
update public.chat_devices set revoked_at=clock_timestamp() where device_id='00000000-0000-4000-9944-000000000024';
set local role authenticated;
do $$ begin
 if pg_temp.ack_legacy_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000022',
   '00000000-0000-4000-9944-000000000023',current_setting('ack.legacy23'))<>'42501' then
  raise exception 'legacy ACK ignored the session boundary'; end if;
 if pg_temp.ack_legacy_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000024',
   '00000000-0000-4000-9944-000000000024',current_setting('ack.legacy24'))<>'42501' then
  raise exception 'legacy ACK ignored revocation'; end if;
 if pg_temp.ack_cursor_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000024',
   '00000000-0000-4000-9944-000000000024','00000000-0000-4000-9944-000000000099',3)<>'42501' then
  raise exception 'cursor ACK ignored revocation'; end if;
end $$;
reset role;
do $$ begin
 if (select count(*) from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where d.device_id in('00000000-0000-4000-9944-000000000023','00000000-0000-4000-9944-000000000024')
   and b.acked_at is not null)<>0 then raise exception 'a refused legacy ACK acknowledged a row'; end if;
end $$;
-- Argument bounds are refused before any write; the cursor is unchanged.
set local role authenticated;
do $$ begin
 if pg_temp.ack_cursor_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000021','00000000-0000-4000-9944-000000000099',null::bigint)<>'22023' then
  raise exception 'null position accepted'; end if;
 if pg_temp.ack_cursor_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000021','00000000-0000-4000-9944-000000000099',-1)<>'22023' then
  raise exception 'negative position accepted'; end if;
 if pg_temp.ack_cursor_error('00000000-0000-4000-9944-000000000002','00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000021','00000000-0000-4000-9944-000000000099',9007199254740992)<>'22023' then
  raise exception 'unsafe integer accepted'; end if;
end $$;
-- An authenticated caller with no subject is refused before device admission.
do $$ begin
 perform set_config('request.jwt.claim.sub','',true);
 perform set_config('request.jwt.claims','{"session_id":"00000000-0000-4000-9944-000000000021"}',true);
 begin
  perform public.findback_chat_ack_conversation('00000000-0000-4000-9944-000000000021',
   '00000000-0000-4000-9944-000000000099',1);
  raise exception 'unauthenticated cursor raise accepted';
 exception when sqlstate '28000' then null;
 end;
end $$;
-- The wake kick is statement-level and only fires for a newly queued wake: a
-- duplicate insert adds no row and must leave the transaction flag untouched.
reset role;
delete from public.chat_external_wakes where message_id='00000000-0000-4000-9944-000000000102';
select set_config('norfold.chat_wake_dispatch','',true);
insert into public.chat_external_wakes(message_id,conversation_id,recipient_id,kind)
 values('00000000-0000-4000-9944-000000000102','00000000-0000-4000-9944-000000000099',
  '00000000-0000-4000-9944-000000000002','CHAT_CONNECTED');
do $$ begin
 if current_setting('norfold.chat_wake_dispatch',true)<>'on' then raise exception 'a newly queued wake did not kick'; end if;
end $$;
select set_config('norfold.chat_wake_dispatch','',true);
insert into public.chat_external_wakes(message_id,conversation_id,recipient_id,kind)
 values('00000000-0000-4000-9944-000000000102','00000000-0000-4000-9944-000000000099',
  '00000000-0000-4000-9944-000000000002','CHAT_CONNECTED')
 on conflict(message_id,recipient_id) do nothing;
do $$ begin
 if current_setting('norfold.chat_wake_dispatch',true)='on' then raise exception 'a duplicate wake kicked'; end if;
 if (select count(*) from public.chat_external_wakes where message_id='00000000-0000-4000-9944-000000000102')<>1 then
  raise exception 'wake fixture duplicated'; end if;
end $$;
select 'PASS ack cursor: catalog/position/settle/replay/greatest/clamp/device/session/foreign/revoked/bounds/wake' as result;
rollback;
