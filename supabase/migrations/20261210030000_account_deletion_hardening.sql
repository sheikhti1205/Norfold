-- Account-deletion hardening (10 December audit: A01, A02, A03, A09).
--
-- ADDITIVE ONLY. LIVE-PENDING; verify with
-- supabase/tests/verify_20261210030000_account_deletion_hardening.sql.
--
-- What this closes:
--
--   A03. The final-write fence only resolved owners for `norfold-images` and
--        `norfold-comment-media`, while the purge also sweeps
--        `norfold-report-media`, `norfold-chat-files` and
--        `norfold-feedback-attachments`. An in-flight upload could therefore
--        commit after the sweep had passed its bucket. The owner mapping and
--        the fail-closed bucket list now cover all six namespaces.
--
--   A02. A deletion that removed the profile but failed to remove the Auth
--        identity left a valid session with no profile, and boot routed it to
--        "finish your sign-up". `norfold_account_deletion_pending()` lets the
--        client tell that state apart, and a table-boundary trigger refuses a
--        profile row for a fenced account even if the client never asks.
--
--   A01. A verified web request had no way to finish for a person who could
--        not sign in: the completion RPC marked the case COMPLETED without
--        checking that anything was deleted. Staff holding `data_delete` can
--        now begin and finish the same audited purge the self-service path
--        uses, and completion requires both the profile row and the Auth
--        identity to be gone.
--
--   A09. Completion and rejection copied free text into the append-only audit
--        log, where the request-row retention rule never reaches it. Both
--        transitions write a fixed closure code; free text is not durable
--        anywhere: rejection keeps the reason only long enough for the
--        immediate minimisation step to remove it, and completion discards its
--        note after validating it for contract compatibility.
--
--   Re-audit. Verification recorded only a timestamp and a method, and
--        admission resolved the request's address again. An address that moved
--        to another account between the two steps sent the purge at the wrong
--        account. Verification now stores the uid it resolved and admission
--        refuses any other account.
--
--   Re-audit. Rejecting a case after admission closed the row while the fence,
--        and possibly the purge itself, stayed live: the account was stranded
--        with no RPC able to finish it. Rejection is now refused once a purge
--        has started, release hands the case to another holder without losing
--        the purge, and one active purge per account is enforced.
--
--   Re-audit. The staff purge's progress was only in the response: a retry
--        listed an empty storage prefix and reported zero removals, and a lost
--        finish response looked like a closed case rather than a completed
--        one. Each stage now records its receipt on the case, the count only
--        grows, and begin and finish replay the stored receipts after
--        COMPLETED.
--
-- No table is dropped, no column is removed, no row is deleted here. Applied
-- migrations keep their bytes; every object is replaced additively.

begin;

-- ---------------------------------------------------------------------------
-- A03. Owner mapping for every swept namespace.
--
-- Key shapes (must stay in step with OWNED_STORAGE_NAMESPACES in
-- supabase/functions/delete-account/index.ts and
-- supabase/functions/_shared/accountPurge.ts):
--   norfold-images/<uid>/…              norfold-images/avatars/<uid>/…
--   norfold-comment-media/<uid>/…
--   norfold-report-media/<uid>/…
--   norfold-chat-files/files/<uid>/…
--   norfold-feedback-attachments/<uid>/…
-- Null = outside the fenced namespaces. The trigger below refuses a null owner
-- inside any of these six buckets, so an unmapped key fails closed.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_storage_account(p_bucket text, p_name text)
returns text language sql immutable set search_path = '' as $$
  select case
    when p_bucket = 'norfold-images' and pg_catalog.split_part(p_name, '/', 1) = 'avatars'
      then nullif(pg_catalog.split_part(p_name, '/', 2), '')
    when p_bucket in (
           'norfold-images',
           'norfold-comment-media',
           'norfold-report-media',
           'norfold-feedback-attachments'
         ) and p_name like '%/%'
      then nullif(pg_catalog.split_part(p_name, '/', 1), '')
    when p_bucket = 'norfold-chat-files' and p_name like 'files/%/%'
      then nullif(pg_catalog.split_part(p_name, '/', 2), '')
    else null end
$$;
comment on function public.norfold_storage_account(text, text)
  is 'Owning account id for a user-bytes object key, or null when the key is outside the six fenced namespaces. Mirrors the delete-account and staff-purge registries.';
revoke all on function public.norfold_storage_account(text, text) from public, anon, authenticated;

