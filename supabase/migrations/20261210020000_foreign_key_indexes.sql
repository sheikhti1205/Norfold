-- Index the referencing side of every foreign key that has none.
--
-- PostgreSQL indexes the referenced column, never the referencing one. Every
-- `on delete cascade` or `on delete set null` therefore scans the child table
-- to find the rows to touch, and any query that filters a child by its parent
-- does the same. The performance advisor listed 38 such columns; this migration
-- covers exactly that set, derived on 10 December from:
--
--   select c.conrelid::regclass, a.attname
--     from pg_constraint c
--     join unnest(c.conkey) with ordinality k(attnum, ord) on true
--     join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
--    where c.contype = 'f' and c.connamespace = 'public'::regnamespace
--      and not exists (
--        select 1 from pg_index i
--          join pg_attribute ia on ia.attrelid = i.indrelid and ia.attnum = i.indkey[0]
--         where i.indrelid = c.conrelid and i.indislive and ia.attname = a.attname);
--
-- Re-run that query after a migration that adds a foreign key; a new column
-- that never appears here is a new scan. All indexes are plain btree and
-- `if not exists`, so a re-run after a partial apply is harmless. Tables are
-- small today, so the build is cheap; names follow `ix_<table>_<column>`.

begin;

-- Accountability and moderation: who did the thing, and which action a case
-- decision answers. These rows are never deleted, but the admin screens filter
-- them by actor and by case.
create index if not exists ix_account_deletion_requests_closed_by
  on public.account_deletion_requests (closed_by);
create index if not exists ix_account_sanctions_created_by
  on public.account_sanctions (created_by);
create index if not exists ix_account_sanctions_revoked_by
  on public.account_sanctions (revoked_by);
create index if not exists ix_admin_audit_log_actor_user_id
  on public.admin_audit_log (actor_user_id);
create index if not exists ix_ai_answer_reports_reviewed_by
  on public.ai_answer_reports (reviewed_by);
create index if not exists ix_bootstrap_admins_claimed_by
  on public.bootstrap_admins (claimed_by);
create index if not exists ix_content_reports_reviewed_by
  on public.content_reports (reviewed_by);
create index if not exists ix_content_reports_target_comment_id
  on public.content_reports (target_comment_id);
create index if not exists ix_content_reports_target_post_id
  on public.content_reports (target_post_id);
create index if not exists ix_content_reports_target_user_id
  on public.content_reports (target_user_id);
create index if not exists ix_moderation_case_decisions_audit_id
  on public.moderation_case_decisions (audit_id);
create index if not exists ix_moderation_case_decisions_reopened_by_appeal_id
  on public.moderation_case_decisions (reopened_by_appeal_id);
create index if not exists ix_report_matches_cancelled_by
  on public.report_matches (cancelled_by);
create index if not exists ix_report_matches_proposed_by
  on public.report_matches (proposed_by);
create index if not exists ix_user_role_capabilities_granted_by
  on public.user_role_capabilities (granted_by);
create index if not exists ix_user_roles_granted_by
  on public.user_roles (granted_by);
create index if not exists ix_role_invitations_invited_by
  on public.role_invitations (invited_by);

-- Chat: the mailbox and receipt tables are read by device and by message, and
-- the wake queue is read by recipient. A deleted account or device cascades
-- through all of them.
create index if not exists ix_chat_conversation_acks_conversation_id
  on public.chat_conversation_acks (conversation_id);
create index if not exists ix_chat_external_wake_devices_device_id
  on public.chat_external_wake_devices (device_id);
create index if not exists ix_chat_external_wakes_recipient_id
  on public.chat_external_wakes (recipient_id);
create index if not exists ix_chat_mailbox_message_id
  on public.chat_mailbox (message_id);
create index if not exists ix_chat_media_delivery_receipts_attachment_id
  on public.chat_media_delivery_receipts (attachment_id);
create index if not exists ix_chat_message_audience_user_id
  on public.chat_message_audience (user_id);
create index if not exists ix_chat_messages_reply_to_id
  on public.chat_messages (reply_to_id);
create index if not exists ix_chat_peer_sessions_target_user_id
  on public.chat_peer_sessions (target_user_id);
create index if not exists ix_chat_reply_tokens_user_id
  on public.chat_reply_tokens (user_id);
create index if not exists ix_chat_request_action_tokens_user_id
  on public.chat_request_action_tokens (user_id);

-- Push replies, blocks, matches and per-user counters. These are the tables the
-- notification and comment workers join on every run.
create index if not exists ix_push_reply_tokens_parent_comment_id
  on public.push_reply_tokens (parent_comment_id);
create index if not exists ix_push_reply_tokens_post_id
  on public.push_reply_tokens (post_id);
create index if not exists ix_push_reply_tokens_user_id
  on public.push_reply_tokens (user_id);
create index if not exists ix_match_confirmations_owner_id
  on public.match_confirmations (owner_id);
create index if not exists ix_match_handovers_owner_id
  on public.match_handovers (owner_id);
create index if not exists ix_comment_reactions_user_id
  on public.comment_reactions (user_id);
create index if not exists ix_ratings_user_id
  on public.ratings (user_id);
create index if not exists ix_reactions_user_id
  on public.reactions (user_id);
create index if not exists ix_return_ratings_rater_user_id
  on public.return_ratings (rater_user_id);
create index if not exists ix_uploads_user_id
  on public.uploads (user_id);
create index if not exists ix_user_blocks_blocked_user_id
  on public.user_blocks (blocked_user_id);

commit;
