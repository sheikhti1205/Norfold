-- A refused first approach was withheld from the recipient's request state but
-- still produced chat_message_audience and chat_mailbox rows: this enqueue
-- decided visibility from the global block table alone, so a stranger refused
-- by the recipient's contact rules could still reach the recipient's SYNC.
--
-- One decision owner: audience and echo are now computed here, where every
-- accepted message and every media publication already passes. Single SEND,
-- SEND_BATCH and the media attachment trigger cannot diverge again.
--
-- Why state-at-enqueue equals the sender's decision
--   findback_chat_send_item_internal locks the conversation `for update`, reads
--   the contact predicate, and only then inserts the message. When the peer's
--   open-inbox consent applies it moves the same row to CONNECTED before the
--   insert, so an enqueue that still sees REQUEST saw a send that did not
--   auto-connect - and findback_contact_permits_internal returns the same answer
--   the sender path used. The inserted row cannot change that answer: in
--   REQUEST it carries a NULL receipt_connection_epoch, and any older non-NULL
--   epoch in the conversation means the pair was already CONNECTED, which is
--   exactly the predicate's "not a stranger" proof. The caller holds the row
--   lock through commit, so no concurrent boundary can move the state between
--   the sender's read and this one.
--
-- Callers in the final chain:
--   findback_chat_send_item_internal (20261128190000:155), shared by single
--   SEND and SEND_BATCH; and findback_chat_media_wake_attached
--   (20261103010000:73), the PENDING->ATTACHED attachment trigger. Earlier send
--   owners that called this function were replaced or dropped before this
--   migration, so no unrelated lane changes.
begin;

create or replace function public.findback_enqueue_chat_mailbox(p_message_id text)
returns void language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare m public.chat_messages%rowtype; c public.chat_conversations%rowtype;
 v_blocked boolean; v_peer text; v_withheld boolean;
begin
 select * into m from public.chat_messages where id=p_message_id;
 if not found then return; end if;
 select * into c from public.chat_conversations where id=m.conversation_id;
 v_blocked:=public.findback_is_blocked_pair(c.user_a,c.user_b);
 -- The peer is the participant who did not write the message. A REQUEST first
 -- approach is withheld exactly when the recipient's rules refuse a stranger,
 -- matching the send owner; the author's audience and echo stay unconditional.
 v_peer:=case when c.user_a=m.sender_id then c.user_b else c.user_a end;
 v_withheld:=v_blocked or (c.state='REQUEST'
  and not public.findback_contact_permits_internal(v_peer,c.id));
 insert into public.chat_message_audience(message_id,user_id)
 select m.id,u.id from public.users u where u.id=m.sender_id or (not v_withheld and u.id in(c.user_a,c.user_b))
 on conflict do nothing;
 insert into public.chat_mailbox(device_id,message_id,conversation_id)
 select d.id,m.id,c.id from public.chat_devices d where
  d.user_id=m.sender_id or (not v_withheld and d.user_id in(c.user_a,c.user_b))
 on conflict(device_id,message_id) do nothing;
end $$;

-- Reproduce the existing internal posture from 20261024100000: not a client RPC.
revoke all on function public.findback_enqueue_chat_mailbox(text) from public, anon, authenticated;

comment on function public.findback_enqueue_chat_mailbox(text) is
 'Audience and mailbox owner for every accepted message. A first approach in REQUEST state is withheld from the peer when a global block or the recipient''s contact rules refuse it; the author always receives audience and echo rows.';

notify pgrst, 'reload schema';

commit;