-- Same trigger boundary, widened to every swept bucket. A removal (delete
-- marker or archived row) still passes so the sweep itself can finish.
create or replace function public.norfold_guard_storage_account_write()
returns trigger language plpgsql volatile security definer set search_path = '' as $$
declare
  new_row jsonb := to_jsonb(new);
  old_account text;
  new_account text := public.norfold_storage_account(new.bucket_id, new.name);
  account_id text;
begin
  if new_row ->> 'is_delete_marker' = 'true' then return new; end if;
  if new_row ->> 'archived_at' is not null then return new; end if;
  if tg_op = 'UPDATE' then
    old_account := public.norfold_storage_account(old.bucket_id, old.name);
  end if;
  for account_id in
    select distinct id from unnest(array[old_account, new_account]) id
    where id is not null order by id
  loop
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(account_id, 714));
    if exists (select 1 from public.account_deletion_fences where user_id = account_id) then
      raise exception 'account deletion prevents storage writes' using errcode = '42501';
    end if;
  end loop;
  if new.bucket_id in (
       'norfold-images',
       'norfold-comment-media',
       'norfold-report-media',
       'norfold-chat-files',
       'norfold-feedback-attachments'
     ) and new_account is null then
    raise exception 'account required for storage write' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.norfold_guard_storage_account_write() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- A02. A signed-in account whose profile is gone because deletion started.
--
-- Read-only, caller-scoped: it answers only for auth.uid(). The client uses it
-- before profile-completion routing; the trigger below is the server backstop.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_account_deletion_pending()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.account_deletion_fences f
     where f.user_id = auth.uid()::text
  )
$$;
revoke all on function public.norfold_account_deletion_pending() from public, anon;
grant execute on function public.norfold_account_deletion_pending() to authenticated;

comment on function public.norfold_account_deletion_pending() is
  'True when the caller has a durable account-deletion reservation. Caller-scoped only; lets boot resume the purge instead of offering profile setup.';

-- The profile insert boundary. `complete_social_profile` (and any future
-- writer) cannot recreate a row for a fenced account, even if the client
-- ignores the pending state.
create or replace function public.norfold_guard_profile_insert()
returns trigger language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(new.id, 714));
  if exists (select 1 from public.account_deletion_fences f where f.user_id = new.id) then
    raise exception 'account deletion is pending' using errcode = '42501';
  end if;
  return new;
end;
$$;
revoke all on function public.norfold_guard_profile_insert() from public, anon, authenticated;

drop trigger if exists norfold_guard_profile_insert on public.users;
create trigger norfold_guard_profile_insert
  before insert on public.users
  for each row execute function public.norfold_guard_profile_insert();

-- ---------------------------------------------------------------------------
-- Re-audit. A verified request for an Auth-only account could not be finished.
-- A person who signed in once but never completed a profile has an auth.users
-- row and no public.users row. Admission refused that shape as
-- `account unavailable`, so the request could never be purged and completion
-- could never prove absence. A missing profile is legitimate here: the fence
-- still stops a profile being recreated, and the Auth identity is the account
-- the purge must remove. The absence check now requires that the identity is
-- gone too.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_begin_account_deletion(p_user_id text)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_id uuid;
  v_roles jsonb;
  v_capabilities jsonb;
begin
  if p_user_id is null or btrim(p_user_id) = '' then
    raise exception 'account required' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(20261022143000);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user_id, 714));
  select admission_id into v_id from public.account_deletion_fences where user_id = p_user_id;
  if v_id is not null then
    if exists(select 1 from public.user_roles where user_id=p_user_id)
       or exists(select 1 from public.user_role_capabilities where user_id=p_user_id) then
      raise exception 'admission state inconsistent' using errcode='55000';
    end if;
    return jsonb_build_object('status','admitted','user_id',p_user_id,'admission_id',v_id);
  end if;
  if not exists(select 1 from public.users where id=p_user_id)
     and not exists(select 1 from auth.users where id::text=p_user_id) then
    raise exception 'account unavailable' using errcode = '22023';
  end if;
  if public.norfold_is_last_admin(p_user_id) then
    raise exception 'This is the only admin account. Promote another admin before deleting this one.'
      using errcode='42501', detail='LAST_ADMIN_DELETION_BLOCKED';
  end if;
  select coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) into v_roles
    from public.user_roles r where r.user_id=p_user_id;
  select coalesce(jsonb_agg(to_jsonb(c)), '[]'::jsonb) into v_capabilities
    from public.user_role_capabilities c where c.user_id=p_user_id;
  v_id := gen_random_uuid();
  delete from public.user_role_capabilities where user_id=p_user_id;
  delete from public.user_roles where user_id=p_user_id;
  insert into public.account_deletion_fences(user_id,admission_id,admitted_at)
    values(p_user_id,v_id,now()) on conflict(user_id) do update
    set admission_id=excluded.admission_id, admitted_at=excluded.admitted_at;
  perform public.norfold_write_audit('account_deletion_admitted','user',p_user_id,
    'Confirmed self-service account deletion; privileges removed before media cleanup',
    jsonb_build_object('roles',v_roles,'capabilities',v_capabilities),
    jsonb_build_object('admission_id',v_id,'verified_user_id',p_user_id,
      'state','deletion_pending','privileges_removed',true));
  return jsonb_build_object('status','admitted','user_id',p_user_id,'admission_id',v_id);
