-- A chat wake names the message it is about.
--
-- Run after the full migration chain on a disposable loopback database:
--   node scripts/sql-behavior.mjs --apply-chain \
--     --probe supabase/tests/verify_20261129150000_chat_wake_message_identity.sql
--
-- Contract under test:
--   * the delivery jsonb carries `messageId`, and it is the wake's own
--     `chat_external_wakes.message_id`, not the wake id and not the
--     conversation id;
--   * every legacy key keeps the same value and type as before `messageId`
--     existed - nothing renamed, nothing removed - for both a CHAT_REQUEST and
--     an accepted CHAT_CONNECTED wake. The only keys added since are the ones a
--     later migration deliberately appended: `messageId` here, and `epoch` from
--     20261203160000_chat_wake_request_action.sql, the era a notification binds
--     an accept/decline tap to. The expected object is built from the live rows,
--     so an added key still fails this equality until it is named here;
--   * the reader's volatility, security-definer flag, search_path and grants
--     were not changed by the replacement.
--
-- Synthetic accounts and devices only. The whole file runs in one transaction
-- and ROLLBACKs; this is local PostgreSQL evidence, never hosted or JWT
-- acceptance evidence, and it never sends a live request.
begin;

-- ---------------------------------------------------------------------------
-- Fixture: A (sender) and B (recipient) with an admitted device each. Device
-- authority resolves a wake's token through an admitted installation, so the
-- rows enrollment creates (auth session, chat device, bound session,
-- generation, token) are seeded here rather than modelled as hosted Auth.
-- ---------------------------------------------------------------------------
insert into public.users(id,username,display_name,email,phone,created_at,updated_at) values
 ('00000000-0000-4000-9e00-000000000001','wake_identity_a','Amina Wake',
  'wake_identity_a@example.invalid','+100009e000001',now(),now()),
 ('00000000-0000-4000-9e00-000000000002','wake_identity_b',null,
  'wake_identity_b@example.invalid','+100009e000002',now(),now());
insert into auth.users(id,email) values
 ('00000000-0000-4000-9e00-000000000001','wake_identity_a@example.invalid'),
 ('00000000-0000-4000-9e00-000000000002','wake_identity_b@example.invalid');
insert into auth.sessions(id,user_id) values
 ('00000000-0000-4000-9e00-000000000041','00000000-0000-4000-9e00-000000000001'),
 ('00000000-0000-4000-9e00-000000000042','00000000-0000-4000-9e00-000000000002');
insert into public.chat_devices(user_id,device_id,platform,public_key,auth_session_id,enrollment_generation) values
 ('00000000-0000-4000-9e00-000000000001','00000000-0000-4000-9e00-000000000011','web',
  '04'||repeat('ab',64),'00000000-0000-4000-9e00-000000000041','00000000-0000-4000-9e00-000000000051'),
 ('00000000-0000-4000-9e00-000000000002','00000000-0000-4000-9e00-000000000021','android',
  '04'||repeat('ab',64),'00000000-0000-4000-9e00-000000000042','00000000-0000-4000-9e00-000000000052');
insert into public.chat_device_sessions(session_id,user_id,device_id,generation) values
 ('00000000-0000-4000-9e00-000000000041','00000000-0000-4000-9e00-000000000001',
  '00000000-0000-4000-9e00-000000000011','00000000-0000-4000-9e00-000000000051'),
 ('00000000-0000-4000-9e00-000000000042','00000000-0000-4000-9e00-000000000002',
  '00000000-0000-4000-9e00-000000000021','00000000-0000-4000-9e00-000000000052');
insert into public.device_tokens(id,user_id,token,platform,installation_id,auth_session_id,
 enrollment_generation,created_at,updated_at) values
 ('00000000-0000-4000-9e00-000000000021','00000000-0000-4000-9e00-000000000002',
  'synthetic-wake-identity-device','android','00000000-0000-4000-9e00-000000000021',
  '00000000-0000-4000-9e00-000000000042','00000000-0000-4000-9e00-000000000052',now(),now());

create function pg_temp.wake_use(p_device text) returns text language plpgsql as $$
declare s text;
begin
 s:=case p_device
  when '00000000-0000-4000-9e00-000000000011' then '00000000-0000-4000-9e00-000000000041'
  when '00000000-0000-4000-9e00-000000000021' then '00000000-0000-4000-9e00-000000000042'
 end;
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',s)::text,true);
 return s;
