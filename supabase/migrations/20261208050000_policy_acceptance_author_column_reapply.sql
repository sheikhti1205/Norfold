-- Norfold — policy acceptance gate: land the author-column fix in production.
--
-- 20261207130000 was applied to production, then edited in place by 6716044f.
-- `supabase db push` records the version, so the edit never re-ran: the
-- deployed body still carried the table-specific `if tg_table_name = ...
-- and new.user_id ...` branches. In PL/pgSQL that condition is one SQL
-- expression, so the named field is resolved even when the table is
-- chat_messages, which has no user_id column:
--
--   ERROR: 42703: record "new" has no field "user_id"
--   CONTEXT: SQL expression "tg_table_name = 'item_posts' and
--            new.user_id is distinct from v_uid"
--   PL/pgSQL function norfold_require_policy_acceptance() line 8 at IF
--
-- Every message insert raised that error, the send RPC turned it into a 400,
-- and no chat_messages row was stored. This version carries the corrected
-- body under a new version number so the fix actually reaches the database.
-- The author column is read through to_jsonb(new), which works for every row
-- type the shared trigger is attached to: sender_id for a message, user_id
-- for a report or a comment. The trigger, its table coverage and its ACL are
-- unchanged.

create or replace function public.norfold_require_policy_acceptance()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_author text;
begin
  if v_uid is null or auth.role() is distinct from 'authenticated' then
    return new;
  end if;
  v_author := case tg_table_name
    when 'chat_messages' then to_jsonb(new) ->> 'sender_id'
    else to_jsonb(new) ->> 'user_id'
  end;
  if v_author is distinct from v_uid then
    return new;
  end if;
  if not public.norfold_policy_accepted() then
    raise exception 'POLICY_ACCEPTANCE_REQUIRED' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

comment on function public.norfold_require_policy_acceptance()
  is 'Refuses a publish/comment/message row from an account that has not accepted the current policy revision. The author field is read through to_jsonb(new) because the shared trigger sees row types with different author columns.';

revoke all on function public.norfold_require_policy_acceptance() from public, anon, authenticated;
