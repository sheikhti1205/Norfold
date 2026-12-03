-- The browser's background wake must name who wrote and preview the message.
--
-- THE DEFECT. Android already names the sender and shows a one-line preview for
-- an accepted conversation: `buildChatFcmMessage` sends `sender` and `preview`
-- on a CHAT_CONNECTED wake (supabase/functions/_shared/chatWake.ts:291-323), and
-- the SQL delivery reader has produced them since
-- 20261129150000_chat_wake_message_identity.sql:52-67. The browser lane never
-- did: `norfold_web_push_wakes` returned only the endpoint and ids, so
-- `buildWebPushPayload` could only send ids, and the service worker rendered the
-- fixed strings "New message" / "Open Norfold to read it." for every connected
-- wake. The same conversation looked anonymous in the browser and named on the
-- phone clearly, which is an inconsistency, not a new disclosure.
--
-- WHAT CHANGES. Two columns are APPENDED LAST — `sender text` and `preview text` —
-- so every existing positional consumer of the row is unaffected and the old
-- caller keeps working: it reads only the ids it already read. The sender and
-- preview expressions are copied from the authoritative delivery reader at
-- 20261129150000_chat_wake_message_identity.sql:52-67 so both lanes render the
-- same name and the same bounded one-line preview.
--
-- THE REQUEST CONTRACT IS UNCHANGED. A CHAT_REQUEST (first approach from a
-- stranger) stays content-free: both new columns are NULL for it, exactly as the
-- Android reader drops sender/preview for a request. A request must keep
-- rendering "Message request" / "Open Norfold to view your requests." and must
-- never carry a sender or a preview.
--
-- WHY DROP AND RE-CREATE. PostgreSQL cannot change a function's return type with
-- `create or replace`; adding two OUT columns requires dropping the function
-- first. The drop is guarded and the re-create happens in the same transaction,
-- so the function is never absent outside the transaction. Its signature
-- (`norfold_web_push_wakes(integer)`), volatility, security-definer flag,
-- search_path and ownership are unchanged.
--
-- DEPLOYMENT ORDER. Apply this migration BEFORE deploying the new function code.
-- The previous caller tolerates the extra columns (it selects by name); the new
-- caller needs them to name the notification. If the code lands first it simply
-- sees NULL and falls back to the generic strings, so neither order is broken,
-- but applying the migration first is the intended, lossless order.
--
-- Replay-safe: `drop function if exists` plus `create or replace` inside one
-- transaction, so a re-run (an explicit `db push` applies each migration once,
-- but a replayed environment re-runs it) drops and rebuilds the same definition
-- without error. The revoke/grant pair is re-issued rather than trusted, because
-- a freshly created function starts with EXECUTE granted to PUBLIC.
begin;

drop function if exists public.norfold_web_push_wakes(integer);

create or replace function public.norfold_web_push_wakes(p_limit integer default 50)
returns table (
  wake_id text,
  recipient_id text,
  conversation_id text,
  kind text,
  endpoint text,
  p256dh text,
  auth text,
  sender text,
  preview text
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  return query
  select w.id, w.recipient_id, w.conversation_id, w.kind, s.endpoint, s.p256dh, s.auth,
    case when w.kind = 'CHAT_CONNECTED' then (
      select left(regexp_replace(coalesce(nullif(btrim(u.display_name), ''), u.username, ''),
        '[[:space:]]+', ' ', 'g'), 64)
      from public.users u where u.id = m.sender_id
    ) end as sender,
    case when w.kind = 'CHAT_CONNECTED' then coalesce(nullif(
      case m.message_type
        when 'MEDIA' then 'Photo'
        when 'VOICE' then 'Voice message'
        when 'LOCATION' then 'Location shared'
        else case when btrim(m.body) like 'norfold-file:%' then 'File'
          else left(regexp_replace(btrim(m.body), '[[:space:]]+', ' ', 'g'), 200) end
      end, ''), 'Message') end as preview
  from public.chat_external_wakes w
  join public.chat_conversations c on c.id = w.conversation_id
  join public.chat_messages m on m.id = w.message_id and m.conversation_id = w.conversation_id
  join public.web_push_subscriptions s on s.user_id = w.recipient_id
  where w.web_notified_at is null
    and w.expires_at > clock_timestamp()
    and m.unsent_at is null
    and w.recipient_id in (c.user_a, c.user_b)
    and m.sender_id in (c.user_a, c.user_b)
    and m.sender_id <> w.recipient_id
    and exists (
      select 1 from public.chat_message_audience a
      where a.message_id = m.id and a.user_id = w.recipient_id
    )
    and not public.norfold_is_blocked_pair(c.user_a, c.user_b)
    and not exists (
      select 1 from public.notification_preferences p
      where p.user_id = w.recipient_id and p.push_enabled = 0
    )
    and (w.kind <> 'CHAT_CONNECTED' or not exists (
      select 1 from public.notification_preferences p
      where p.user_id = w.recipient_id and p.messages = 0
    ))
    and (w.kind <> 'CHAT_CONNECTED' or (
      c.state = 'CONNECTED' and c.receipt_connection_epoch is not distinct from w.connection_epoch
    ))
    and (w.kind <> 'CHAT_REQUEST' or (
      c.state = 'REQUEST'
      and c.request_epoch is not distinct from w.request_epoch
      and m.first_approach
      and exists (
        select 1 from public.chat_member_state v
        where v.conversation_id = c.id and v.user_id = w.recipient_id
          and v.request_direction = 'INCOMING' and not v.hidden and not v.declined
          and not v.muted
      )
    ))
  order by w.created_at
  limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;

revoke all on function public.norfold_web_push_wakes(integer) from public, anon, authenticated;
grant execute on function public.norfold_web_push_wakes(integer) to service_role;

-- The RPC's return shape changed, so the PostgREST schema cache must be rebuilt.
notify pgrst, 'reload schema';

commit;
