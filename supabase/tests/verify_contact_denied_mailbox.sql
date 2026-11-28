-- Behavioural contract for 20261128200000_contact_denied_mailbox.sql.
--
-- Run on the disposable full-chain SQL fixture:
--   node scripts/sql-behavior.mjs --apply-chain \
--     --probe supabase/tests/verify_contact_denied_mailbox.sql
--
-- Synthetic accounts and devices only. Every write rolls back. This proves the
-- mailbox owner agrees with the send owner for a refused first approach, for an
-- admitted stranger, for a global block, for CONNECTED, for SEND_BATCH, and for
-- media attachment publication.
begin;

create temp table denied_checks(name text primary key, passed boolean not null) on commit drop;
create function pg_temp.denied_check(p_name text,p_passed boolean) returns void
language plpgsql as $$
begin
 insert into denied_checks values(p_name,coalesce(p_passed,false));
end $$;
create function pg_temp.denied_claim(p_user text,p_session text) returns void language plpgsql as $$
begin
 perform set_config('request.jwt.claim.sub',p_user,true);
 perform set_config('request.jwt.claims',jsonb_build_object('session_id',p_session)::text,true);
end $$;
create function pg_temp.denied_id(n int) returns text language sql immutable as $$
 select '00000000-0000-4000-9961-'||lpad(n::text,12,'0')
$$;
create function pg_temp.denied_session(n int) returns uuid language sql immutable as $$
 select ('00000000-0000-4000-9962-'||lpad(n::text,12,'0'))::uuid
$$;
create function pg_temp.denied_device(n int) returns text language sql immutable as $$
 select '00000000-0000-4000-9963-'||lpad(n::text,12,'0')
$$;
-- Author-only visibility shared by the single SEND, block and batch cases.
create function pg_temp.denied_author_only(p_message text,p_author text,p_peer text) returns boolean
language sql stable as $$
 select (select count(*)=1 and bool_and(user_id=p_author)
   from public.chat_message_audience where message_id=p_message)
  and (select count(*)=1 and bool_and(d.user_id=p_author)
   from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where b.message_id=p_message)
  and not exists(select 1 from public.chat_message_audience
   where message_id=p_message and user_id=p_peer)
  and not exists(select 1 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where b.message_id=p_message and d.user_id=p_peer)
$$;

-- A (id 1) is the sender/initiator throughout. B, E, F, G and H refuse
-- strangers; D stays permissive so the block is proven by that cause alone.
insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (pg_temp.denied_id(1),'denied_a','denied_a@example.invalid','+8801996100001',1,now(),now()),
 (pg_temp.denied_id(2),'denied_b','denied_b@example.invalid','+8801996100002',1,now(),now()),
 (pg_temp.denied_id(4),'denied_d','denied_d@example.invalid','+8801996100004',1,now(),now()),
 (pg_temp.denied_id(5),'denied_e','denied_e@example.invalid','+8801996100005',1,now(),now()),
 (pg_temp.denied_id(6),'denied_f','denied_f@example.invalid','+8801996100006',1,now(),now()),
 (pg_temp.denied_id(7),'denied_g','denied_g@example.invalid','+8801996100007',1,now(),now()),
 (pg_temp.denied_id(8),'denied_h','denied_h@example.invalid','+8801996100008',1,now(),now());
insert into auth.users(id,email)
 select id::uuid,email from public.users where id like '00000000-0000-4000-9961-%';
insert into auth.sessions(id,user_id) values
 (pg_temp.denied_session(1),pg_temp.denied_id(1)::uuid),
 (pg_temp.denied_session(2),pg_temp.denied_id(2)::uuid),
 (pg_temp.denied_session(4),pg_temp.denied_id(4)::uuid),
 (pg_temp.denied_session(5),pg_temp.denied_id(5)::uuid),
 (pg_temp.denied_session(6),pg_temp.denied_id(6)::uuid),
 (pg_temp.denied_session(7),pg_temp.denied_id(7)::uuid),
 (pg_temp.denied_session(8),pg_temp.denied_id(8)::uuid);
