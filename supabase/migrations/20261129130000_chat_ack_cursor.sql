-- One applied-position cursor per installation and conversation.
--
-- WHAT WAS WRONG. A caught-up SYNC page carries up to 100 mailbox envelopes and
-- the client acknowledged each one with its own `ACK` exchange. A 100-message
-- burst therefore paid 100 settlement round trips after its last send, on top of
-- the send and the echo read that already settle it, and every extra device in
-- the account repeated that cost.
--
-- WHAT REPLACES IT. `findback_chat_ack_conversation` names no rows. It raises a
-- monotone cursor for one installation and one conversation and, in the same
-- statement set, acknowledges that device's own mailbox rows whose publication
-- position is at or below the cursor:
--
--   * The ordering value is `chat_conversation_log.position`. It is scoped to
--     (user, conversation) there -- primary key (user_id, conversation_id,
--     position) in 20261103020000_norfold_conversation_heads.sql:17-28 -- and
--     `findback_chat_append_position_internal` allocates it as an unbroken
--     increment per (user, conversation) (:44-50). `CONVERSATION_SYNC` pages by
--     exactly that value (:183-187) and rejects a range with a hole (:188), so
--     "applied through position P" is the same statement the client already
--     applies, expressed once instead of once per row.
--   * The mailbox row itself carries no ordering column
--     (20261024100000_r3_chat_mailbox.sql:31-42); it reaches the position through
--     its message id, which is why the update below joins the log rather than
--     storing a second order.
--   * `greatest` makes the raise idempotent: a retry, a duplicate or an
--     out-of-order arrival can only leave the cursor where it was. A lost
--     acknowledgement costs nothing, because the same position re-raises
--     harmlessly and the mailbox redelivers anything still unacknowledged.
--
-- AUTHORITY. Naming no rows does not remove the device boundary: the cursor
-- still names an installation, so the call runs through
-- `findback_device_admission(p_device_id)` exactly as the send and media
-- wrappers do. The legacy single-row `findback_ack_chat_message` gains the same
-- gate, so an old client cannot use it to acknowledge another session's
-- installation. That function stays callable only through the canonical
-- exchange; it remains for clients that predate this cursor and are not used by
-- the current one.
--
-- LIMIT, STATED HONESTLY. The update acknowledges a deliverable row below the
-- cursor even if this device never read that particular page. For LIVE rows the
-- log position and the mailbox reader's event order are both the insert order,
-- so a row below the cursor was already returned or is intentionally
-- undeliverable (a blocked pair is never enqueued, 20261026020000:98-103; a
-- pending peer photo has no log position until it becomes visible,
-- 20261103020000:59-62,76-77). A backfilled row whose `sent_at` order differs
-- from its insert order could in principle be settled a page early; that window
-- is limited to rows enqueued before the 20261103 backfill and still unacked,
-- and is reported rather than papered over.
--
-- ADDITIVE ONLY. No table or column is dropped, no row is deleted, and every
-- write is idempotent. The wake trigger below only calls an existing dispatcher.
--
-- LIVE-PENDING. supabase/tests/verify_20261129130000_chat_ack_cursor.sql proves
-- the catalog shape and the rolled-back behavior on a disposable database.
begin;

create table if not exists public.chat_conversation_acks (
  device_id       text not null references public.chat_devices(id) on delete cascade,
  conversation_id text not null references public.chat_conversations(id) on delete cascade,
  applied_through bigint not null default 0 check(applied_through between 0 and 9007199254740991),
  updated_at      timestamptz not null default clock_timestamp(),
  primary key(device_id, conversation_id)
);
alter table public.chat_conversation_acks enable row level security;
revoke all on public.chat_conversation_acks from public,anon,authenticated,service_role;

