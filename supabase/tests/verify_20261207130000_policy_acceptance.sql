-- Policy acceptance contract (NF-FRESH-003). Runs on the full chain in a
-- disposable local PostgreSQL and rolls back, so no fixture survives. This is
-- engine proof for the SQL gate only: NOT a hosted acceptance run, and not the
-- app's gate screen.
--
-- The gap it locks down: an account that never accepted the Terms and the
-- Community Guidelines could still publish, comment and message, because the
-- onboarding screen only linked to the documents and every server write went
-- through a SECURITY DEFINER RPC with no consent boundary.
begin;

create function pg_temp.fb_policy_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'POLICY ACCEPTANCE FAILED: %', label;
  end if;
end $$;

-- A client session carries BOTH a subject and the authenticated role. A
-- verification script that only sets the subject is deliberately not a client.
create function pg_temp.fb_policy_act_as(p_uid text, p_role text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
  perform set_config('request.jwt.claim.role', p_role, true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_uid, 'role', p_role)::text,
    true);
end $$;

insert into public.users(id, username, email, phone, email_verified, created_at, updated_at) values
  ('00000000-0000-4000-9a03-000000000001', 'policy_a', 'policy_a@example.invalid', '+8801990300001', 1, now(), now()),
  ('00000000-0000-4000-9a03-000000000002', 'policy_b', 'policy_b@example.invalid', '+8801990300002', 1, now(), now());

-- 1. Catalog: one row per account, cascade with the profile, RLS on.
select 'P1 acceptance table exists with cascade, RLS and a bounded version' as probe
where exists (
    select 1 from pg_class c
     where c.oid = to_regclass('public.policy_acceptances')
       and c.relrowsecurity
  )
  and exists (
    select 1 from pg_constraint fk
     where fk.conrelid = to_regclass('public.policy_acceptances')
       and fk.contype = 'f'
       and confdeltype = 'c'
       and confrelid = to_regclass('public.users')
  )
  and exists (
    select 1 from pg_constraint ck
     where ck.conrelid = to_regclass('public.policy_acceptances')
       and ck.contype = 'c'
       and position('char_length' in pg_get_constraintdef(ck.oid)) > 0
  );