end;
$$;
revoke all on function public.norfold_begin_account_deletion(text) from public, anon, authenticated;
grant execute on function public.norfold_begin_account_deletion(text) to service_role, postgres;

-- ---------------------------------------------------------------------------
-- A01 / A09. Staff purge receipts and fixed closure codes.
-- ---------------------------------------------------------------------------
alter table public.account_deletion_requests
  add column if not exists purge_account_id text,
  add column if not exists purge_started_at timestamptz,
  add column if not exists purge_finished_at timestamptz,
  add column if not exists purge_storage_removed integer not null default 0,
  add column if not exists purge_profile_deleted boolean not null default false,
  add column if not exists purge_auth_deleted boolean not null default false,
  add column if not exists verified_user_id text;

comment on column public.account_deletion_requests.purge_account_id is
  'Account id the staff purge resolved for this verified request. Null until staff begin the purge.';
comment on column public.account_deletion_requests.purge_finished_at is
  'When the staff purge proved both the profile row and the Auth identity were gone.';
comment on column public.account_deletion_requests.purge_profile_deleted is
  'Durable receipt: the public.users row was absent at completion.';
comment on column public.account_deletion_requests.purge_auth_deleted is
  'Durable receipt: the auth.users row was absent at completion.';
comment on column public.account_deletion_requests.verified_user_id is
  'The auth.users id the verified address resolved to at verification. Admission refuses a different match; null means verification could not identify one account and admission refuses to guess.';

-- One live purge per account. Two requests can carry the same address, and the
-- second must not start a parallel sweep over the same rows. The index is the
-- atomic guard; admission also pre-checks it for the ordinary case. An account
-- whose purge has finished is released when the case closes, so a later case
-- for the same (already deleted) account is not blocked by history.
create unique index if not exists account_deletion_requests_active_purge
  on public.account_deletion_requests (purge_account_id)
  where purge_account_id is not null and status = 'IN_PROGRESS';

-- Verification binds the account it resolved, while the caller is proving
-- ownership. The verifier used to store only a timestamp and a method, so
-- admission resolved the address again; if the address had moved to another
-- account in between, the purge destroyed the wrong account irreversibly.
-- Exactly one match is recorded. None or several leaves the case unbound, and
-- admission then refuses instead of guessing; a request whose account is
-- already gone is completed manually, not purged.
create or replace function public.norfold_staff_verify_deletion_request(p_id uuid, p_method text)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_verified timestamptz;
  v_email_key text;
  v_uid text;
  v_matches integer;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if p_method is null
     or p_method not in ('ACCOUNT_EMAIL_REPLY', 'SECONDARY_CONTACT', 'SIGNED_IN_SELF_SERVICE') then
    raise exception 'invalid verification method' using errcode = '22023';
  end if;

  select r.status, r.assigned_to, r.verified_at, r.email_key
    into v_status, v_assigned, v_verified, v_email_key
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status <> 'IN_PROGRESS' then
    raise exception 'claim the request before verifying it' using errcode = '22023';
  end if;
  if v_assigned is distinct from v_actor then
    raise exception 'only the holder can verify this request' using errcode = '42501';
  end if;
  if v_verified is not null then
    raise exception 'deletion request is already verified' using errcode = '22023';
  end if;

  select count(*), min(a.id::text)
    into v_matches, v_uid
    from auth.users a
   where lower(btrim(coalesce(a.email, ''))) = v_email_key;
  if v_matches <> 1 then
    v_uid := null;
  end if;

  update public.account_deletion_requests
     set verified_at = clock_timestamp(),
         verification_method = p_method,
         verified_user_id = v_uid,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_VERIFIED',
    'account_deletion_request',
    p_id::text,
    null,
    jsonb_build_object('status', v_status, 'verified', false),
    jsonb_build_object('status', v_status, 'verified', true, 'method', p_method,
                       'account_bound', v_uid is not null));