insert into public.chat_devices(user_id,device_id,platform,public_key,auth_session_id,enrollment_generation) values
 (pg_temp.denied_id(1),pg_temp.denied_device(1),'web','04'||repeat('ab',64),pg_temp.denied_session(1),pg_temp.denied_session(1)),
 (pg_temp.denied_id(2),pg_temp.denied_device(2),'web','04'||repeat('ab',64),pg_temp.denied_session(2),pg_temp.denied_session(2)),
 (pg_temp.denied_id(4),pg_temp.denied_device(4),'web','04'||repeat('ab',64),pg_temp.denied_session(4),pg_temp.denied_session(4)),
 (pg_temp.denied_id(5),pg_temp.denied_device(5),'web','04'||repeat('ab',64),pg_temp.denied_session(5),pg_temp.denied_session(5)),
 (pg_temp.denied_id(6),pg_temp.denied_device(6),'web','04'||repeat('ab',64),pg_temp.denied_session(6),pg_temp.denied_session(6)),
 (pg_temp.denied_id(7),pg_temp.denied_device(7),'web','04'||repeat('ab',64),pg_temp.denied_session(7),pg_temp.denied_session(7)),
 (pg_temp.denied_id(8),pg_temp.denied_device(8),'web','04'||repeat('ab',64),pg_temp.denied_session(8),pg_temp.denied_session(8));
insert into public.account_contact_rules(user_id,message_from) values
 (pg_temp.denied_id(2),'NOBODY'),
 (pg_temp.denied_id(5),'NOBODY'),
 (pg_temp.denied_id(6),'NOBODY'),
 (pg_temp.denied_id(7),'NOBODY'),
 (pg_temp.denied_id(8),'NOBODY');

insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch) values
 ('denied-request-ab',pg_temp.denied_id(1),pg_temp.denied_id(2),'REQUEST',pg_temp.denied_id(1),'denied-request-ab',null),
 ('denied-request-ad',pg_temp.denied_id(1),pg_temp.denied_id(4),'REQUEST',pg_temp.denied_id(1),'denied-request-ad',null),
 ('denied-connected-ae',pg_temp.denied_id(1),pg_temp.denied_id(5),'CONNECTED',pg_temp.denied_id(1),'denied-request-ae','denied-connection-ae'),
 ('denied-request-af',pg_temp.denied_id(1),pg_temp.denied_id(6),'REQUEST',pg_temp.denied_id(1),'denied-request-af',null),
 ('denied-request-ag',pg_temp.denied_id(1),pg_temp.denied_id(7),'REQUEST',pg_temp.denied_id(1),'denied-request-ag',null),
 ('denied-connected-ah',pg_temp.denied_id(1),pg_temp.denied_id(8),'CONNECTED',pg_temp.denied_id(1),'denied-request-ah','denied-connection-ah');
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 ('denied-request-ab',pg_temp.denied_id(1),'REQUEST','OUTGOING','denied-request-ab'),
 ('denied-request-ab',pg_temp.denied_id(2),'REQUEST','INCOMING','denied-request-ab'),
 ('denied-request-ad',pg_temp.denied_id(1),'REQUEST','OUTGOING','denied-request-ad'),
 ('denied-request-ad',pg_temp.denied_id(4),'REQUEST','INCOMING','denied-request-ad'),
 ('denied-connected-ae',pg_temp.denied_id(1),'CONNECTED','NONE',null),
 ('denied-connected-ae',pg_temp.denied_id(5),'CONNECTED','NONE',null),
 ('denied-request-af',pg_temp.denied_id(1),'REQUEST','OUTGOING','denied-request-af'),
 ('denied-request-af',pg_temp.denied_id(6),'REQUEST','INCOMING','denied-request-af'),
 ('denied-request-ag',pg_temp.denied_id(1),'REQUEST','OUTGOING','denied-request-ag'),
 ('denied-request-ag',pg_temp.denied_id(7),'REQUEST','INCOMING','denied-request-ag'),
 ('denied-connected-ah',pg_temp.denied_id(1),'CONNECTED','NONE',null),
 ('denied-connected-ah',pg_temp.denied_id(8),'CONNECTED','NONE',null);

