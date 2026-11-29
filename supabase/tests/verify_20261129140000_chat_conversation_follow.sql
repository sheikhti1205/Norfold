-- Applied-position follow: one exchange names the server's head and the next
-- bounded page for a conversation this installation has already applied.
--
-- Run after the full migration chain on a disposable loopback database:
--   node scripts/sql-behavior.mjs --apply-chain \
--     --probe supabase/tests/verify_20261129140000_chat_conversation_follow.sql
-- or against an already-migrated disposable database:
--   node scripts/sql-behavior.mjs --probe supabase/tests/verify_20261129140000_chat_conversation_follow.sql
--
-- CONVERSATION_FOLLOW args: {conversationId, afterPosition}
-- Response (an OBJECT):
--   {head: <server head observation>, afterPosition, throughPosition, entries,
--    hasMore: throughPosition < head.position}
--
-- Contract under test:
--   * the target is the server's, never the caller's: the head is the one HEAD
--     computes under the same membership and device admission checks;
--   * the page starts at the applied position and obeys the same cap
--     CONVERSATION_SYNC uses (100);
--   * hasMore is computed from the position the page reached, so a page that
--     reaches the head reports false and a page that stops short reports true;
--   * afterPosition is required (22023, never "from the beginning") and must
--     not be ahead of the head (40001);
--   * a non-participant and a device that was never registered are refused
--     exactly as HEAD refuses them;
--   * the owner is revoked from every client role and is reachable only through
--     the security-definer exchange authenticated may execute;
--   * CONVERSATION_SYNC still refuses a caller-supplied target the log does not
--     contain, so the fence this migration relies on was not relaxed.
--
-- Synthetic accounts and devices only. The whole file runs in one transaction
-- and ROLLBACKs; this is local PostgreSQL/RPC evidence, never hosted/JWT
-- acceptance, and it never sends a live request.
begin;

-- ---------------------------------------------------------------------------
-- Fixture helpers. Invoker rights except enrollment, which is a synthetic
-- elevated commit modelling a separately verified enrollment; no production
-- grant is created by this file.
-- ---------------------------------------------------------------------------
create function pg_temp.follow_id(p_n integer) returns text language sql immutable as
$$ select '00000000-0000-4000-9946-'||lpad(p_n::text,12,'0') $$;
create function pg_temp.follow_claim(p_user text,p_session text) returns void language plpgsql as $$
begin
 perform set_config('request.jwt.claim.sub',p_user,true);
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',p_session)::text,true);
end $$;
create function pg_temp.follow_enroll(p_user text,p_device text) returns void language plpgsql
security definer set search_path=public,pg_temp as $$ declare c jsonb; begin
 perform pg_temp.follow_claim(p_user,p_device);
 c:=public.findback_device_enrollment_challenge(p_device,'04'||repeat('ab',64),'Follow fixture','web');
 perform public.findback_device_enrollment_commit(auth.uid()::text,(auth.jwt()->>'session_id')::uuid,
  (c->>'challengeId')::uuid);
end $$;
create function pg_temp.follow_exchange(p_user text,p_device text,p_action text,p_args jsonb default '{}'::jsonb)
returns jsonb language plpgsql as $$ begin
 perform pg_temp.follow_claim(p_user,p_device);
 if p_action='REGISTER' then perform pg_temp.follow_enroll(p_user,p_device); end if;
 return public.findback_chat_exchange(p_user,p_device,p_action,p_args);
end $$;
create function pg_temp.follow_error(p_user text,p_session text,p_device text,p_action text,p_args jsonb)
returns text language plpgsql as $$ begin
 perform pg_temp.follow_claim(p_user,p_session);
 begin
  perform public.findback_chat_exchange(p_user,p_device,p_action,p_args);
  return 'none';
 exception when others then return sqlstate;
 end;
end $$;
create function pg_temp.follow_batch(p_user text,p_device text,p_conversation text,p_recipient text,
 p_from integer,p_count integer) returns jsonb language plpgsql as $$
declare h jsonb; v_items jsonb;
begin
 perform pg_temp.follow_claim(p_user,p_device);
 h:=public.findback_chat_exchange(p_user,p_device,'HEAD',jsonb_build_object('conversationId',p_conversation));
 select jsonb_agg(jsonb_build_object('messageId',pg_temp.follow_id(p_from+n-1),
  'body','follow message '||(p_from+n-1)) order by n)
  into v_items from generate_series(1,p_count) n;
 return public.findback_chat_exchange(p_user,p_device,'SEND_BATCH',
  jsonb_build_object('conversationId',p_conversation,'recipientId',p_recipient,
   'expectedEpoch',h->>'epoch','expectedHead',h,'messages',v_items));