end;
$$;

revoke all on function public.norfold_staff_verify_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_verify_deletion_request(uuid, text) to authenticated;

-- Admission refuses an unbound case or an address that now resolves to a
-- different account with "verify the request again". That instruction used to
-- be a dead end: the verifier refuses any case whose verified_at is already
-- set. A holder can now revoke a verification that can no longer be acted on
-- and verify again on the SAME case with fresh evidence. Revocation is allowed
-- only before a purge is admitted; an admitted purge is irreversible and must
-- be finished or handed off, never retargeted. Cases verified before this
-- migration carry verified_at without verified_user_id, so they can be revoked
-- and re-bound the same way.
create or replace function public.norfold_staff_revoke_deletion_verification(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_verified timestamptz;
  v_purge_id text;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;

  select r.status, r.assigned_to, r.verified_at, r.purge_account_id
    into v_status, v_assigned, v_verified, v_purge_id
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status <> 'IN_PROGRESS' then
    raise exception 'claim the request before verifying it' using errcode = '22023';
  end if;
  if v_assigned is distinct from v_actor then
    raise exception 'only the holder can verify this request' using errcode = '42501';
  end if;
  if v_purge_id is not null then
    raise exception 'account deletion has started; finish or hand off the purge instead of re-verifying it'
      using errcode = '22023';
  end if;
  if v_verified is null then
    raise exception 'the request is not verified' using errcode = '22023';
  end if;

  update public.account_deletion_requests
     set verified_at = null,
         verification_method = null,
         verified_user_id = null,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_VERIFICATION_REVOKED',
    'account_deletion_request',
    p_id::text,
    null,
    jsonb_build_object('status', v_status, 'verified', true),
    jsonb_build_object('status', v_status, 'verified', false));
end;
$$;
revoke all on function public.norfold_staff_revoke_deletion_verification(uuid) from public, anon;
grant execute on function public.norfold_staff_revoke_deletion_verification(uuid) to authenticated;

comment on function public.norfold_staff_revoke_deletion_verification(uuid) is
  'Holder-only, data_delete-only transition that clears a verification whose bound account is missing or moved, so the same case can be verified again with fresh evidence. Refused once a purge is admitted, because an admitted purge is never retargeted.';

