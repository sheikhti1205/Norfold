-- Lock-free conversation reads: HEAD, CONVERSATION_SYNC and CONVERSATION_FOLLOW
-- stop taking the conversation row lock and stop writing.
--
-- WHY. Every conversation read used to cost a writing transaction:
-- `findback_chat_head_internal` selected the conversation row `for update` and
-- inserted the position-zero head (20261103020000:125,127). Reads therefore
-- serialised against sends on the same conversation row, and every read wrote.
--
-- WHAT CHANGES.
--   * `findback_chat_head_internal` is now read-only. It reads the conversation
--     row, the member state and the head in ONE statement, so membership, epoch,
--     revision, position and the counters are one MVCC snapshot. It takes no row
--     lock and inserts nothing. The member-state join stays INNER, so a missing
--     member state is still refused (42501), never read as an empty head.
--   * A head row that has never been written is reported as position zero with
--     the deterministic stream id `findback_chat_zero_stream_id(account,
--     conversation)`. The BEFORE INSERT trigger on chat_conversation_heads gives
--     EVERY writer path that same id when it creates the row without an explicit
--     stream id, so the identity the read reported is the identity the first
--     send persists. That covers both send paths (the single-send head gate and
--     SEND_BATCH, which insert the head directly) and the append owner the
--     audience/media/state triggers call.
--   * The column default is dropped, so an insert that omits the id gets the
--     trigger's deterministic value instead of a random uuid. An explicit id (a
--     restore or import replaying stored head rows) is preserved untouched.
--   * No backfill is needed. A head row that already exists keeps its stored
--     stream id (so live installations do not see a stream change); only rows
--     created after this migration get the deterministic identity.
--
-- UNCHANGED: the HEAD/SYNC/FOLLOW payload shape, membership and device
-- admission, the append writer's own row lock and every publication counter.
-- CONVERSATION_SYNC still revalidates the caller's head and answers 40001, so a
-- read that races a send fails honestly instead of returning a mixed view.
--
-- Replay-safe: every object is created with CREATE OR REPLACE or DROP TRIGGER
-- IF EXISTS + CREATE TRIGGER, the default drop is idempotent, and no row is
-- touched, so the file re-applies on an already-migrated database. Verified
-- locally by reading; execution is CI.
begin;

-- One deterministic identity for a never-written head. Immutable, so the
-- reader's derivation and the writer's stored value can never disagree. The
-- 'z' prefix keeps it out of the gen_random_uuid shape while still matching the
-- client's opaque-token alphabet.
create or replace function public.findback_chat_zero_stream_id(p_user text,p_conversation text)
returns text language sql immutable set search_path=public,pg_temp as $$
 select 'z'||encode(sha256(convert_to('norfold-chat-head:'||p_user||':'||p_conversation,'UTF8')),'hex')
$$;
revoke all on function public.findback_chat_zero_stream_id(text,text)
 from public,anon,authenticated,service_role;

-- Remove the random default so a writer that omits stream_id cannot get a
-- nondeterministic identity that disagrees with the zero-head read. Idempotent,
-- and it leaves every existing row's stored id untouched.
alter table public.chat_conversation_heads alter column stream_id drop default;

-- Every insert of a head row passes through this trigger, so the position-zero
-- identity has one owner instead of three call sites. Only a missing value is
-- filled: an explicit stream id (a restore or import replaying stored head rows)
-- survives, because the client treats a stream-id change as a blocking authority
-- change. Existing rows are not touched (the trigger fires on INSERT only). No
-- elevation is needed: the only writers hold the head table, and the derivation
-- above is called in the same owner context, so this runs as the invoker.
create or replace function public.findback_chat_head_zero_stream() returns trigger
language plpgsql volatile security invoker set search_path=public,pg_temp as $$
begin
 if new.stream_id is null then
  new.stream_id:=public.findback_chat_zero_stream_id(new.user_id,new.conversation_id);
 end if;
 return new;
end $$;
revoke all on function public.findback_chat_head_zero_stream()
 from public,anon,authenticated,service_role;
drop trigger if exists chat_conversation_heads_zero_stream on public.chat_conversation_heads;
create trigger chat_conversation_heads_zero_stream before insert on public.chat_conversation_heads
 for each row execute function public.findback_chat_head_zero_stream();

create or replace function public.findback_chat_head_internal(p_user text,p_device text,p_conversation text) returns jsonb
language plpgsql volatile security definer set search_path=public,pg_temp as $$
declare result jsonb;
begin
 if p_user is distinct from auth.uid()::text or not exists(select 1 from public.chat_devices
  where user_id=p_user and device_id=p_device) then raise exception 'Device unavailable' using errcode='42501'; end if;
 -- One statement = one snapshot: membership, epoch, revision and the counters
 -- cannot be mixed across a concurrent send. The member-state join is inner, so
 -- a missing member state is refused, never read as an empty head. No row lock.
 select jsonb_build_object('accountId',p_user,'conversationId',c.id,
  'streamId',coalesce(h.stream_id,public.findback_chat_zero_stream_id(p_user,c.id)),
  'epoch',public.findback_chat_relationship_epoch(c),'revision',s.revision,
  'position',coalesce(h.position,0),'messageHead',coalesce(h.message_head,0),
  'stateHead',coalesce(h.state_head,0),
  'serverTime',floor(extract(epoch from clock_timestamp())*1000)::bigint) into result
 from public.chat_conversations c
 join public.chat_member_state s on s.conversation_id=c.id and s.user_id=p_user
 left join public.chat_conversation_heads h on h.user_id=p_user and h.conversation_id=c.id
 where c.id=p_conversation and p_user in(c.user_a,c.user_b);
 if result is null then raise exception 'Conversation unavailable' using errcode='42501'; end if;
 return result;
end $$;
revoke all on function public.findback_chat_head_internal(text,text,text)
 from public,anon,authenticated,service_role;

notify pgrst, 'reload schema';

commit;