end $$;
-- A direct call is what the privilege boundary must refuse; it is not a client
-- path and this helper never models one.
create function pg_temp.follow_direct(p_user text,p_session text,p_device text,p_conversation text,p_after bigint)
returns text language plpgsql as $$ begin
 perform pg_temp.follow_claim(p_user,p_session);
 begin
  perform public.findback_chat_follow_internal(p_user,p_device,p_conversation,p_after);
  return 'none';
 exception when others then return sqlstate;
 end;
end $$;
grant execute on function pg_temp.follow_id(integer),pg_temp.follow_claim(text,text),
 pg_temp.follow_enroll(text,text),pg_temp.follow_exchange(text,text,text,jsonb),
 pg_temp.follow_error(text,text,text,text,jsonb),pg_temp.follow_batch(text,text,text,text,integer,integer),
 pg_temp.follow_direct(text,text,text,text,bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- Fixtures: A and B are CONNECTED participants; C is a registered outsider.
-- Device 44 is a well-formed id that was never enrolled or registered.
-- ---------------------------------------------------------------------------
insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (pg_temp.follow_id(1),'follow_a','follow_a@example.invalid','+8801994600001',1,now(),now()),
 (pg_temp.follow_id(2),'follow_b','follow_b@example.invalid','+8801994600002',1,now(),now()),
 (pg_temp.follow_id(3),'follow_c','follow_c@example.invalid','+8801994600003',1,now(),now());
insert into auth.users(id,email) select id::uuid,email from public.users
 where username in('follow_a','follow_b','follow_c');
insert into auth.sessions(id,user_id) values
 (pg_temp.follow_id(11)::uuid,pg_temp.follow_id(1)::uuid),
 (pg_temp.follow_id(22)::uuid,pg_temp.follow_id(2)::uuid),
 (pg_temp.follow_id(33)::uuid,pg_temp.follow_id(3)::uuid);
insert into public.chat_conversations(id,user_a,user_b,state,receipt_connection_epoch) values
 (pg_temp.follow_id(99),pg_temp.follow_id(1),pg_temp.follow_id(2),'CONNECTED','follow-connection');
insert into public.chat_member_state(conversation_id,user_id,mode) values
 (pg_temp.follow_id(99),pg_temp.follow_id(1),'CONNECTED'),
 (pg_temp.follow_id(99),pg_temp.follow_id(2),'CONNECTED');

set local role authenticated;
select pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'REGISTER',
 '{"platform":"web"}');
select pg_temp.follow_exchange(pg_temp.follow_id(2),pg_temp.follow_id(22),'REGISTER',
 '{"platform":"web"}');
select pg_temp.follow_exchange(pg_temp.follow_id(3),pg_temp.follow_id(33),'REGISTER',
 '{"platform":"web"}');

-- 101 published positions, 50 + 50 + 1. The first page from zero can only reach
-- position 100, so hasMore=true below is a real stop, not an empty fixture.
select pg_temp.follow_batch(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(99),
 pg_temp.follow_id(2),1001,50);
select pg_temp.follow_batch(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(99),
 pg_temp.follow_id(2),1051,50);
select pg_temp.follow_batch(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(99),
 pg_temp.follow_id(2),1101,1);

-- ---------------------------------------------------------------------------
-- 1. From an applied position, FOLLOW returns the current head and the next
--    page, and the page starts exactly at that position.
-- ---------------------------------------------------------------------------
do $$
declare v_head jsonb; v_page jsonb; v_first jsonb; v_last jsonb;
begin
 v_head:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'HEAD',
  jsonb_build_object('conversationId',pg_temp.follow_id(99)));
 if v_head is null or (v_head->>'position')::bigint<>101 then
  raise exception 'fixture head is not 101: %',v_head; end if;
 v_page:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'CONVERSATION_FOLLOW',
  jsonb_build_object('conversationId',pg_temp.follow_id(99),'afterPosition',99));
 if jsonb_typeof(v_page) is distinct from 'object' then
  raise exception 'FOLLOW did not return an object: %',v_page; end if;
 if not (v_page ? 'head' and v_page ? 'afterPosition' and v_page ? 'throughPosition'
  and v_page ? 'entries' and v_page ? 'hasMore') then
  raise exception 'FOLLOW response is missing a key: %',v_page; end if;
 -- The head is the server's observation, not a caller-supplied target: it is
 -- exactly what HEAD reports at this moment.
 if ((v_page->'head')-'serverTime') is distinct from (v_head-'serverTime') then
  raise exception 'FOLLOW head is not the HEAD observation: % vs %',v_page->'head',v_head; end if;
 if (v_page->'head'->>'accountId') is distinct from pg_temp.follow_id(1)
  or (v_page->'head'->>'conversationId') is distinct from pg_temp.follow_id(99) then
  raise exception 'FOLLOW head names another account or conversation: %',v_page->'head'; end if;
 if (v_page->>'afterPosition')::bigint<>99 then
  raise exception 'FOLLOW lost the applied position: %',v_page; end if;
 if jsonb_array_length(v_page->'entries')<>2 then
  raise exception 'FOLLOW page size is not 2: %',v_page; end if;
 v_first:=v_page->'entries'->0;
 v_last:=v_page->'entries'->1;
 if (v_first->>'position')::bigint<>100 or (v_last->>'position')::bigint<>101 then
  raise exception 'FOLLOW page does not start at the applied position: %',v_page; end if;
 if (v_page->>'throughPosition')::bigint<>(v_page->'head'->>'position')::bigint then
  raise exception 'a page that reached the head did not report throughPosition=head: %',v_page; end if;
 if (v_page->>'hasMore')::boolean is not false then
  raise exception 'a page that reached the head claims more: %',v_page; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2. hasMore is honest in both directions: 100 of 101 rows reports true, and