end $$;
create function pg_temp.wake_head(p_device text,p_conversation text) returns jsonb language plpgsql as $$
begin
 perform pg_temp.wake_use(p_device);
 return public.norfold_chat_exchange(auth.uid()::text,p_device,'HEAD',
  jsonb_build_object('conversationId',p_conversation));
end $$;
-- SEND is fenced on the head this installation has already applied, so the same
-- HEAD the client would read is what the fixture presents.
create function pg_temp.wake_send(p_device text,p_conversation text,p_recipient text,
 p_message text,p_body text) returns jsonb language plpgsql as $$
declare h jsonb;
begin
 perform pg_temp.wake_use(p_device);
 h:=public.norfold_chat_exchange(auth.uid()::text,p_device,'HEAD',jsonb_build_object('conversationId',p_conversation));
 return public.norfold_chat_exchange(auth.uid()::text,p_device,'SEND',jsonb_build_object(
  'conversationId',p_conversation,'recipientId',p_recipient,'messageId',p_message,'body',p_body,
  'messageType','TEXT','expectedEpoch',h->>'epoch','expectedHead',h));
end $$;
grant execute on function pg_temp.wake_use(text),pg_temp.wake_head(text,text),
 pg_temp.wake_send(text,text,text,text,text) to authenticated;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-9e00-000000000001',true);
select pg_temp.wake_use('00000000-0000-4000-9e00-000000000011');
select public.norfold_chat_exchange(auth.uid()::text,'00000000-0000-4000-9e00-000000000011','REGISTER','{"platform":"web"}');
select set_config('request.jwt.claim.sub','00000000-0000-4000-9e00-000000000002',true);
select pg_temp.wake_use('00000000-0000-4000-9e00-000000000021');
select public.norfold_chat_exchange(auth.uid()::text,'00000000-0000-4000-9e00-000000000021','REGISTER','{"platform":"android"}');

