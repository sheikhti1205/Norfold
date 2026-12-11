-- Deletion purge receipt: forward fix for the text the hosted project applied.
--
-- WHY THIS FILE EXISTS. `20261211000000` was applied to the hosted project from
-- the version of that file that existed when it was first written. The hosted
-- `supabase_migrations.schema_migrations` row for it records 21 statements, and
-- that text does not contain the holder-lane count removal, the holder guard on
-- the receipt reader, or the history backfill. An applied version is immutable,
-- so the correction ships here instead of editing that file again.
--
-- What the live database was still doing before this file:
--   * `norfold_staff_record_purge_progress` accepted `p_storage_removed` from an
--     authenticated holder and wrote it into the row as a total. A staff session
--     cannot know how many objects the worker removed, so that number was an
--     unverified claim stored as if it were a receipt (B04). It now raises
--     `purge_storage_uncertain` on any nonzero claim and stores no count: only
--     `norfold_worker_record_purge_progress`, which names the account it is
--     processing, writes a total.
--   * `norfold_staff_purge_receipt` returned any case to any holder of
--     `data_delete`. It now refuses a caller who is not the case's assignee.
--   * No backfill had run, so a pre-existing case was never marked uncertain.
--
-- Idempotent: both functions are `create or replace` over the definitions the
-- applied file already created, and the backfill only raises a sticky marker.
-- The worker from the same commit is already deployed, so it is the code that
-- reads the count while this lands.
--
-- Verified against the hosted project on 11 December: the ledger holds this
-- version's predecessor, `norfold_staff_record_purge_progress` still contained
-- `set purge_storage_removed = coalesce(v_storage, 0)`, the receipt reader
-- contained no assignee check, and `public.account_deletion_requests` held no
-- rows, so the backfill corrects history without touching a live case.
begin;

-- Pre-existing cases were priced by the lane this correction stops trusting. A
-- started purge is marked whatever its count says: the older worker swept first
-- and wrote only afterwards, so a case killed mid-sweep kept a zero count and no
-- in-flight marker and is indistinguishable from a clean zero after the fact.
update public.account_deletion_requests
   set purge_storage_uncertain = true
 where purge_account_id is not null
    or purge_finished_at is not null
    or purge_storage_removed > 0;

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
  v_uncertain boolean;
  v_unverified boolean := false;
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
         r.purge_storage_removed, r.purge_storage_uncertain
    into v_status, v_assigned, v_uid, v_storage, v_uncertain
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

  -- A staff session cannot prove how many objects the worker removed, so the
  -- number it supplies is not written into the count at all: a removal count is
  -- either written by the sweep that produced it (norfold_worker_record_purge_
  -- progress) or it is not a count. A nonzero claim is still evidence that a
  -- sweep ran whose total this lane cannot verify, so it raises the marker. The
  -- marker, never the number, is what this lane records.
  if coalesce(p_storage_removed, 0) > 0 then
    v_uncertain := true;
    v_unverified := true;
  end if;
  v_uncertain := coalesce(v_uncertain, false);

  v_profile := not exists (select 1 from public.users u where u.id = v_uid);
  v_auth := not exists (select 1 from auth.users a where a.id::text = v_uid);

  -- purge_storage_removed is deliberately absent from this update: only the
  -- service lane may move it.
  update public.account_deletion_requests
     set purge_storage_uncertain = v_uncertain,
         purge_profile_deleted = v_profile,
         purge_auth_deleted = v_auth,
         updated_at = clock_timestamp()
   where id = p_id;

  return jsonb_build_object(
    'status', 'recorded',
    'uid', v_uid,
    'storage_removed', coalesce(v_storage, 0),
    'storage_uncertain', v_uncertain,
    'storage_count_unverified', v_unverified,
    'profile_deleted', v_profile,
    'auth_deleted', v_auth);
end;
$$;
revoke all on function public.norfold_staff_record_purge_progress(uuid, integer, boolean, boolean)
  from public, anon;