--    the continuation reports false at the head.
-- ---------------------------------------------------------------------------
do $$
declare v_page jsonb; v_next jsonb;
begin
 v_page:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'CONVERSATION_FOLLOW',
  jsonb_build_object('conversationId',pg_temp.follow_id(99),'afterPosition',0));
 if jsonb_typeof(v_page) is distinct from 'object' then
  raise exception 'the full page is not an object: %',v_page; end if;
 if jsonb_array_length(v_page->'entries')<>100 then
  raise exception 'a full page is not 100 entries: %',v_page; end if;
 if (v_page->'entries'->0->>'position')::bigint<>1
  or (v_page->'entries'->99->>'position')::bigint<>100 then
  raise exception 'a full page is not a contiguous prefix: %',v_page; end if;
 if (v_page->>'throughPosition')::bigint<>100 then
  raise exception 'a full page did not stop at 100: %',v_page; end if;
 if (v_page->>'throughPosition')::bigint>=(v_page->'head'->>'position')::bigint then
  raise exception 'a page that stopped short reported the head: %',v_page; end if;
 if (v_page->>'hasMore')::boolean is not true then
  raise exception 'a page that stopped short does not report more: %',v_page; end if;
 v_next:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'CONVERSATION_FOLLOW',
  jsonb_build_object('conversationId',pg_temp.follow_id(99),'afterPosition',100));
 if jsonb_array_length(v_next->'entries')<>1 then
  raise exception 'the continuation is not one entry: %',v_next; end if;
 if (v_next->'entries'->0->>'position')::bigint<>101 then
  raise exception 'the continuation did not start after the page: %',v_next; end if;
 if (v_next->>'throughPosition')::bigint<>(v_next->'head'->>'position')::bigint then
  raise exception 'the continuation did not reach the head: %',v_next; end if;
 if (v_next->>'hasMore')::boolean is not false then
  raise exception 'the continuation claims more than the head: %',v_next; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 3. afterPosition is required. Missing and JSON null are both 22023; neither
--    may be read as "from the beginning".
-- ---------------------------------------------------------------------------
do $$
declare v_args jsonb:=jsonb_build_object('conversationId',pg_temp.follow_id(99));
 v_missing text; v_null text;
begin
 v_missing:=pg_temp.follow_error(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(11),
  'CONVERSATION_FOLLOW',v_args);
 v_null:=pg_temp.follow_error(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(11),
  'CONVERSATION_FOLLOW',v_args||jsonb_build_object('afterPosition',null));
 if v_missing<>'22023' then raise exception 'missing afterPosition yielded %',v_missing; end if;
 if v_null<>'22023' then raise exception 'null afterPosition yielded %',v_null; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 4. A position ahead of the head is the stale-cursor refusal (40001).
-- ---------------------------------------------------------------------------
do $$
declare v_head jsonb; v_state text;
begin
 v_head:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'HEAD',
  jsonb_build_object('conversationId',pg_temp.follow_id(99)));
 v_state:=pg_temp.follow_error(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(11),
  'CONVERSATION_FOLLOW',jsonb_build_object('conversationId',pg_temp.follow_id(99),
   'afterPosition',(v_head->>'position')::bigint+1));
 if v_state<>'40001' then
  raise exception 'a position ahead of the head yielded %',v_state; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 5. Admission is HEAD's admission: a non-participant and a never-registered
