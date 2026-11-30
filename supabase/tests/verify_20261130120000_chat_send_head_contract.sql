-- Contract probe for the optional head observation added by
-- 20261130120000_chat_send_single_lock.sql.
--
-- Run on the disposable full-chain SQL fixture:
--   node scripts/sql-behavior.mjs --apply-chain \
--     --probe supabase/tests/verify_20261130120000_chat_send_head_contract.sql
--
-- Synthetic accounts and conversations only; every write rolls back. The send
-- owner is private, so this file calls it the way SEND_BATCH and the reply-token
-- path do: with the conversation row already locked and handed in. That is the
-- only shape in which the head gate runs, so this is the code under test:
--
--   * `p_expected_head` (bare position) match -> ACCEPTED, mismatch -> REFUSED;
--   * `p_expected_head_json` object match -> ACCEPTED, any other shape -> REFUSED;
--   * both null -> no gate at all, so the batch and reply-token callers are
--     unchanged;
--   * a replay of an accepted id answers REPLAY before the gate, whatever head
--     was sent;
--   * a colliding id still answers CONFLICT with a locked row and 22023 without;
--   * the head row the gate needs is created by the gate itself when absent;
--   * the enqueue's new optional arguments produce exactly the rows the
--     one-argument read path produced, including the withheld first approach.
begin;

create function pg_temp.head_id(n int) returns text language sql immutable as $$
 select '00000000-0000-4000-9981-'||lpad(n::text,12,'0')
$$;
create function pg_temp.head_device(n int) returns text language sql immutable as $$
 select '00000000-0000-4000-9983-'||lpad(n::text,12,'0')
$$;
-- Locked-row admission owner, the SEND_BATCH shape: no epoch demand, and the
-- caller's head observation is forwarded verbatim.
create function pg_temp.head_send(p_uid text,p_conv text,p_msg text,p_body text,
 p_head bigint,p_head_json jsonb) returns text language plpgsql as $$
declare c public.chat_conversations%rowtype;
begin
 select * into c from public.chat_conversations where id=p_conv for update;
 if not found then raise exception 'fixture conversation % missing',p_conv; end if;
 return public.findback_chat_send_item_internal(p_conv,p_body,p_msg,'TEXT',
  public.findback_chat_relationship_epoch(c),'{}'::jsonb,c,null,p_uid,p_head,p_head_json,false);
end $$;
create function pg_temp.head_gate(p_uid text,p_conv text,p_msg text,p_gate text) returns text
language plpgsql as $$
declare c public.chat_conversations%rowtype;
begin
 select * into c from public.chat_conversations where id=p_conv for update;
 if not found then raise exception 'fixture conversation % missing',p_conv; end if;
 return public.findback_chat_send_item_internal(p_conv,'gated',p_msg,'TEXT',
  public.findback_chat_relationship_epoch(c),'{}'::jsonb,c,p_gate,p_uid);
end $$;
-- The head the owner reads: create the row if absent, then observe it exactly as
-- the gate does.
create function pg_temp.head_obs(p_uid text,p_conv text) returns jsonb language plpgsql as $$
declare c public.chat_conversations%rowtype; h jsonb;
begin
 select * into c from public.chat_conversations where id=p_conv;
 insert into public.chat_conversation_heads(user_id,conversation_id) values(p_uid,p_conv)
  on conflict do nothing;
 h:=public.findback_chat_batch_head_internal(p_uid,c);
 if h is null then raise exception 'fixture head % / % is missing',p_uid,p_conv; end if;
 return h;
end $$;
create function pg_temp.head_pos(p_uid text,p_conv text) returns bigint language sql as $$
 select (pg_temp.head_obs(p_uid,p_conv)->>'position')::bigint
$$;

insert into public.users(id,username,email,phone,email_verified,created_at,updated_at) values
 (pg_temp.head_id(1),'head_a','head_a@example.invalid','+8801998100001',1,now(),now()),
 (pg_temp.head_id(2),'head_b','head_b@example.invalid','+8801998100002',1,now(),now()),
 (pg_temp.head_id(3),'head_c','head_c@example.invalid','+8801998100003',1,now(),now()),
 (pg_temp.head_id(4),'head_d','head_d@example.invalid','+8801998100004',1,now(),now());
insert into auth.users(id,email)
 select id::uuid,email from public.users where id in
  (pg_temp.head_id(1),pg_temp.head_id(2),pg_temp.head_id(3),pg_temp.head_id(4));