-- Resolve the account a verified request names, through the same admission the
-- authenticated function uses. Only the holder of a claimed, verified case may
-- start it. The returned uid is durable on the case, so a retry after a
-- partial failure targets the same account and reuses the existing fence.
create or replace function public.norfold_staff_begin_deletion_purge(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_verified timestamptz;
  v_email_key text;
  v_uid text;
  v_matches integer;
  v_existing text;
  v_verified_uid text;
  v_finished timestamptz;
  v_storage integer;
  v_profile boolean;
  v_auth boolean;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if v_actor is null then
    raise exception 'not authorised' using errcode = '42501';
  end if;

  select r.status, r.assigned_to, r.verified_at, r.email_key,
         r.purge_account_id, r.verified_user_id,
         r.purge_finished_at, r.purge_storage_removed,
         r.purge_profile_deleted, r.purge_auth_deleted
    into v_status, v_assigned, v_verified, v_email_key, v_existing, v_verified_uid,
         v_finished, v_storage, v_profile, v_auth
    from public.account_deletion_requests r
   where r.id = p_id
   for update;

  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  -- A lost finish response, or a concurrent holder that won the race, leaves
  -- the case COMPLETED with its receipts. Replay them as the same success: the
  -- work is done and must not be reported as a conflict to interpret.
  if v_status = 'COMPLETED' then
    if v_finished is null or v_existing is null then
      raise exception 'deletion request is closed' using errcode = '22023';
    end if;
    return jsonb_build_object('uid', v_existing, 'status', 'completed',
      'storage_removed', coalesce(v_storage, 0),
      'profile_deleted', coalesce(v_profile, true),
      'auth_deleted', coalesce(v_auth, true));
  end if;
  if v_status <> 'IN_PROGRESS' then
    raise exception 'claim the request before purging it' using errcode = '22023';
  end if;
  if v_assigned is distinct from v_actor then
    raise exception 'only the holder can purge this request' using errcode = '42501';
  end if;
  if v_verified is null then
    raise exception 'verify the request before purging it' using errcode = '22023';
  end if;

  if v_existing is not null then
    -- A retry after a partial failure targets the same account. Both rows
    -- already gone means the data work finished and only the record is open.
    -- The receipts travel with the retry: they are facts about the tables, not
    -- a fresh claim, so the caller reports the same progress it would have
    -- reported had the first response arrived.
    if not exists (select 1 from public.users u where u.id = v_existing)
       and not exists (select 1 from auth.users a where a.id::text = v_existing) then
      return jsonb_build_object('uid', v_existing, 'status', 'already_deleted',
        'storage_removed', coalesce(v_storage, 0),
        'profile_deleted', true,
        'auth_deleted', true);
    end if;
    v_uid := v_existing;
  else
    -- Admission never re-resolves an address it was not pointed at: the uid
    -- recorded at verification is the only account this case may destroy.
    if v_verified_uid is null then
      raise exception 'the verified account could not be identified; verify the request again'
        using errcode = '22023';
    end if;
    select count(*), min(a.id::text)
      into v_matches, v_uid
      from auth.users a
     where lower(btrim(coalesce(a.email, ''))) = v_email_key;
    if v_matches = 0 then
      raise exception 'no account matches the verified request' using errcode = '22023';
    end if;
    if v_matches > 1 then
      raise exception 'account match is ambiguous' using errcode = '22023';
    end if;
    if v_uid is distinct from v_verified_uid then
      raise exception 'the verified account no longer matches this address; verify the request again'
        using errcode = '22023';
    end if;
  end if;

  -- Only one case may sweep an account at a time. A second case that resolved
  -- the same account waits or is refused; it must never start a parallel purge
  -- whose finish would race the first one's receipts. The partial unique index
  -- on purge_account_id makes the same rule hold for simultaneous callers.
  if v_existing is null and exists (
       select 1 from public.account_deletion_requests r
        where r.purge_account_id = v_uid
          and r.status = 'IN_PROGRESS'
          and r.id <> p_id
     ) then
    raise exception 'another deletion case is already purging this account'
      using errcode = '22023';
  end if;

  -- The admission detaches privileges from the profile row and inserts the
  -- fence. A profile row can only disappear through this same admission, so
  -- an account without one and without a fence is normally an inconsistent
  -- state: fail closed with the real reason instead of the admission's
  -- 'account unavailable'. The one legitimate shape with no profile is an
  -- Auth-only account (signed in once, never completed a profile). There the
  -- verified request names the identity this purge will destroy, and that
  -- binding is the authorisation to proceed.
  if not exists (select 1 from public.account_deletion_fences f where f.user_id = v_uid)
     and not exists (select 1 from public.users u where u.id = v_uid)
     and (v_verified_uid is distinct from v_uid
          or not exists (select 1 from auth.users a where a.id::text = v_uid)) then
    raise exception 'account profile is already gone and no deletion reservation exists'
      using errcode = '22023';
  end if;

  -- A staff member's own account must be purged by someone else. Admission
  -- strips every privilege, including the data_delete capability this caller
  -- needs to finish or hand off the case, so allowing it would strand an
  -- irreversible purge behind an actor who can no longer act.
  if v_uid = v_actor then
    raise exception 'a staff member cannot purge their own account; hand the case to another holder'
      using errcode = '42501';
  end if;

  perform public.norfold_begin_account_deletion(v_uid);

  if v_existing is null then
    update public.account_deletion_requests
       set purge_account_id = v_uid,
           purge_started_at = coalesce(purge_started_at, clock_timestamp()),
           updated_at = clock_timestamp()
     where id = p_id;

    perform public.norfold_write_audit(
      'DELETION_REQUEST_PURGE_STARTED',
      'account_deletion_request',
      p_id::text,
      null,
      jsonb_build_object('status', v_status),
      jsonb_build_object('status', v_status, 'purge_account_id', v_uid));
  end if;

  return jsonb_build_object('uid', v_uid, 'status', 'admitted',
    'storage_removed', coalesce(v_storage, 0),
    'profile_deleted', coalesce(v_profile, false),
    'auth_deleted', coalesce(v_auth, false));
end;
$$;
revoke all on function public.norfold_staff_begin_deletion_purge(uuid) from public, anon;
grant execute on function public.norfold_staff_begin_deletion_purge(uuid) to authenticated;

comment on function public.norfold_staff_begin_deletion_purge(uuid) is
  'Runs the same atomic deletion admission as self-service for the account verification bound to this claimed, verified case. Holder-only, data_delete-only, idempotent on retry; refuses an unbound case or an address that now resolves elsewhere.';

-- Durable stage receipts. The worker sends the cumulative number of objects it
-- has removed for this account, not a per-run delta: a retry over an empty
-- prefix re-sends the same total and cannot double-count, and a lower number
-- never shrinks the receipt. Stage flags are derived from row absence, not the
-- caller's claim. These are receipts, not proof: completion still re-reads
-- public.users and auth.users, so a recorded flag never substitutes for the
-- absence check.
create or replace function public.norfold_staff_record_purge_progress(
  p_id uuid,
  p_storage_removed integer default 0,
  p_profile_deleted boolean default false,
  p_auth_deleted boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_uid text;
  v_storage integer;
  v_profile boolean;
  v_auth boolean;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if p_storage_removed is null or p_storage_removed < 0 then
    raise exception 'invalid removal count' using errcode = '22023';
  end if;

  select r.status, r.assigned_to, r.purge_account_id,
         r.purge_storage_removed, r.purge_profile_deleted, r.purge_auth_deleted
    into v_status, v_assigned, v_uid, v_storage, v_profile, v_auth
    from public.account_deletion_requests r
   where r.id = p_id
   for update;

  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status <> 'IN_PROGRESS' then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;
  if v_assigned is distinct from v_actor then
    raise exception 'only the holder can record purge progress' using errcode = '42501';
  end if;
  if v_uid is null then
    raise exception 'start the staff purge before recording progress' using errcode = '22023';
  end if;

  -- The count is the worker's cumulative total, and it only ever grows: a
  -- retry that re-sends the same number is idempotent, and a lower number
  -- never shrinks the receipt.
  v_storage := greatest(coalesce(v_storage, 0), p_storage_removed);
  -- The two flags are facts about the tables, not the caller's claim. Derive
  -- them from row absence in this transaction, so a caller cannot show a stage
  -- as done while the row still exists.
  v_profile := not exists (select 1 from public.users u where u.id = v_uid);
  v_auth := not exists (select 1 from auth.users a where a.id::text = v_uid);

  update public.account_deletion_requests
     set purge_storage_removed = v_storage,
         purge_profile_deleted = v_profile,
         purge_auth_deleted = v_auth,
         updated_at = clock_timestamp()
   where id = p_id;

  return jsonb_build_object('status', 'recorded', 'uid', v_uid,
    'storage_removed', v_storage,
    'profile_deleted', v_profile,
    'auth_deleted', v_auth);
end;
$$;
revoke all on function public.norfold_staff_record_purge_progress(uuid, integer, boolean, boolean) from public, anon;
grant execute on function public.norfold_staff_record_purge_progress(uuid, integer, boolean, boolean) to authenticated;

comment on function public.norfold_staff_record_purge_progress(uuid, integer, boolean, boolean) is
  'Raises the durable removal total to the worker''s cumulative count and derives the profile/auth flags from row absence, so a retry after a lost response reports the same progress instead of zero and a caller cannot mark a stage done while its row exists. Monotonic; completion still proves absence independently.';

-- Completion of a staff purge. Both the profile row and the Auth identity must
-- be absent; the receipts are written before the case is minimised.
create or replace function public.norfold_staff_finish_deletion_purge(
  p_id uuid,
  p_storage_removed integer default 0
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_verified timestamptz;
  v_uid text;
  v_storage integer;
  v_profile boolean;
  v_auth boolean;
  v_finished timestamptz;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if p_storage_removed is null or p_storage_removed < 0 then
    raise exception 'invalid removal count' using errcode = '22023';
  end if;

  select r.status, r.assigned_to, r.verified_at, r.purge_account_id,
         r.purge_storage_removed, r.purge_profile_deleted, r.purge_auth_deleted,
         r.purge_finished_at
    into v_status, v_assigned, v_verified, v_uid,
         v_storage, v_profile, v_auth, v_finished
    from public.account_deletion_requests r
   where r.id = p_id
   for update;

  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  -- A lost finish response replayed: the transaction committed and the case is
  -- closed with its receipts. Answer with the same success instead of a
  -- conflict the caller would have to interpret. A case closed by the
  -- self-service path carries no purge account, so it is not this replay.
  if v_status = 'COMPLETED' then
    if v_uid is null or v_finished is null then
      raise exception 'deletion request is closed' using errcode = '22023';
    end if;
    return jsonb_build_object('status', 'completed', 'uid', v_uid,
      'storage_removed', coalesce(v_storage, 0),
      'profile_deleted', coalesce(v_profile, true),
      'auth_deleted', coalesce(v_auth, true));
  end if;
  if v_status <> 'IN_PROGRESS' then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;
  if v_assigned is distinct from v_actor then
    raise exception 'only the holder can complete this purge' using errcode = '42501';
  end if;
  if v_verified is null then
    raise exception 'verify the request before completing it' using errcode = '22023';
  end if;
  if v_uid is null then
    raise exception 'start the staff purge before completing it' using errcode = '22023';
  end if;

  if exists (select 1 from public.users u where u.id = v_uid)
     or exists (select 1 from auth.users a where a.id::text = v_uid) then
    raise exception 'account deletion is not complete' using errcode = '55000';
  end if;

  -- The durable stage receipts are authoritative. p_storage_removed stays in
  -- the signature for compatibility but cannot inflate the receipt: only the
  -- progress the worker recorded against this case counts.
  v_storage := coalesce(v_storage, 0);

  update public.account_deletion_requests
     set status = 'COMPLETED',
         resolved_at = clock_timestamp(),
         closed_by = v_actor,
         purge_storage_removed = v_storage,
         purge_profile_deleted = true,
         purge_auth_deleted = true,
         purge_finished_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_COMPLETED',
    'account_deletion_request',
    p_id::text,
    'deletion_request_completed',
    jsonb_build_object('status', v_status, 'purge_finished', false),
    jsonb_build_object('status', 'COMPLETED', 'purge_finished', true,
                       'storage_removed', v_storage));
  perform public.norfold_minimise_deletion_request(p_id);

  return jsonb_build_object('status', 'completed', 'uid', v_uid,
                            'storage_removed', v_storage,
                            'profile_deleted', true, 'auth_deleted', true);
end;
$$;
revoke all on function public.norfold_staff_finish_deletion_purge(uuid, integer) from public, anon;
grant execute on function public.norfold_staff_finish_deletion_purge(uuid, integer) to authenticated;

comment on function public.norfold_staff_finish_deletion_purge(uuid, integer) is
  'Closes a staff purge only when the profile row and the Auth identity are both gone, writes the durable receipts, audits a fixed code and minimises the case; replays the stored receipts when the case is already COMPLETED.';

-- The self-service completion path now requires the same absence proof, and
-- writes no free text to the audit log.
create or replace function public.norfold_staff_complete_deletion_request(p_id uuid, p_note text default null)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_verified timestamptz;
  v_method text;
  v_email_key text;
  v_verified_uid text;
  -- Accepted for contract compatibility and validated, never stored: the
  -- terminal row is minimised in this same transaction, and the append-only
  -- audit row must not carry operator free text either.
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if v_note is not null and char_length(v_note) > 1000 then
    raise exception 'note is too long' using errcode = '22023';
  end if;

  select r.status, r.verified_at, r.verification_method, r.email_key, r.verified_user_id
    into v_status, v_verified, v_method, v_email_key, v_verified_uid
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status not in ('IN_PROGRESS', 'PENDING') then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;
  if v_verified is null then
    raise exception 'verify the request before completing it' using errcode = '22023';
  end if;

  -- Completion is a statement about deletion, so it must be true for the
  -- account verification bound. When no account was bound (the address matched
  -- none or several), the address check is the only available test.
  if v_verified_uid is not null then
    if exists (select 1 from auth.users a where a.id::text = v_verified_uid)
       or exists (select 1 from public.users u where u.id = v_verified_uid) then
      raise exception 'account still exists; purge it before completing the request' using errcode = '55000';
    end if;
  elsif exists (
       select 1 from auth.users a
        where lower(btrim(coalesce(a.email, ''))) = v_email_key
     ) or exists (
       select 1 from public.users u
        where lower(btrim(coalesce(u.email, ''))) = v_email_key
     ) then
    raise exception 'account still exists; purge it before completing the request' using errcode = '55000';
  end if;

  update public.account_deletion_requests
     set status = 'COMPLETED',
         resolved_at = clock_timestamp(),
         closed_by = v_actor,
         purge_finished_at = clock_timestamp(),
         purge_profile_deleted = true,
         purge_auth_deleted = true,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_COMPLETED',
    'account_deletion_request',
    p_id::text,
    'deletion_request_completed',
    jsonb_build_object('status', v_status, 'method', v_method),
    jsonb_build_object('status', 'COMPLETED', 'method', v_method));
  perform public.norfold_minimise_deletion_request(p_id);
end;
$$;
revoke all on function public.norfold_staff_complete_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_complete_deletion_request(uuid, text) to authenticated;

-- Handoff. A holder who cannot continue releases the case and another holder
-- claims it. Once a purge has been admitted the account is already fenced, so
-- the case must stay IN_PROGRESS: resetting it to PENDING would present live
-- irreversible work as an untouched request, and the next holder's finish would
-- be refused for the wrong reason. The purge receipt and the account id stay
-- on the row, so the next holder continues the same purge rather than starting
-- a new one.
create or replace function public.norfold_staff_release_deletion_request(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_purge_id text;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;

  select r.status, r.assigned_to, r.purge_account_id
    into v_status, v_assigned, v_purge_id
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status not in ('PENDING', 'IN_PROGRESS') then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;

  if v_purge_id is not null then
    update public.account_deletion_requests
       set assigned_to = null,
           assigned_at = null,
           updated_at = clock_timestamp()
     where id = p_id;

    perform public.norfold_write_audit(
      'DELETION_REQUEST_RELEASED',
      'account_deletion_request',
      p_id::text,
      'purge_in_progress',
      jsonb_build_object('status', v_status, 'assigned_to', v_assigned),
      jsonb_build_object('status', 'IN_PROGRESS', 'purge_started', true));
    return;
  end if;

  update public.account_deletion_requests
     set status = 'PENDING',
         assigned_to = null,
         assigned_at = null,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_RELEASED',
    'account_deletion_request',
    p_id::text,
    null,
    jsonb_build_object('status', v_status, 'assigned_to', v_assigned),
    jsonb_build_object('status', 'PENDING'));
end;
$$;
revoke all on function public.norfold_staff_release_deletion_request(uuid) from public, anon;
grant execute on function public.norfold_staff_release_deletion_request(uuid) to authenticated;

-- Rejection keeps no free text at all: the reason is validated for the public
-- contract, then the terminal row is minimised in the same transaction, so an
-- address or reason cannot outlive the case. The audit row carries a fixed code.
create or replace function public.norfold_staff_reject_deletion_request(p_id uuid, p_reason text default null)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_purge_id text;
  v_actor text := auth.uid()::text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if v_reason is not null and char_length(v_reason) > 1000 then
    raise exception 'reason is too long' using errcode = '22023';
  end if;

  select r.status, r.purge_account_id into v_status, v_purge_id
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status not in ('PENDING', 'IN_PROGRESS') then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;
  -- Rejection is a decision not to delete. It cannot undo an admission that has
  -- already fenced the account and detached its privileges, and it would hide a
  -- purge that may still be running. The only honest exits are to finish it or
  -- to release it to another holder.
  if v_purge_id is not null then
    raise exception 'account deletion has started; finish or hand off the purge instead of rejecting it'
      using errcode = '22023';
  end if;

  update public.account_deletion_requests
     set status = 'REJECTED',
         resolved_at = clock_timestamp(),
         closed_by = v_actor,
         resolution_note = null,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_REJECTED',
    'account_deletion_request',
    p_id::text,
    'deletion_request_rejected',
    jsonb_build_object('status', v_status),
    jsonb_build_object('status', 'REJECTED'));
  perform public.norfold_minimise_deletion_request(p_id);