grant execute on function public.norfold_staff_record_purge_progress(uuid, integer, boolean, boolean)
  to authenticated;

comment on function public.norfold_staff_record_purge_progress(uuid, integer, boolean, boolean) is
  'Holder-only stage receipts. The stage flags are derived from row absence. A storage count supplied here is never recorded: only norfold_worker_record_purge_progress writes the count, and any nonzero claim raises purge_storage_uncertain so an unverified total can never read as exact.';

create or replace function public.norfold_staff_purge_receipt(p_id uuid)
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
  v_uncertain boolean;
  v_inflight boolean;
  v_profile boolean;
  v_auth boolean;
  v_finished timestamptz;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;

  select r.status, r.assigned_to, r.purge_account_id, r.purge_storage_removed,
         r.purge_storage_uncertain, r.purge_sweep_inflight,
         r.purge_profile_deleted, r.purge_auth_deleted, r.purge_finished_at
    into v_status, v_assigned, v_uid, v_storage, v_uncertain, v_inflight,
         v_profile, v_auth, v_finished
    from public.account_deletion_requests r
   where r.id = p_id;

  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  -- Holder-scoped like every sibling purge RPC: a case belongs to the holder who
  -- claimed it, and this read names the account and the removals of that case.
  if v_assigned is distinct from auth.uid()::text then
    raise exception 'only the holder can read this purge receipt' using errcode = '42501';
  end if;

  -- No free text and no address: a uuid, a state, two absence facts and the
  -- count with its confidence. A sweep still marked in flight counts as
  -- uncertain even before anyone raised the sticky marker.
  return jsonb_build_object(
    'status', v_status,
    'uid', v_uid,
    'storage_removed', coalesce(v_storage, 0),
    'storage_uncertain', coalesce(v_uncertain, false)
      or coalesce(v_inflight, false),
    'profile_deleted', coalesce(v_profile, false),
    'auth_deleted', coalesce(v_auth, false),
    'finished_at', v_finished);
end;
$$;
revoke all on function public.norfold_staff_purge_receipt(uuid) from public, anon;
grant execute on function public.norfold_staff_purge_receipt(uuid) to authenticated;

comment on function public.norfold_staff_purge_receipt(uuid) is
  'Purge receipt for a data_delete holder: the durable count, the uncertainty marker (including an abandoned in-flight sweep), the two absence flags and the finish time. Used by the worker on a lost finish response, so a replayed result reports the same confidence as the first attempt.';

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
  v_storage integer;
  v_uncertain boolean;
  v_inflight boolean;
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

  select r.status, r.verified_at, r.verification_method, r.email_key, r.verified_user_id,
         r.purge_storage_removed, r.purge_storage_uncertain, r.purge_sweep_inflight
    into v_status, v_verified, v_method, v_email_key, v_verified_uid,
         v_storage, v_uncertain, v_inflight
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

  -- An abandoned sweep may have removed objects nobody counted, so closing the
  -- case records the doubt permanently, exactly as finish does.
  v_storage := coalesce(v_storage, 0);
  v_uncertain := coalesce(v_uncertain, false) or coalesce(v_inflight, false);

  update public.account_deletion_requests
     set status = 'COMPLETED',
         resolved_at = clock_timestamp(),
         closed_by = v_actor,
         purge_storage_removed = v_storage,
         purge_storage_uncertain = v_uncertain,
         purge_sweep_inflight = false,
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
    jsonb_build_object('status', 'COMPLETED', 'method', v_method,
                       'storage_removed', v_storage,
                       'storage_uncertain', v_uncertain));
  perform public.norfold_minimise_deletion_request(p_id);
end;
$$;
revoke all on function public.norfold_staff_complete_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_complete_deletion_request(uuid, text) to authenticated;

comment on function public.norfold_staff_complete_deletion_request(uuid, text) is
  'Closes a verified case only when the account is absent, records the storage count with its confidence (an abandoned sweep is uncertain) in the row and the audit row, and minimises the case. The operator note is validated and never stored.';

commit;
