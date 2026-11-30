-- DB-side cost probe for the batched send coordinator.
--
-- Synthetic accounts and devices only; the whole file runs in one rolled-back
-- transaction on the disposable CI database. This is local PostgreSQL evidence,
-- never hosted, JWT or Data API acceptance.
--
-- It measures wall-clock cost inside the database around
-- public.findback_chat_send_batch_internal for a first single item, ten items,
-- fifty items and a second single item. The head row is seeded below, so no
-- measured call pays to create it. The second single call separates first-call
-- overhead (the batch temp relation and one-time setup) from the steady
-- insertion path. The four PRINT probe lines carry the numbers.
--
-- Every round uses fresh message ids: 1001; 1101-1110; 1201-1250; 1301. A
-- repeated id inside one batch is rejected and the same id on a later call
-- replays without inserting, so reusing an id would measure the replay path
-- instead of the insert path. Distinct ranges avoid both.
--
-- This file asserts correctness only: every item is ACCEPTED and the returned
-- head advanced by the item count. Timing is reported, never asserted, because
-- CI variance would turn a threshold into a flaky gate.
begin;

create function pg_temp.cost_id(p_n integer) returns text language sql immutable as
$$ select '00000000-0000-4000-9966-'||lpad(p_n::text,12,'0') $$;
create function pg_temp.cost_claim(p_user text,p_device text) returns text language plpgsql as $$
begin
 perform set_config('request.jwt.claim.sub',p_user,true);
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',p_device)::text,true);
 return 'ok';
end $$;
-- Test-only elevated commit models an independently verified enrollment; no real
-- key possession or hosted Auth acceptance is inferred from it.
create function pg_temp.cost_enroll(p_device text) returns text language plpgsql
security definer set search_path=public,pg_temp as $$ declare c jsonb; begin
 c:=public.findback_device_enrollment_challenge(p_device,'04'||repeat('ab',64),'Cost fixture','web');
 perform public.findback_device_enrollment_commit(auth.uid()::text,(auth.jwt()->>'session_id')::uuid,
  (c->>'challengeId')::uuid);
 return 'ok';
end $$;
create function pg_temp.cost_register(p_device text) returns jsonb language plpgsql as $$
begin
 return public.findback_chat_exchange(auth.uid()::text,p_device,'REGISTER',
  jsonb_build_object('platform','web'));
end $$;
grant execute on function pg_temp.cost_id(integer),pg_temp.cost_claim(text,text),
 pg_temp.cost_enroll(text),pg_temp.cost_register(text) to authenticated;

insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 ('00000000-0000-4000-9966-000000000001','cost_a','cost_a@example.invalid','+8801996600001',1,now(),now()),
 ('00000000-0000-4000-9966-000000000002','cost_b','cost_b@example.invalid','+8801996600002',1,now(),now());
insert into auth.users(id,email) select id::uuid,email from public.users where username in('cost_a','cost_b');
insert into auth.sessions(id,user_id) values
 ('00000000-0000-4000-9966-000000000011','00000000-0000-4000-9966-000000000001'),
 ('00000000-0000-4000-9966-000000000022','00000000-0000-4000-9966-000000000002');
insert into public.chat_conversations(id,user_a,user_b,state,receipt_connection_epoch) values
 ('cost-9966-connected','00000000-0000-4000-9966-000000000001',
  '00000000-0000-4000-9966-000000000002','CONNECTED','cost-connection-epoch');
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 ('cost-9966-connected','00000000-0000-4000-9966-000000000001','CONNECTED','NONE',null),
 ('cost-9966-connected','00000000-0000-4000-9966-000000000002','CONNECTED','NONE',null);
-- HEAD is read-only after 20261130143000, so seed the head the batch path reads
-- before the measured calls. No explicit stream_id: the zero-stream trigger
-- assigns the deterministic value the reader would report.
insert into public.chat_conversation_heads(user_id,conversation_id) values
 ('00000000-0000-4000-9966-000000000001','cost-9966-connected');