create or replace function public.findback_chat_ack_conversation(
 p_device_id text,p_conversation_id text,p_applied_through bigint
) returns bigint language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_uid text:=auth.uid()::text; v_device text; v_through bigint;
begin
 if v_uid is null then raise exception 'Not authenticated' using errcode='28000'; end if;
 if p_applied_through is null or p_applied_through<0 or p_applied_through>9007199254740991 then
  raise exception 'Invalid position' using errcode='22023'; end if;
 -- The caller's session must own this installation. The cursor names no rows, but
 -- it still names a device, and a session may advance only its own.
 perform public.findback_device_admission(p_device_id);
 select d.id into v_device from public.chat_devices d
  where d.user_id=v_uid and d.device_id=p_device_id;
 if v_device is null then raise exception 'Device unavailable' using errcode='42501'; end if;
 if not exists(select 1 from public.chat_conversations c
   where c.id=p_conversation_id and v_uid in(c.user_a,c.user_b)) then
  raise exception 'Conversation unavailable' using errcode='42501'; end if;
 -- Never store a position the account has not published yet: a malformed or
 -- over-eager caller cannot ack rows that will only be created later. The clamp
 -- reads the same head CONVERSATION_SYNC reports.
 select least(p_applied_through,coalesce(h.position,0)) into v_through
  from public.chat_conversation_heads h
  where h.user_id=v_uid and h.conversation_id=p_conversation_id;
 v_through:=coalesce(v_through,0);
 insert into public.chat_conversation_acks(device_id,conversation_id,applied_through)
 values(v_device,p_conversation_id,v_through)
 on conflict(device_id,conversation_id) do update
  set applied_through=greatest(public.chat_conversation_acks.applied_through,excluded.applied_through),
   updated_at=clock_timestamp()
 returning applied_through into v_through;
 -- One statement settles the page. A retry re-raises the same cursor and matches
 -- an already-acknowledged subset (acked_at is kept), so a lost reply cannot
 -- scatter state. Rows above the cursor, other installations and other accounts
 -- are untouched because the update is scoped by this device row and this
 -- account's log.
 update public.chat_mailbox b set acked_at=coalesce(b.acked_at,clock_timestamp())
 from public.chat_conversation_log l
 where b.device_id=v_device and b.conversation_id=p_conversation_id and b.acked_at is null
  and l.user_id=v_uid and l.conversation_id=b.conversation_id and l.kind='MESSAGE'
  and l.message_id=b.message_id and l.position<=v_through;
 return v_through;
end $$;
revoke all on function public.findback_chat_ack_conversation(text,text,bigint) from public,anon;
grant execute on function public.findback_chat_ack_conversation(text,text,bigint) to authenticated;

-- The mailbox envelope now carries the publication position the cursor needs.
-- A row without a log row (a pending peer photo has none until it is visible)
-- reports null and simply cannot settle through the cursor, which keeps it
-- eligible for the delivery that becomes possible later.
create or replace function public.findback_chat_mailbox_internal(p_device text,p_ids text[]) returns setof jsonb
language plpgsql stable security definer set search_path=public,pg_temp as $$
declare u text:=auth.uid()::text;
begin
 if u is null then raise exception 'Not authenticated' using errcode='28000'; end if;
 return query select jsonb_build_object('accountId',u,'deviceId',p_device,'mailboxId',b.id,
  'position',l.position,
  'event',jsonb_build_object('kind','TEXT','eventId',m.id,'sequence',m.event_sequence,
   'serverTime',floor(extract(epoch from m.sent_at)*1000)::bigint,'message',
   jsonb_build_object('id',m.id,'conversationId',c.id,'authorId',m.sender_id,
    'recipientId',case when c.user_a=m.sender_id then c.user_b else c.user_a end,
    'body',m.body,'messageType',m.message_type,
    'createdAt',coalesce(round(extract(epoch from m.client_sent_at)*1000)::bigint,
     round(extract(epoch from m.sent_at)*1000)::bigint))
    ||case when m.context_report_id is null then '{}'::jsonb else jsonb_build_object('contextReportId',m.context_report_id) end
    ||case when m.reply_to_id is null then '{}'::jsonb else jsonb_build_object('replyToId',m.reply_to_id) end
    ||case when m.message_type='LOCATION' then jsonb_build_object('location',jsonb_build_object('lat',m.location_lat,'lng',m.location_lng,'accuracy',m.location_accuracy_m)) else '{}'::jsonb end))
 from public.chat_mailbox b join public.chat_devices d on d.id=b.device_id
 join public.chat_messages m on m.id=b.message_id join public.chat_conversations c on c.id=b.conversation_id
 left join public.chat_conversation_log l on l.user_id=u and l.conversation_id=c.id
  and l.kind='MESSAGE' and l.message_id=m.id
 where d.user_id=u and d.device_id=p_device and b.acked_at is null and b.expires_at>clock_timestamp()
  and (p_ids is null or m.id=any(p_ids)) and m.unsent_at is null and (m.body<>'' or m.message_type in('MEDIA','LOCATION','VOICE'))
  and (m.sender_id=u or not public.findback_is_blocked_pair(c.user_a,c.user_b))
  and (m.sender_id=u or m.message_type not in('MEDIA','VOICE') or exists(select 1 from public.chat_media_attachments a
   where a.message_id=m.id and public.findback_chat_media_visible_internal(u,a.id)))
 order by m.event_sequence limit 100;
