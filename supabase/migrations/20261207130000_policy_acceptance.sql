-- Audit 2026-12-07 (NF-FRESH-003): nothing recorded that an account had seen
-- the Terms and the Community Guidelines, and nothing stopped an account that
-- never accepted them from publishing.
--
-- The onboarding screen linked to the documents; it did not ask for agreement.
-- Every write reached the server through a SECURITY DEFINER RPC, so there was
-- no row boundary where consent could be checked. This migration adds the
-- record, the version it was given for, and the server-side gate.
--
-- Scope of the gate: the actions the Play UGC policy names - publish a report,
-- post a comment, send a message. Bytes reach Storage before the binding RPC,
-- so the upload policies of the four public-content buckets carry the same
-- check. Reporting a post, deleting an account and reading are deliberately
-- NOT gated: a user must be able to report abuse, leave, and read the policy
-- without first agreeing to it. Private feedback is not published content and
-- stays open, so support remains reachable.
--
-- The version lives in public.norfold_policy_version(); bump it when the
-- documents change and the same string in
-- apps/mobile/src/services/policyAcceptance.ts. The client copy is a label; the
-- server value is the authority, and a test asserts they stay equal.
begin;

-- One row per account: the version accepted, and when. No history table: the
-- acceptance only has to answer "is this account current", and older rows would
-- keep personal data nobody reads.
create table if not exists public.policy_acceptances (
  user_id text primary key references public.users(id) on delete cascade,
  policy_version text not null check (char_length(policy_version) between 1 and 40),
  accepted_at timestamptz not null default now()
);

alter table public.policy_acceptances enable row level security;

-- Read your own row; no client ever writes it directly. The RPC below is the
-- only insert/update path, and it derives the account from the session.
drop policy if exists policy_acceptances_select_own on public.policy_acceptances;
create policy policy_acceptances_select_own
  on public.policy_acceptances for select to authenticated
  using (user_id = (select auth.uid())::text);

revoke all on table public.policy_acceptances from public, anon, authenticated;
grant select on table public.policy_acceptances to authenticated;

create or replace function public.norfold_policy_version()
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select '2026-12-07'::text;
$$;

comment on function public.norfold_policy_version()
  is 'The Terms/Community Guidelines revision an account must accept before publishing. Bump together with apps/mobile/src/services/policyAcceptance.ts.';

revoke all on function public.norfold_policy_version() from public, anon, authenticated;

-- The gate itself. Definer so it reads the acceptance row regardless of RLS,
-- with a pinned search_path because it is reachable from a policy and a
-- trigger.
create or replace function public.norfold_policy_accepted()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select auth.uid() is not null and exists (
    select 1
    from public.policy_acceptances a
    where a.user_id = (select auth.uid())::text
      and a.policy_version = public.norfold_policy_version()
  );
$$;

comment on function public.norfold_policy_accepted()
  is 'True when the signed-in account accepted the current policy revision. Called from publication triggers and Storage upload policies.';

revoke all on function public.norfold_policy_accepted() from public, anon;
grant execute on function public.norfold_policy_accepted() to authenticated;

-- Row gate for the three publication tables. Only an end-user session is
-- gated: service-role and internal maintenance sessions carry no end-user JWT
-- role, and a setup or verification script that acts with an elevated role is
-- not a client. A write to another account's row is moderation, not
-- publication, and is not gated.
--
-- The author is read through to_jsonb(new) because one trigger function is
-- shared by tables whose row types differ, and a named field such as
-- new.sender_id is a compile-time reference that fails the statement on a
-- table without that column (the boolean AND does not guarantee short-circuit
-- evaluation).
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
  is 'Refuses a publish/comment/message row from an account that has not accepted the current policy revision.';

revoke all on function public.norfold_require_policy_acceptance() from public, anon, authenticated;

drop trigger if exists norfold_policy_acceptance_item_posts on public.item_posts;
create trigger norfold_policy_acceptance_item_posts
  before insert or update on public.item_posts
  for each row execute function public.norfold_require_policy_acceptance();

drop trigger if exists norfold_policy_acceptance_comments on public.comments;
create trigger norfold_policy_acceptance_comments
  before insert or update on public.comments
  for each row execute function public.norfold_require_policy_acceptance();

-- Messages are gated on INSERT only. Update paths on this table are unsend
-- (which erases the body), read receipts and pins: a privacy action must stay
-- available to an account that has not accepted the current revision.
drop trigger if exists norfold_policy_acceptance_chat_messages on public.chat_messages;
create trigger norfold_policy_acceptance_chat_messages
  before insert on public.chat_messages
  for each row execute function public.norfold_require_policy_acceptance();

-- ---------------------------------------------------------------------------
-- Client RPCs
-- ---------------------------------------------------------------------------