-- 2. Table ACL: the account reads its own row only, and never writes directly.
select 'P2 table is read-own, RPC-written' as probe
where has_table_privilege('authenticated', 'public.policy_acceptances', 'SELECT')
  and not has_table_privilege('authenticated', 'public.policy_acceptances', 'INSERT')
  and not has_table_privilege('authenticated', 'public.policy_acceptances', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.policy_acceptances', 'DELETE')
  and not has_table_privilege('anon', 'public.policy_acceptances', 'SELECT')
  and exists (
    select 1 from pg_policies
     where schemaname = 'public' and tablename = 'policy_acceptances'
       and policyname = 'policy_acceptances_select_own'
       and cmd = 'SELECT'
  );

-- 3. RPC catalog and ACL: clients may read status and accept; they may not call
-- the version constant or the trigger body.
select 'P3 status/accept are client RPCs; version and trigger are not' as probe
where exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_policy_status_client()')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_accept_client_policies()')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and has_function_privilege('authenticated', 'public.norfold_policy_status_client()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_accept_client_policies()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_policy_status_client()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_accept_client_policies()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_policy_version()', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_require_policy_acceptance()', 'EXECUTE')
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_policy_accepted()')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  );

-- 3b. The deployed body reads the author through to_jsonb. A named field such
-- as new.sender_id is resolved even on a table whose row type lacks it, and
-- that broke every message insert in production with 42703.
select 'P3b the trigger body names no row-type-specific author field' as probe
where position('new.user_id' in pg_get_functiondef(to_regprocedure('public.norfold_require_policy_acceptance()'))) = 0
  and position('new.sender_id' in pg_get_functiondef(to_regprocedure('public.norfold_require_policy_acceptance()'))) = 0
  and position('to_jsonb(new)' in pg_get_functiondef(to_regprocedure('public.norfold_require_policy_acceptance()'))) > 0;

-- 4. The gate covers publication: reports and comments on insert and update,
-- messages on insert (their updates are unsend/receipt/pin, not new content).
select 'P4 publication triggers cover the intended writes' as probe
where exists (
    select 1 from pg_trigger t
     where not t.tgisinternal
       and t.tgrelid = to_regclass('public.item_posts')
       and (t.tgtype & 4) = 4  -- INSERT
       and (t.tgtype & 16) = 16 -- UPDATE
       and t.tgfoid = to_regprocedure('public.norfold_require_policy_acceptance()')
  )
  and exists (
    select 1 from pg_trigger t
     where not t.tgisinternal
       and t.tgrelid = to_regclass('public.comments')
       and (t.tgtype & 4) = 4
       and (t.tgtype & 16) = 16
       and t.tgfoid = to_regprocedure('public.norfold_require_policy_acceptance()')
  )
  and exists (
    select 1 from pg_trigger t
     where not t.tgisinternal
       and t.tgrelid = to_regclass('public.chat_messages')
       and (t.tgtype & 4) = 4
       and (t.tgtype & 16) = 0
       and t.tgfoid = to_regprocedure('public.norfold_require_policy_acceptance()')
  );

-- 5. The four public-content upload policies carry the acceptance atom.
select 'P5 upload policies carry the acceptance atom' as probe
where (
    select count(*) from pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and cmd = 'INSERT'
       and policyname in (
         'norfold_images_insert_own',
         'norfold_images_avatar_insert_own',
         'norfold_report_media_insert_own',
         'norfold_chat_files_insert_own')
       and position('norfold_policy_accepted' in coalesce(with_check, '')) > 0
  ) = 4
  and position(
    'norfold_policy_accepted'
    in pg_get_functiondef(to_regprocedure('public.norfold_can_upload_comment_object(text)'))) > 0;

-- 6. Behavior: an unaccepted client cannot publish, comment or message; the
-- status RPC says so; acceptance enables each action; a stale version is not
-- accepted; re-accepting the same version keeps the original timestamp; a
-- moderator writing another account's row is not publication.
do $$
declare
  u1 constant text := '00000000-0000-4000-9a03-000000000001';
  u2 constant text := '00000000-0000-4000-9a03-000000000002';
  v_status record;
  v_updated integer;
begin
  perform pg_temp.fb_policy_act_as(u1, 'authenticated');

  perform pg_temp.fb_policy_assert(
    public.norfold_policy_accepted() = false,
    'a fresh account is not accepted');

  select * into v_status from public.norfold_policy_status_client();
  perform pg_temp.fb_policy_assert(
    v_status.required_version = '2026-12-07'
      and v_status.accepted_version is null
      and v_status.accepted_at is null,
    'status reports the required version and no acceptance');

  -- Publishing a report is refused.
  begin
    insert into public.item_posts(id, user_id, type, title, description, category, status, event_date, created_at, updated_at)
    values ('policy-post-refused', u1, 'LOST', 'title', 'body', 'Electronics', 'OPEN', '2020-01-01', '2020-01-01', '2020-01-01');
    raise exception 'a report was published without acceptance';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'POLICY_ACCEPTANCE_REQUIRED' then raise; end if;
  end;

  -- Seed a post and a conversation as an elevated session: setup, not a client
  -- publication, and therefore not gated.
  perform pg_temp.fb_policy_act_as('', 'service_role');
  insert into public.item_posts(id, user_id, type, title, description, category, status, event_date, created_at, updated_at)
  values ('policy-post-seed', u1, 'LOST', 'seed', 'body', 'Electronics', 'OPEN', '2020-01-01', '2020-01-01', '2020-01-01');
  insert into public.chat_conversations(id, user_a, user_b, state, initiated_by)
  values ('policy-conv', u1, u2, 'CONNECTED', u1);

  perform pg_temp.fb_policy_act_as(u1, 'authenticated');
  begin
    insert into public.comments(id, post_id, user_id, body, created_at, updated_at)
    values ('policy-comment-refused', 'policy-post-seed', u1, 'body', '2020-01-01', '2020-01-01');
    raise exception 'a comment was posted without acceptance';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'POLICY_ACCEPTANCE_REQUIRED' then raise; end if;
  end;

  begin
    insert into public.chat_messages(id, conversation_id, sender_id, body)
    values ('policy-message-refused', 'policy-conv', u1, 'body');
    raise exception 'a message was sent without acceptance';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'POLICY_ACCEPTANCE_REQUIRED' then raise; end if;
  end;

  -- A moderator acting on another account's report is not publishing.
  perform pg_temp.fb_policy_act_as(u2, 'authenticated');
  update public.item_posts set title = 'moderated' where id = 'policy-post-seed';
  get diagnostics v_updated = row_count;
  perform pg_temp.fb_policy_assert(v_updated = 1, 'moderation of another account is not gated');

  -- Unsend is a privacy action, not publication: an account that has not
  -- accepted the current revision can still erase its own message.
  perform pg_temp.fb_policy_act_as('', 'service_role');
  insert into public.chat_messages(id, conversation_id, sender_id, body)
  values ('policy-message-unsend', 'policy-conv', u2, 'body');
  perform pg_temp.fb_policy_act_as(u2, 'authenticated');
  update public.chat_messages set unsent_at = now(), unsent_by = u2
   where id = 'policy-message-unsend';
  get diagnostics v_updated = row_count;
  perform pg_temp.fb_policy_assert(v_updated = 1, 'unsend is not gated');

  -- An old acceptance is not current, and is refused exactly like none.
  insert into public.policy_acceptances(user_id, policy_version, accepted_at)
  values (u2, '2020-01-01', '2000-01-01T00:00:00Z');
  perform pg_temp.fb_policy_assert(
    public.norfold_policy_accepted() = false,
    'a stale acceptance does not satisfy the current revision');

  -- Acceptance is recorded against the server revision, not a caller value.
  select * into v_status from public.norfold_accept_client_policies();
  perform pg_temp.fb_policy_assert(
    v_status.required_version = '2026-12-07'
      and v_status.accepted_version = '2026-12-07'
      and v_status.accepted_at is not null,
    'accept returns the stored current row');
  perform pg_temp.fb_policy_assert(
    public.norfold_policy_accepted() = true,
    'acceptance satisfies the gate');

  -- Re-accepting the same revision does not rewrite the timestamp.
  update public.policy_acceptances set accepted_at = '2000-01-01T00:00:00Z' where user_id = u2;
  perform public.norfold_accept_client_policies();
  perform pg_temp.fb_policy_assert(
    (select accepted_at from public.policy_acceptances where user_id = u2) = '2000-01-01T00:00:00Z'::timestamptz,
    'a repeat acceptance of the same revision keeps the stored time');

  -- A revised policy replaces the stored version and stamps the new time.
  update public.policy_acceptances set policy_version = '2020-01-01' where user_id = u2;
  select * into v_status from public.norfold_accept_client_policies();
  perform pg_temp.fb_policy_assert(
    v_status.accepted_version = '2026-12-07'
      and v_status.accepted_at > '2000-01-01T00:00:00Z'::timestamptz,
    'a revision change stores the new version and time');

  -- u1 (now accepted) can publish, comment and message.
  perform pg_temp.fb_policy_act_as(u1, 'authenticated');
  perform public.norfold_accept_client_policies();
  insert into public.item_posts(id, user_id, type, title, description, category, status, event_date, created_at, updated_at)
  values ('policy-post-allowed', u1, 'FOUND', 'title', 'body', 'Electronics', 'OPEN', '2020-01-01', '2020-01-01', '2020-01-01');
  insert into public.comments(id, post_id, user_id, body, created_at, updated_at)
  values ('policy-comment-allowed', 'policy-post-seed', u1, 'body', '2020-01-01', '2020-01-01');
  insert into public.chat_messages(id, conversation_id, sender_id, body)
  values ('policy-message-allowed', 'policy-conv', u1, 'body');
  perform pg_temp.fb_policy_assert(true, 'accepted client publishes, comments and messages');

  -- An elevated session with no end-user role stays open (setup/verification).
  perform pg_temp.fb_policy_act_as('', 'service_role');
  insert into public.comments(id, post_id, user_id, body, created_at, updated_at)
  values ('policy-comment-service', 'policy-post-seed', u2, 'body', '2020-01-01', '2020-01-01');
end $$;

rollback;