insert into auth.sessions(id,user_id) values
 (pg_temp.head_device(11)::uuid,pg_temp.head_id(1)::uuid),
 (pg_temp.head_device(12)::uuid,pg_temp.head_id(2)::uuid),
 (pg_temp.head_device(13)::uuid,pg_temp.head_id(3)::uuid),
 (pg_temp.head_device(14)::uuid,pg_temp.head_id(4)::uuid);
insert into public.chat_devices(user_id,device_id,platform,public_key,auth_session_id,enrollment_generation) values
 (pg_temp.head_id(1),pg_temp.head_device(1),'web','04'||repeat('ab',64),
  pg_temp.head_device(11)::uuid,pg_temp.head_device(11)::uuid),
 (pg_temp.head_id(2),pg_temp.head_device(2),'web','04'||repeat('ab',64),
  pg_temp.head_device(12)::uuid,pg_temp.head_device(12)::uuid),
 (pg_temp.head_id(3),pg_temp.head_device(3),'web','04'||repeat('ab',64),
  pg_temp.head_device(13)::uuid,pg_temp.head_device(13)::uuid),
 (pg_temp.head_id(4),pg_temp.head_device(4),'web','04'||repeat('ab',64),
  pg_temp.head_device(14)::uuid,pg_temp.head_device(14)::uuid);
-- Four conversations, four distinct unordered pairs: (a,b), (a,d), (b,c) and
-- (a,c). `ux_chat_conversations_pair` is unique on the pair, so no two rows may
-- repeat one; `head_d` exists so `head-9981-other` can be a second pair with
-- `head_a` while `head-9981-request` keeps (a,c) for the withheld approach.
insert into public.chat_conversations(id,user_a,user_b,state,initiated_by,request_epoch,receipt_connection_epoch) values
 ('head-9981-connected',pg_temp.head_id(1),pg_temp.head_id(2),'CONNECTED',pg_temp.head_id(1),
  'head-9981-request','head-9981-connection'),
 ('head-9981-other',pg_temp.head_id(1),pg_temp.head_id(4),'CONNECTED',pg_temp.head_id(1),
  'head-9981-request2','head-9981-connection2'),
 ('head-9981-fresh',pg_temp.head_id(2),pg_temp.head_id(3),'CONNECTED',pg_temp.head_id(2),
  'head-9981-request3','head-9981-connection3'),
 ('head-9981-request',pg_temp.head_id(1),pg_temp.head_id(3),'REQUEST',pg_temp.head_id(1),
  'head-9981-request-epoch',null);
insert into public.chat_member_state(conversation_id,user_id,mode,request_direction,request_epoch) values
 ('head-9981-connected',pg_temp.head_id(1),'CONNECTED','NONE',null),
 ('head-9981-connected',pg_temp.head_id(2),'CONNECTED','NONE',null),
 ('head-9981-other',pg_temp.head_id(1),'CONNECTED','NONE',null),
 ('head-9981-other',pg_temp.head_id(4),'CONNECTED','NONE',null),
 ('head-9981-fresh',pg_temp.head_id(2),'CONNECTED','NONE',null),
 ('head-9981-fresh',pg_temp.head_id(3),'CONNECTED','NONE',null),
 ('head-9981-request',pg_temp.head_id(1),'REQUEST','OUTGOING','head-9981-request-epoch'),
 ('head-9981-request',pg_temp.head_id(3),'REQUEST','INCOMING','head-9981-request-epoch');
-- The recipient of the first approach refuses every stranger, so the sender's
-- withheld decision is true and the enqueue must be told so.
insert into public.account_contact_rules(user_id,message_from) values
 (pg_temp.head_id(3),'NOBODY');

do $$
declare a text:=pg_temp.head_id(1); b text:=pg_temp.head_id(2);
 v_head0 jsonb; v_pos0 bigint; v_head1 jsonb; v_pos bigint; v_status text;
 c public.chat_conversations%rowtype;