set local role authenticated;
do $$ begin
 if pg_temp.cost_claim('00000000-0000-4000-9966-000000000001',
  '00000000-0000-4000-9966-000000000011') is null then raise exception 'cost claim A failed'; end if;
 perform pg_temp.cost_enroll('00000000-0000-4000-9966-000000000011');
 if pg_temp.cost_register('00000000-0000-4000-9966-000000000011') is null then
  raise exception 'cost device A did not register'; end if;
 -- HEAD is a read now: this only confirms the seeded head is readable through
 -- the authenticated exchange and the device is admitted. It does not create
 -- the row seeded above.
 if public.findback_chat_exchange('00000000-0000-4000-9966-000000000001',
  '00000000-0000-4000-9966-000000000011','HEAD',
  jsonb_build_object('conversationId','cost-9966-connected')) is null then
  raise exception 'cost seeded head is not readable'; end if;
 if pg_temp.cost_claim('00000000-0000-4000-9966-000000000002',
  '00000000-0000-4000-9966-000000000022') is null then raise exception 'cost claim B failed'; end if;
 perform pg_temp.cost_enroll('00000000-0000-4000-9966-000000000022');
 if pg_temp.cost_register('00000000-0000-4000-9966-000000000022') is null then
  raise exception 'cost device B did not register'; end if;
end $$;
reset role;

-- One measured call. `findback_chat_send_batch_internal` is private (revoked even
-- from authenticated), so the owner calls it directly; the function runs as its
-- definer either way and takes the same insert path. The return value is checked
-- before the elapsed time is accepted.
create function pg_temp.cost_run(p_count integer,p_first integer) returns double precision
language plpgsql as $$
declare
 v_uid text:='00000000-0000-4000-9966-000000000001';
 v_device text:='00000000-0000-4000-9966-000000000011';
 v_recipient text:='00000000-0000-4000-9966-000000000002';
 v_conversation text:='cost-9966-connected';
 c public.chat_conversations%rowtype;
 v_head jsonb; v_args jsonb; v_result jsonb; v_messages jsonb;
 v_status text; v_start timestamptz; v_end timestamptz;
begin
 perform pg_temp.cost_claim(v_uid,v_device);
 select * into c from public.chat_conversations where id=v_conversation;
 v_head:=public.findback_chat_batch_head_internal(v_uid,c);
 if v_head is null then raise exception 'cost head unavailable'; end if;
 select jsonb_agg(jsonb_build_object('messageId',pg_temp.cost_id(n),'body','cost9966-'||n) order by n)
  into v_messages from generate_series(p_first,p_first+p_count-1) n;
 v_args:=jsonb_build_object('conversationId',v_conversation,'recipientId',v_recipient,
  'expectedEpoch',v_head->>'epoch','expectedHead',v_head,'messages',v_messages);
 v_start:=clock_timestamp();
 v_result:=public.findback_chat_send_batch_internal(v_uid,v_device,v_args);
 v_end:=clock_timestamp();
 if jsonb_array_length(v_result->'outcomes')<>p_count then
  raise exception 'cost round of % returned % outcomes',p_count,
   jsonb_array_length(v_result->'outcomes'); end if;
 select o->>'status' into v_status from jsonb_array_elements(v_result->'outcomes') o
  where o->>'status' is distinct from 'ACCEPTED' limit 1;
 if v_status is not null then
  raise exception 'cost round of % had a % outcome: %',p_count,v_status,v_result->'outcomes'; end if;
 if (v_result->'head'->>'position')::bigint is distinct from (v_head->>'position')::bigint+p_count then
  raise exception 'cost round of % advanced the head by % not %',p_count,
   (v_result->'head'->>'position')::bigint-(v_head->>'position')::bigint,p_count; end if;
 return round((extract(epoch from (v_end-v_start))*1000)::numeric,3)::double precision;
end $$;

do $$ begin
 perform set_config('cost.items1',pg_temp.cost_run(1,1001)::text,true);
 perform set_config('cost.items10',pg_temp.cost_run(10,1101)::text,true);
 perform set_config('cost.items50',pg_temp.cost_run(50,1201)::text,true);
 perform set_config('cost.items1_second',pg_temp.cost_run(1,1301)::text,true);
end $$;

select current_setting('cost.items1')::numeric as items_1_ms --#print
;
select current_setting('cost.items10')::numeric as items_10_ms --#print
;
select current_setting('cost.items50')::numeric as items_50_ms --#print
;
select current_setting('cost.items1_second')::numeric as items_1_second_ms --#print
;
rollback;