--    device get the same refusal from FOLLOW that they get from HEAD.
-- ---------------------------------------------------------------------------
do $$
declare v_head_c text; v_follow_c text; v_head_d text; v_follow_d text;
begin
 v_head_c:=pg_temp.follow_error(pg_temp.follow_id(3),pg_temp.follow_id(33),pg_temp.follow_id(33),
  'HEAD',jsonb_build_object('conversationId',pg_temp.follow_id(99)));
 v_follow_c:=pg_temp.follow_error(pg_temp.follow_id(3),pg_temp.follow_id(33),pg_temp.follow_id(33),
  'CONVERSATION_FOLLOW',jsonb_build_object('conversationId',pg_temp.follow_id(99),'afterPosition',0));
 if v_head_c='none' or v_follow_c='none' then
  raise exception 'a non-participant was admitted: HEAD=%, FOLLOW=%',v_head_c,v_follow_c; end if;
 if v_head_c<>v_follow_c then
  raise exception 'a non-participant saw % from HEAD and % from FOLLOW',v_head_c,v_follow_c; end if;
 v_head_d:=pg_temp.follow_error(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(44),
  'HEAD',jsonb_build_object('conversationId',pg_temp.follow_id(99)));
 v_follow_d:=pg_temp.follow_error(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(44),
  'CONVERSATION_FOLLOW',jsonb_build_object('conversationId',pg_temp.follow_id(99),'afterPosition',0));
 if v_head_d='none' or v_follow_d='none' then
  raise exception 'an unregistered device was admitted: HEAD=%, FOLLOW=%',v_head_d,v_follow_d; end if;
 if v_head_d<>v_follow_d then
  raise exception 'an unregistered device saw % from HEAD and % from FOLLOW',v_head_d,v_follow_d; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 7. The fence this action relies on is still up: CONVERSATION_SYNC refuses a
--    caller-supplied head whose messageHead the log does not contain. (The
--    legitimate head still pages, so this is a containment refusal, not a
--    blanket one.)
-- ---------------------------------------------------------------------------
do $$
declare v_head jsonb; v_page jsonb; v_forged jsonb; v_state text;
begin
 v_head:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'HEAD',
  jsonb_build_object('conversationId',pg_temp.follow_id(99)));
 v_page:=pg_temp.follow_exchange(pg_temp.follow_id(1),pg_temp.follow_id(11),'CONVERSATION_SYNC',
  jsonb_build_object('head',v_head,'afterPosition',99));
 if jsonb_typeof(v_page) is distinct from 'object' then
  raise exception 'CONVERSATION_SYNC did not return an object: %',v_page; end if;
 if (v_page->>'throughPosition')::bigint<>101 then
  raise exception 'the legitimate head no longer pages: %',v_page; end if;
 v_forged:=v_head||jsonb_build_object('messageHead',(v_head->>'messageHead')::bigint+1);
 v_state:=pg_temp.follow_error(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(11),
  'CONVERSATION_SYNC',jsonb_build_object('head',v_forged,'afterPosition',99));
 if v_state<>'22023' then
  raise exception 'a caller-supplied head the log does not contain was accepted: %',v_state; end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Privilege boundary: authenticated may execute the exchange, and no client
--    role may execute the owner directly. The catalog check and the live call
--    are both asserted, so the "server decides the target" property is a
--    boundary rather than a convention.
-- ---------------------------------------------------------------------------
reset role;
do $$ begin
 if not has_function_privilege('authenticated','public.findback_chat_exchange(text,text,text,jsonb)','execute') then
  raise exception 'authenticated cannot execute the chat exchange'; end if;
 if has_function_privilege('authenticated','public.findback_chat_follow_internal(text,text,text,bigint)','execute')
  or has_function_privilege('anon','public.findback_chat_follow_internal(text,text,text,bigint)','execute')
  or has_function_privilege('service_role','public.findback_chat_follow_internal(text,text,text,bigint)','execute') then
  raise exception 'the follow owner escaped the exchange boundary'; end if;
 if not (select prosecdef from pg_proc
  where oid='public.findback_chat_follow_internal(text,text,text,bigint)'::regprocedure) then
  raise exception 'the follow owner is not security definer'; end if;
end $$;
set local role authenticated;
do $$ begin
 if pg_temp.follow_direct(pg_temp.follow_id(1),pg_temp.follow_id(11),pg_temp.follow_id(11),
  pg_temp.follow_id(99),0)<>'42501' then
  raise exception 'a client role called the follow owner directly'; end if;
end $$;

select 'PASS conversation follow: head+page, applied start, honest hasMore, cursor refusals, HEAD parity, exchange-only privileges, sync fence' as result;
rollback;
