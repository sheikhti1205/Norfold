-- Web-push wakes must treat a MISSING notification_preferences row as defaults on.
--
-- THE DEFECT. `findback_web_push_wakes` was re-created in
-- 20261128123000_restore_chat_wake_delivery.sql with two inverted defaults:
--
--   * `exists (... p.push_enabled = 1)` excluded every recipient who had never
--     opened notification settings, and
--   * for a CHAT_CONNECTED wake it also demanded `p.messages = 1` from that same
--     absent row.
--
-- THE CONTRACT IT RESTORES. An absent row means every preference is on:
--   supabase/migrations/20261002020000_push_devices_and_preferences.sql:32 —
--   "-- Per-user notification preferences (absent row = all defaults on)."
-- The client already implements that contract:
--   apps/mobile/src/services/notificationPreferences.ts:39 —
--   `if (!row) return { ...DEFAULT_NOTIFICATION_PREFERENCES };`
--
-- The FCM lane has always behaved this way: it suppresses only on an explicit
-- opt-out row.
--   supabase/migrations/20261027030000_chat_external_wake.sql:99 —
--   "or exists(select 1 from public.notification_preferences p where
--    p.user_id=w.recipient_id and p.push_enabled=0)"
-- and the restored FCM authority reader does the same for `messages` at
-- 20261128123000_restore_chat_wake_delivery.sql:45-46. The web lane silently
-- disabled browser background push for accounts that never touched preferences
-- while Android kept waking normally.
--
-- Measured on the production project before this fix: recipient
-- 40f4f1ee-1961-4067-a587-badca15d74f8 had zero notification_preferences rows,
-- `findback_web_push_wakes(50)` returned 0 while 39 wakes for that account were
-- un-notified; after inserting one row with push_enabled=1, messages=1 the same
-- call returned 39 and a dispatch consumed them, proving the rest of the lane
-- was intact.
--
-- THE FIX. Exactly two predicates change: suppression now requires an explicit
-- `push_enabled = 0` row, and the CHAT_CONNECTED message gate requires an
-- explicit `messages = 0` row. Nothing else moves: the body below is copied
-- verbatim from 20261128123000_restore_chat_wake_delivery.sql:68-121 except for
-- those two predicates. The column list, joins, remaining `where` clauses,
-- `order by`, limit clamp, `language plpgsql volatile security definer set
-- search_path = public, pg_temp` and the begin/commit wrapper are unchanged, so
-- the signature and ownership are identical and every caller keeps working.
--
-- Replay-safe: no table, column, index, row or data change. The revoke/grant
-- pair is re-issued rather than trusted, because CREATE OR REPLACE preserves
-- existing grants only while the signature and ownership are identical; both are
-- restated here exactly as in 20261128123000:126-127.
begin;

create or replace function public.findback_web_push_wakes(p_limit integer default 50)
returns table (
  wake_id text,
  recipient_id text,
  conversation_id text,
  kind text,
  endpoint text,
  p256dh text,
  auth text
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  return query
  select w.id, w.recipient_id, w.conversation_id, w.kind, s.endpoint, s.p256dh, s.auth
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
    and not public.findback_is_blocked_pair(c.user_a, c.user_b)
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

revoke all on function public.findback_web_push_wakes(integer) from public, anon, authenticated;
grant execute on function public.findback_web_push_wakes(integer) to service_role;

commit;