begin
 -- ---- p_expected_head: bare position -----------------------------------------
 v_pos0:=pg_temp.head_pos(a,'head-9981-connected');
 assert v_pos0=0,'fixture head did not start at zero';
 v_head0:=pg_temp.head_obs(a,'head-9981-connected');
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(201),'head ok',v_pos0,null)='ACCEPTED',
  'a matching bare position was not accepted';
 assert pg_temp.head_pos(a,'head-9981-connected')=1,'the accepted message did not move the head';
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(202),'head stale',v_pos0,null)='REFUSED',
  'a stale bare position was not refused';
 assert not exists(select 1 from public.chat_messages where id=pg_temp.head_id(202)),
  'a refused bare position wrote a message';

 -- ---- p_expected_head_json: the observation object ---------------------------
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(203),'json stale',null,v_head0)='REFUSED',
  'a stale observation object was not refused';
 assert not exists(select 1 from public.chat_messages where id=pg_temp.head_id(203)),
  'a refused observation object wrote a message';
 v_head1:=pg_temp.head_obs(a,'head-9981-connected');
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(204),'json ok',null,v_head1)='ACCEPTED',
  'a matching observation object was not accepted';
 assert pg_temp.head_pos(a,'head-9981-connected')=2,'the second accepted message did not move the head';
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(205),'json null',null,'null'::jsonb)='REFUSED',
  'a JSON null observation was not refused (a new message must carry a head)';
 assert not exists(select 1 from public.chat_messages where id=pg_temp.head_id(205)),
  'a JSON null observation wrote a message';

 -- ---- replay bypasses the gate, exactly as the exchange did ------------------
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(204),'json ok',null,v_head0)='REPLAY',
  'a replay with a stale head was not recognised as a replay';
 assert pg_temp.head_pos(a,'head-9981-connected')=2,'a replay moved the head';
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(204),'json ok',0,null)='REPLAY',
  'a replay with a stale bare position was not recognised as a replay';

 -- ---- a colliding id ---------------------------------------------------------
 v_pos:=pg_temp.head_pos(a,'head-9981-other');
 assert pg_temp.head_send(a,'head-9981-other',pg_temp.head_id(206),'other conversation',v_pos,null)='ACCEPTED',
  'the fixture did not accept the id in its first conversation';
 assert pg_temp.head_send(a,'head-9981-connected',pg_temp.head_id(206),'second claim',null,null)='CONFLICT',
  'a locked caller did not get CONFLICT for a foreign id';
 begin
  select * into c from public.chat_conversations where id='head-9981-connected';
  perform public.findback_chat_send_item_internal('head-9981-connected','second claim',
   pg_temp.head_id(206),'TEXT',public.findback_chat_relationship_epoch(c),'{}'::jsonb,null,null,a);
  raise exception 'a direct call accepted a foreign message id';
 exception when sqlstate '22023' then null; end;
 assert (select count(*) from public.chat_messages where id=pg_temp.head_id(206))=1,
  'the foreign id produced a second message row';

 -- ---- the batch gate still short-circuits before the head gate ---------------
 assert pg_temp.head_gate(a,'head-9981-connected',pg_temp.head_id(207),'STALE_HEAD')='REFUSED',
  'a gated batch item was not refused';
 assert not exists(select 1 from public.chat_messages where id=pg_temp.head_id(207)),
  'a gated batch item wrote a message';

 -- ---- the gate creates the head row it needs --------------------------------
 delete from public.chat_conversation_heads
  where user_id=b and conversation_id='head-9981-fresh';
 assert pg_temp.head_send(b,'head-9981-fresh',pg_temp.head_id(208),'creates head',0,null)='ACCEPTED',
  'a send to a conversation without a head row was not accepted';
 assert exists(select 1 from public.chat_conversation_heads
  where user_id=b and conversation_id='head-9981-fresh'),
  'the send did not create the head row it compared';

 -- ---- the enqueue's optional arguments equal its read path ------------------
 assert (select count(*)=2 from public.chat_message_audience where message_id=pg_temp.head_id(201))
  and (select count(*)=2 from public.chat_mailbox where message_id=pg_temp.head_id(201)),
  'the locked-row enqueue did not fan out to both participants';
 perform public.findback_enqueue_chat_mailbox(pg_temp.head_id(201));
 assert (select count(*)=2 from public.chat_message_audience where message_id=pg_temp.head_id(201))
  and (select count(*)=2 from public.chat_mailbox where message_id=pg_temp.head_id(201)),
  'the one-argument enqueue disagreed with the locked-row enqueue';

 -- ---- a refused first approach is withheld by the pushed decision -----------
 assert pg_temp.head_send(a,'head-9981-request',pg_temp.head_id(209),'refused approach',0,null)='ACCEPTED',
  'the refused first approach was not accepted for its author';
 assert (select count(*)=1 from public.chat_message_audience
  where message_id=pg_temp.head_id(209) and user_id=a),
  'a refused first approach reached the recipient audience';
 assert (select count(*)=1 from public.chat_mailbox
  where message_id=pg_temp.head_id(209)),
  'a refused first approach reached a non-author mailbox';
 assert not exists(select 1 from public.chat_mailbox b
  join public.chat_devices d on d.id=b.device_id
  where b.message_id=pg_temp.head_id(209) and d.user_id=pg_temp.head_id(3)),
  'a refused first approach reached the refusing recipient device';
end $$;

select 'PASS chat SEND head contract: bare position and observation object match/mismatch, replay bypass, CONFLICT, head-row creation, enqueue parity' as result;
rollback;