-- A's first approach (message 101): a CHAT_REQUEST, content-free in FCM but a
-- full delivery object.
select set_config('request.jwt.claim.sub','00000000-0000-4000-9e00-000000000001',true);
select pg_temp.wake_use('00000000-0000-4000-9e00-000000000011');
select set_config('wake.conversation',public.norfold_chat_exchange(
 auth.uid()::text,'00000000-0000-4000-9e00-000000000011','CREATE',
 '{"otherId":"00000000-0000-4000-9e00-000000000002"}')#>>'{}',true);
select pg_temp.wake_send('00000000-0000-4000-9e00-000000000011',current_setting('wake.conversation'),
 '00000000-0000-4000-9e00-000000000002','00000000-0000-4000-9e00-000000000101',
 'A first approach that names its own message');

-- ---------------------------------------------------------------------------
-- 1. The request wake's delivery names message 101 and keeps every legacy key.
--    The expected object is built from the wake, message and device rows, so a
--    renamed key, a removed key, an added key or a changed value fails equality.
-- ---------------------------------------------------------------------------
reset role;
do $$
declare claim record; v jsonb; v_wake_message text; v_epoch text;
begin
 select d.wake_id,d.device_id,d.claim_token into claim from public.norfold_claim_chat_external_wakes(100) d
  join public.chat_external_wakes w on w.id=d.wake_id
  where w.message_id='00000000-0000-4000-9e00-000000000101';
 assert claim.wake_id is not null,'the request wake was not queued';
 v:=public.norfold_chat_external_wake_delivery(claim.wake_id,claim.device_id,claim.claim_token);
 assert v is not null,'the request wake is no longer deliverable';
 select w.message_id into v_wake_message from public.chat_external_wakes w where w.id=claim.wake_id;
 select public.norfold_chat_relationship_epoch(c) into v_epoch
  from public.chat_conversations c where c.id=current_setting('wake.conversation');
 assert v->>'messageId'=v_wake_message,'the delivery does not name the wake''s own message';
 assert v->>'messageId'='00000000-0000-4000-9e00-000000000101','the delivery names another message';
 assert v->>'messageId'<>claim.wake_id,'the delivery names the wake, not the message';
 assert jsonb_typeof(v->'messageId')='string','messageId is not a JSON string';
 assert v=jsonb_build_object(
  'wakeId',claim.wake_id,
  'recipientId','00000000-0000-4000-9e00-000000000002',
  'conversationId',current_setting('wake.conversation'),
  'kind','CHAT_REQUEST',
  'token','synthetic-wake-identity-device',
  'sender','Amina Wake',
  'preview','A first approach that names its own message',
  'messageId','00000000-0000-4000-9e00-000000000101',
  'epoch',v_epoch),
  'the request delivery is not the expected object: '||v::text;
end $$;

-- ---------------------------------------------------------------------------
-- 2. B accepts, A sends message 102, and the accepted wake names message 102 -
--    a different id in the same conversation, which is the distinction the
--    client needs.
-- ---------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-9e00-000000000002',true);
select pg_temp.wake_use('00000000-0000-4000-9e00-000000000021');
select public.norfold_chat_exchange(auth.uid()::text,'00000000-0000-4000-9e00-000000000021','ACCEPT',
 jsonb_build_object('conversationId',current_setting('wake.conversation'),
  'expectedEpoch',pg_temp.wake_head('00000000-0000-4000-9e00-000000000021',
   current_setting('wake.conversation'))->>'epoch'));
select set_config('request.jwt.claim.sub','00000000-0000-4000-9e00-000000000001',true);
select pg_temp.wake_send('00000000-0000-4000-9e00-000000000011',current_setting('wake.conversation'),
 '00000000-0000-4000-9e00-000000000002','00000000-0000-4000-9e00-000000000102',
 'Connected wake names its own message');

reset role;
do $$
declare claim record; v jsonb; v_epoch text;
begin
 select d.wake_id,d.device_id,d.claim_token into claim from public.norfold_claim_chat_external_wakes(100) d
  join public.chat_external_wakes w on w.id=d.wake_id
  where w.message_id='00000000-0000-4000-9e00-000000000102';
 assert claim.wake_id is not null,'the accepted wake was not queued';
 v:=public.norfold_chat_external_wake_delivery(claim.wake_id,claim.device_id,claim.claim_token);
 assert v is not null,'the accepted wake is no longer deliverable';
 select public.norfold_chat_relationship_epoch(c) into v_epoch
  from public.chat_conversations c where c.id=current_setting('wake.conversation');
 assert v->>'messageId'='00000000-0000-4000-9e00-000000000102','the accepted delivery names another message';
 assert v->>'messageId'<>claim.wake_id,'the accepted delivery names the wake, not the message';
 -- Same conversation, same recipient, different message: exactly the pair the
 -- client cannot distinguish without the new key.
 assert v->>'conversationId'=current_setting('wake.conversation'),'another conversation';
 assert v->>'recipientId'='00000000-0000-4000-9e00-000000000002','another recipient';
 assert v=jsonb_build_object(
  'wakeId',claim.wake_id,
  'recipientId','00000000-0000-4000-9e00-000000000002',
  'conversationId',current_setting('wake.conversation'),
  'kind','CHAT_CONNECTED',
  'token','synthetic-wake-identity-device',
  'sender','Amina Wake',
  'preview','Connected wake names its own message',
  'messageId','00000000-0000-4000-9e00-000000000102',
  'epoch',v_epoch),
  'the accepted delivery is not the expected object: '||v::text;
end $$;

-- ---------------------------------------------------------------------------
-- 3. The replacement kept the reader's contract: still security definer, still
--    volatile, still pinned to public, pg_temp, and still reachable only through
--    the admitted wrapper - no grant moved to a client role or to service_role.
-- ---------------------------------------------------------------------------
do $$
declare v_oid regprocedure:='public.norfold_chat_external_wake_delivery_authority_legacy_internal(text,text,text)';
begin
 assert (select prosecdef from pg_proc where oid=v_oid),'the delivery reader is no longer security definer';
 assert (select provolatile from pg_proc where oid=v_oid)='v','the delivery reader is no longer volatile';
 assert (select proconfig @> array['search_path=public, pg_temp'] from pg_proc where oid=v_oid),
  'the delivery reader lost its search_path';
 assert not has_function_privilege('authenticated',v_oid,'execute'),'a client role can call the delivery reader';
 assert not has_function_privilege('anon',v_oid,'execute'),'anonymous can call the delivery reader';
 assert not has_function_privilege('service_role',v_oid,'execute'),
  'service_role gained a direct grant on the delivery reader';
 assert has_function_privilege('service_role',
  'public.norfold_chat_external_wake_delivery(text,text,text)','execute'),
  'service_role lost the admitted wrapper';
end $$;

select 'PASS chat wake message identity: messageId is the wake''s own message, legacy keys unchanged on request and accepted wakes, reader contract preserved' as result;
rollback;