-- Status for the gate screen. The required version comes from the server, so a
-- stale client can never declare itself current.
create or replace function public.norfold_policy_status_client()
returns table(required_version text, accepted_version text, accepted_at timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.norfold_policy_version(),
         a.policy_version,
         a.accepted_at
  from (select 1) one
  left join public.policy_acceptances a
    on a.user_id = (select auth.uid())::text;
$$;

comment on function public.norfold_policy_status_client()
  is 'The policy revision this build must accept, and the signed-in account''s stored acceptance (null when none).';

revoke all on function public.norfold_policy_status_client() from public, anon, authenticated;
grant execute on function public.norfold_policy_status_client() to authenticated;

-- Acceptance is recorded against the server version, never a caller-supplied
-- one. Re-accepting the same version does not rewrite the timestamp, so the
-- stored time stays "when this revision was accepted".
create or replace function public.norfold_accept_client_policies()
returns table(required_version text, accepted_version text, accepted_at timestamptz)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_version text := public.norfold_policy_version();
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  insert into public.policy_acceptances as a(user_id, policy_version, accepted_at)
  values (v_uid, v_version, now())
  on conflict (user_id) do update
    set policy_version = excluded.policy_version,
        accepted_at = excluded.accepted_at
    where a.policy_version is distinct from excluded.policy_version;

  return query
    select v_version, a.policy_version, a.accepted_at
    from public.policy_acceptances a
    where a.user_id = v_uid;
end;
$$;

comment on function public.norfold_accept_client_policies()
  is 'Records the signed-in account''s acceptance of the current policy revision and returns the stored row.';

revoke all on function public.norfold_accept_client_policies() from public, anon, authenticated;
grant execute on function public.norfold_accept_client_policies() to authenticated;

-- ---------------------------------------------------------------------------
-- Storage upload policies: the same gate on the bytes of published content.
-- Each policy is re-created with its existing expression plus the acceptance
-- atom; nothing else about the bucket changes.
--
-- The re-creation is guarded by the presence of the atom in pg_policies. A
-- non-superuser replay of an already-applied migration can read that catalog
-- but does not own storage.objects, so CREATE POLICY would be refused; the
-- guard makes the block a no-op there while a database that still carries the
-- old expression gets the drop and create.
-- ---------------------------------------------------------------------------
do $policy_storage$
declare
  v_policy record;
begin
  if pg_catalog.to_regclass('storage.objects') is null then
    raise notice 'policy acceptance: no storage relation; upload gates skipped';
    return;
  end if;

  for v_policy in
    select *
      from (values
        ('norfold_images_insert_own',
         $p$drop policy if exists norfold_images_insert_own on storage.objects$p$,
         $p$create policy norfold_images_insert_own
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'norfold-images'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and public.norfold_policy_accepted()
  )$p$),
        ('norfold_images_avatar_insert_own',
         $p$drop policy if exists norfold_images_avatar_insert_own on storage.objects$p$,
         $p$create policy norfold_images_avatar_insert_own
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'norfold-images'
    and (storage.foldername(name))[1] = 'avatars'
    and (storage.foldername(name))[2] = (select auth.uid())::text
    and public.norfold_policy_accepted()
  )$p$),
        ('norfold_report_media_insert_own',
         $p$drop policy if exists norfold_report_media_insert_own on storage.objects$p$,
         $p$create policy norfold_report_media_insert_own
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'norfold-report-media'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and public.norfold_policy_accepted()
  )$p$),
        ('norfold_chat_files_insert_own',
         $p$drop policy if exists norfold_chat_files_insert_own on storage.objects$p$,
         $p$create policy norfold_chat_files_insert_own
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'norfold-chat-files'
    and (storage.foldername(name))[1] = 'files'
    and (storage.foldername(name))[2] = (select auth.uid())::text
    and public.norfold_chat_file_participant((storage.foldername(name))[3])
    and public.norfold_policy_accepted()
    and case
      when (metadata ->> 'size') ~ '^[0-9]{1,12}$'
        then public.norfold_chat_file_budget_ok(
          (select auth.uid())::text,
          (metadata ->> 'size')::bigint
        )
      when (metadata ->> 'contentLength') ~ '^[0-9]{1,12}$'
        then public.norfold_chat_file_budget_ok(
          (select auth.uid())::text,
          (metadata ->> 'contentLength')::bigint
        )
      else true
    end
  )$p$)
      ) as policy(name, drop_statement, create_statement)
  loop
    if not exists (
      select 1
        from pg_catalog.pg_policies
       where schemaname = 'storage'
         and tablename = 'objects'
         and policyname = v_policy.name
         and pg_catalog.strpos(
               coalesce(with_check, ''), 'norfold_policy_accepted') > 0
    ) then
      execute v_policy.drop_statement;
      execute v_policy.create_statement;
    end if;
  end loop;
end
$policy_storage$;

-- The comment-media policy calls one helper for both predicates; re-created
-- here with the acceptance atom so the policy text keeps a single source. The
-- reservation row lock is unchanged: it still holds for the Storage insert.
create or replace function public.norfold_can_upload_comment_object(p_key text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare r public.comment_media_reservations;
begin
  if not public.norfold_policy_accepted() then
    return false;
  end if;
  select * into r from public.comment_media_reservations
  where storage_key = p_key and user_id = auth.uid()::text
    and attachment_id is null and expires_at > clock_timestamp() for share;
  return found and public.norfold_can_read_post_for(r.post_id, auth.uid()::text);
end $$;

revoke all on function public.norfold_can_upload_comment_object(text) from public, anon;
grant execute on function public.norfold_can_upload_comment_object(text) to authenticated;

commit;