end;
$$;
revoke all on function public.norfold_staff_reject_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_reject_deletion_request(uuid, text) to authenticated;

-- Current report-media policy (10 December re-audit, A10). The comment in
-- 20261102120000 says a hidden report "cannot mint a URL, so the bytes stop
-- being served". That is the minting boundary, not revocation: the visibility
-- and block checks run when a URL is signed, and a link already issued keeps
-- working until it expires. The client asks for ten minutes. The policies keep
-- their behaviour; these comments are the statement a maintainer reads now,
-- because an applied migration cannot be edited.
--
-- The statement is guarded because it needs ownership of storage.objects. The
-- NOSUPERUSER migration replay withholds that ownership on purpose, and a
-- migration must not be blocked by a documentation comment; in that case the
-- correction stays in this file and the replay reports why it skipped.
do $a10$
begin
  comment on policy norfold_report_media_select_authorized on storage.objects is
    'Report media is readable only while the report is readable at signing time. Hiding or deleting the report stops new links; a link already issued keeps working until it expires.';
  comment on policy norfold_report_media_select_own on storage.objects is
    'The uploader may read their own staged object for preview and retry.';
exception
  when insufficient_privilege then
    raise warning 'report-media policy comments were not applied: %', sqlerrm;
end
$a10$;

commit;