-- ---------------------------------------------------------------------------
-- 1. REQUEST, recipient refuses strangers (message_from NOBODY).
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(1),pg_temp.denied_session(1)::text);
select set_config('denied.head_ab',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-request-ab'))::text,true);
select set_config('denied.send_ab',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND',jsonb_build_object(
  'conversationId','denied-request-ab','recipientId',pg_temp.denied_id(2),
  'messageId',pg_temp.denied_id(101),'body','refused first approach','messageType','TEXT',
  'expectedEpoch',current_setting('denied.head_ab')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_ab')::jsonb))::text,true);
select pg_temp.denied_claim(pg_temp.denied_id(2),pg_temp.denied_session(2)::text);
select set_config('denied.sync_ab',public.findback_chat_exchange(pg_temp.denied_id(2),
 pg_temp.denied_device(2),'SYNC','{}'::jsonb)::text,true);
reset role;

select pg_temp.denied_check('1 refused REQUEST: send accepted and echoed only to the author',
 (current_setting('denied.send_ab')::jsonb)#>>'{}'=pg_temp.denied_id(101)
 and pg_temp.denied_author_only(pg_temp.denied_id(101),pg_temp.denied_id(1),pg_temp.denied_id(2)));
select pg_temp.denied_check('1 refused REQUEST: recipient SYNC returns zero envelopes',
 jsonb_array_length(current_setting('denied.sync_ab')::jsonb)=0);

-- ---------------------------------------------------------------------------
-- 2. The same conversation once the recipient permits strangers.
-- ---------------------------------------------------------------------------
update public.account_contact_rules set message_from='ANYONE'
 where user_id=pg_temp.denied_id(2);
set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(1),pg_temp.denied_session(1)::text);
select set_config('denied.head_ab2',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-request-ab'))::text,true);
select set_config('denied.send_ab2',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND',jsonb_build_object(
  'conversationId','denied-request-ab','recipientId',pg_temp.denied_id(2),
  'messageId',pg_temp.denied_id(111),'body','admitted first approach','messageType','TEXT',
  'expectedEpoch',current_setting('denied.head_ab2')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_ab2')::jsonb))::text,true);
select pg_temp.denied_claim(pg_temp.denied_id(2),pg_temp.denied_session(2)::text);
select set_config('denied.sync_ab2',public.findback_chat_exchange(pg_temp.denied_id(2),
 pg_temp.denied_device(2),'SYNC','{}'::jsonb)::text,true);
reset role;

select pg_temp.denied_check('2 permitted REQUEST: both participants receive audience and mailbox rows',
 (select count(*)=2 from public.chat_message_audience where message_id=pg_temp.denied_id(111))
 and (select count(*)=2 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where b.message_id=pg_temp.denied_id(111)));
select pg_temp.denied_check('2 permitted REQUEST: recipient SYNC carries the message',
 jsonb_array_length(current_setting('denied.sync_ab2')::jsonb)=1
 and (select bool_and(x#>>'{event,message,id}'=pg_temp.denied_id(111))
   from jsonb_array_elements(current_setting('denied.sync_ab2')::jsonb) x));

-- ---------------------------------------------------------------------------
-- 3. Global block between the participants, recipient permissive by rule.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(4),pg_temp.denied_session(4)::text);
select public.findback_block_user(pg_temp.denied_id(1));
select pg_temp.denied_claim(pg_temp.denied_id(1),pg_temp.denied_session(1)::text);
select set_config('denied.head_ad',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-request-ad'))::text,true);
select set_config('denied.send_ad',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND',jsonb_build_object(
  'conversationId','denied-request-ad','recipientId',pg_temp.denied_id(4),
  'messageId',pg_temp.denied_id(121),'body','blocked first approach','messageType','TEXT',
  'expectedEpoch',current_setting('denied.head_ad')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_ad')::jsonb))::text,true);
select pg_temp.denied_claim(pg_temp.denied_id(4),pg_temp.denied_session(4)::text);
select set_config('denied.sync_ad',public.findback_chat_exchange(pg_temp.denied_id(4),
 pg_temp.denied_device(4),'SYNC','{}'::jsonb)::text,true);
reset role;

select pg_temp.denied_check('3 global block: block is present and the peer receives nothing',
 public.findback_is_blocked_pair(pg_temp.denied_id(1),pg_temp.denied_id(4))
 and pg_temp.denied_author_only(pg_temp.denied_id(121),pg_temp.denied_id(1),pg_temp.denied_id(4))
 and jsonb_array_length(current_setting('denied.sync_ad')::jsonb)=0);

-- ---------------------------------------------------------------------------
-- 4. CONNECTED: the recipient always receives, even with message_from NOBODY.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(1),pg_temp.denied_session(1)::text);
select set_config('denied.head_ae',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-connected-ae'))::text,true);
select set_config('denied.send_ae',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND',jsonb_build_object(
  'conversationId','denied-connected-ae','recipientId',pg_temp.denied_id(5),
  'messageId',pg_temp.denied_id(131),'body','connected text','messageType','TEXT',
  'expectedEpoch',current_setting('denied.head_ae')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_ae')::jsonb))::text,true);
select pg_temp.denied_claim(pg_temp.denied_id(5),pg_temp.denied_session(5)::text);
select set_config('denied.sync_ae',public.findback_chat_exchange(pg_temp.denied_id(5),
 pg_temp.denied_device(5),'SYNC','{}'::jsonb)::text,true);
reset role;

select pg_temp.denied_check('4 CONNECTED ignores contact refusal for both participants',
 (select count(*)=2 from public.chat_message_audience where message_id=pg_temp.denied_id(131))
 and (select count(*)=2 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
   where b.message_id=pg_temp.denied_id(131))
 and jsonb_array_length(current_setting('denied.sync_ae')::jsonb)=1
 and (select bool_and(x#>>'{event,message,id}'=pg_temp.denied_id(131))
   from jsonb_array_elements(current_setting('denied.sync_ae')::jsonb) x));

-- ---------------------------------------------------------------------------
-- 5. The same refusal through SEND and SEND_BATCH must produce one shape.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(1),pg_temp.denied_session(1)::text);
select set_config('denied.head_af',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-request-af'))::text,true);
select set_config('denied.send_af',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND',jsonb_build_object(
  'conversationId','denied-request-af','recipientId',pg_temp.denied_id(6),
  'messageId',pg_temp.denied_id(151),'body','refused through send','messageType','TEXT',
  'expectedEpoch',current_setting('denied.head_af')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_af')::jsonb))::text,true);
select set_config('denied.head_ag',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-request-ag'))::text,true);
select set_config('denied.batch_ag',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND_BATCH',jsonb_build_object(
  'conversationId','denied-request-ag','recipientId',pg_temp.denied_id(7),
  'expectedEpoch',current_setting('denied.head_ag')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_ag')::jsonb,
  'messages',jsonb_build_array(jsonb_build_object(
   'messageId',pg_temp.denied_id(161),'body','refused through batch'))))::text,true);
select pg_temp.denied_claim(pg_temp.denied_id(6),pg_temp.denied_session(6)::text);
select set_config('denied.sync_af',public.findback_chat_exchange(pg_temp.denied_id(6),
 pg_temp.denied_device(6),'SYNC','{}'::jsonb)::text,true);
select pg_temp.denied_claim(pg_temp.denied_id(7),pg_temp.denied_session(7)::text);
select set_config('denied.sync_ag',public.findback_chat_exchange(pg_temp.denied_id(7),
 pg_temp.denied_device(7),'SYNC','{}'::jsonb)::text,true);
reset role;

select pg_temp.denied_check('5 SEND_BATCH reports the accepted item without revealing the refusal',
 (current_setting('denied.batch_ag')::jsonb)->'outcomes'=jsonb_build_array(
  jsonb_build_object('messageId',pg_temp.denied_id(161),'status','ACCEPTED')));
select pg_temp.denied_check('5 SEND and SEND_BATCH yield the identical author-only shape',
 pg_temp.denied_author_only(pg_temp.denied_id(151),pg_temp.denied_id(1),pg_temp.denied_id(6))
 and pg_temp.denied_author_only(pg_temp.denied_id(161),pg_temp.denied_id(1),pg_temp.denied_id(7))
 and (select count(*) from public.chat_message_audience where message_id=pg_temp.denied_id(151))
  = (select count(*) from public.chat_message_audience where message_id=pg_temp.denied_id(161))
 and (select count(*) from public.chat_mailbox where message_id=pg_temp.denied_id(151))
  = (select count(*) from public.chat_mailbox where message_id=pg_temp.denied_id(161))
 and jsonb_array_length(current_setting('denied.sync_af')::jsonb)=0
 and jsonb_array_length(current_setting('denied.sync_ag')::jsonb)=0);

-- ---------------------------------------------------------------------------
-- 6. Media publication still enqueues for a permitted recipient. The send
--    enqueued for H's first installation; the attachment commit is the only
--    path that can enqueue H's second installation.
-- ---------------------------------------------------------------------------
set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(1),pg_temp.denied_session(1)::text);
select set_config('denied.head_ah',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'HEAD',jsonb_build_object('conversationId','denied-connected-ah'))::text,true);
select set_config('denied.send_ah',public.findback_chat_exchange(pg_temp.denied_id(1),
 pg_temp.denied_device(1),'SEND',jsonb_build_object(
  'conversationId','denied-connected-ah','recipientId',pg_temp.denied_id(8),
  'messageId',pg_temp.denied_id(171),'body','','messageType','MEDIA',
  'expectedEpoch',current_setting('denied.head_ah')::jsonb->>'epoch',
  'expectedHead',current_setting('denied.head_ah')::jsonb))::text,true);
reset role;

insert into public.chat_devices(user_id,device_id,platform,public_key,auth_session_id,enrollment_generation) values
 (pg_temp.denied_id(8),pg_temp.denied_device(82),'android','04'||repeat('ab',64),pg_temp.denied_session(8),pg_temp.denied_session(8));
insert into public.chat_media_attachments(id,message_id,author_id,conversation_id,connection_epoch,block_epoch,object_key)
select pg_temp.denied_id(201),pg_temp.denied_id(171),pg_temp.denied_id(1),c.id,
 c.receipt_connection_epoch,c.receipt_block_epoch,'denied-media/201'
from public.chat_conversations c where c.id='denied-connected-ah';
select pg_temp.denied_check('6 media publication: the second installation waits with no mailbox row',
 not exists(select 1 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
  where b.message_id=pg_temp.denied_id(171) and d.device_id=pg_temp.denied_device(82)));

update public.chat_media_attachments set state='ATTACHED',sha256=repeat('a',64),mime='image/jpeg',
 byte_size=1024,width=64,height=64,expires_at=clock_timestamp()+interval '30 days'
 where id=pg_temp.denied_id(201);

set local role authenticated;
select pg_temp.denied_claim(pg_temp.denied_id(8),pg_temp.denied_session(8)::text);
select set_config('denied.sync_ah',public.findback_chat_exchange(pg_temp.denied_id(8),
 pg_temp.denied_device(82),'SYNC','{}'::jsonb)::text,true);
reset role;

select pg_temp.denied_check('6 media publication enqueues the second installation for a permitted recipient',
 (current_setting('denied.send_ah')::jsonb)#>>'{}'=pg_temp.denied_id(171)
 and exists(select 1 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
  where b.message_id=pg_temp.denied_id(171) and d.device_id=pg_temp.denied_device(82))
 and (select count(*)=2 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
  where b.message_id=pg_temp.denied_id(171) and d.user_id=pg_temp.denied_id(8))
 and (select count(*)=1 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
  where b.message_id=pg_temp.denied_id(171) and d.user_id=pg_temp.denied_id(1))
 and public.findback_chat_media_visible_internal(pg_temp.denied_id(8),pg_temp.denied_id(201))
 and jsonb_array_length(current_setting('denied.sync_ah')::jsonb)=1
 and (select bool_and(x#>>'{event,message,id}'=pg_temp.denied_id(171))
   from jsonb_array_elements(current_setting('denied.sync_ah')::jsonb) x));

do $$
declare failures text;
begin
 select string_agg(name,E'\n' order by name) into failures from denied_checks where not passed;
 if failures is not null then raise exception E'Contact-denied mailbox violations:\n%',failures; end if;
end $$;
select 'PASS contact-denied mailbox visibility matches send admission' as result;
rollback;
