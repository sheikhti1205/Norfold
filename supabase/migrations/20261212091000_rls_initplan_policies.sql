-- NF-FRESH-015 (wem.4): six policies called auth.uid() once per row, so the
-- planner re-evaluated it for every candidate row. Wrapping the call in a
-- scalar subquery turns it into a statement-level initplan that is evaluated
-- once, which is the documented Supabase remedy for lint 0003.
--
-- The predicates themselves are unchanged apart from the wrapper, so every
-- allow/deny outcome is identical; the definitions come from
-- 20261024070000_r3_chat_foundation.sql, 20261024100000_r3_chat_mailbox.sql,
-- 20261024110000_r3_appeals_notifications.sql and
-- 20261024120000_cf050_mutual_confirmation.sql. ALTER POLICY keeps each
-- policy's command, roles and permissive mode and only replaces the
-- expression, so nothing else about the policy moves.

alter policy match_confirmations_owner on public.match_confirmations
  using (owner_id = (select auth.uid())::text)
  with check (owner_id = (select auth.uid())::text);

alter policy chat_conversations_participant_select on public.chat_conversations
  using (user_a = (select auth.uid())::text or user_b = (select auth.uid())::text);

alter policy chat_messages_participant_select on public.chat_messages
  using (
    exists (
      select 1 from public.chat_conversations c
      where c.id = chat_messages.conversation_id
        and (c.user_a = (select auth.uid())::text or c.user_b = (select auth.uid())::text)
    )
  );

alter policy chat_devices_owner on public.chat_devices
  using (user_id = (select auth.uid())::text)
  with check (user_id = (select auth.uid())::text);

alter policy appeal_notifications_owner on public.appeal_notifications
  using (recipient_id = (select auth.uid())::text);

alter policy match_handovers_owner on public.match_handovers
  using (owner_id = (select auth.uid())::text)
  with check (owner_id = (select auth.uid())::text);