end $$;

-- The legacy single-row acknowledgement keeps its behavior but now requires the
-- same installation admission as everything else that names a device. An already
-- installed client on its own enrolled session is unaffected; a session trying to
-- acknowledge another installation's row is refused before the update.
create or replace function public.findback_ack_chat_message(p_mailbox_id text,p_device_id text)
returns void language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare v_uid text:=auth.uid()::text;
begin
 if v_uid is null then raise exception 'Not authenticated' using errcode='28000'; end if;
 perform public.findback_device_admission(p_device_id);
 update public.chat_mailbox b set acked_at=coalesce(acked_at,clock_timestamp())
 where b.id=p_mailbox_id and exists(select 1 from public.chat_devices d where d.id=b.device_id and d.user_id=v_uid and d.device_id=p_device_id);
end $$;

-- A queued chat wake dispatches immediately instead of waiting for the throttled
-- scheduled drain. The existing dispatcher already enqueues through pg_net and
-- returns without error when its Vault secret or the extension is absent, so the
-- call is additionally wrapped: a dispatch failure can never abort the insert
-- that queued the wake, and the per-minute job remains the retry path.
--
-- Two load guards. First, a statement-level AFTER INSERT trigger also fires for
-- an `on conflict do nothing` insert that added no row (the duplicate-wake path);
-- the transition table is inspected so a wake that was not newly queued never
-- kicks. Second, one transaction queues a whole burst's wakes and the dispatcher
-- drains every pending wake, so a transaction-local flag lets the first newly
-- queued wake dispatch the burst and the rest ride on it. The flag is released
-- at commit and cannot leak into another request.
--
-- The client keeps its own `chat-wake` kick for single sends until this path has
-- proven itself end to end; the two are independent nudges at the same queue.
create or replace function public.findback_chat_external_wake_dispatch()
returns trigger language plpgsql volatile security definer set search_path=public,pg_temp as $$
begin
 if not exists(select 1 from inserted_wakes) then return null; end if;
 if current_setting('norfold.chat_wake_dispatch',true)='on' then return null; end if;
 perform set_config('norfold.chat_wake_dispatch','on',true);
 begin
  perform public.findback_push_dispatch_now();
 exception when others then
  null;
 end;
 return null;
end $$;
revoke all on function public.findback_chat_external_wake_dispatch() from public,anon,authenticated;
drop trigger if exists trg_findback_chat_external_wake_dispatch on public.chat_external_wakes;
create trigger trg_findback_chat_external_wake_dispatch
 after insert on public.chat_external_wakes
 referencing new table as inserted_wakes
 for each statement execute function public.findback_chat_external_wake_dispatch();

notify pgrst, 'reload schema';
commit;
