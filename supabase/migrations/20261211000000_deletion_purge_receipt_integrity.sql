-- Staff-purge receipt integrity (10 December re-audit, B03 and B04).
--
-- ADDITIVE ONLY. LIVE-PENDING; verify with
-- supabase/tests/verify_deletion_purge_receipt_integrity.sql.
--
-- Two limits were recorded against `20261210050000` and are fixed here.
--
-- B04. `norfold_staff_record_purge_progress` let an authenticated holder write
--      any nonnegative integer into `purge_storage_removed`, and finish and the
--      audit row inherited that claim as if it were a receipt. A staff session
--      cannot know how many objects the worker removed. The count is now
--      authoritative only from the service lane that actually sweeps; the holder
--      lane records the stage flags and raises `purge_storage_uncertain` but no
--      longer writes a count at all, so a fabricated or inflated number has no
--      durable home.
--
-- B03. If the Storage sweep succeeded and the progress write did not, only that
--      one 502 said the count was unconfirmed; a later retry listed empty
--      prefixes, completed with a lower total and dropped the marker. Two
--      overlapping invocations could also lose one increment through
--      `greatest()`.
--
--      A sweep now opens its receipt before it deletes anything
--      (`purge_sweep_inflight`). A clean settle closes it. A failed write, a
--      failed sweep or an invocation that died mid-sweep leaves the case
--      uncertain: `purge_storage_uncertain` is raised and never cleared, because
--      a receipt whose count may be short cannot be reclaimed as exact later. A
--      lower total arriving after a higher one raises the marker instead of
--      being absorbed silently, and finish reports the marker in its own
--      response and its audit row.
--
-- What is NOT claimed: per-case serialization. Two invocations can still
-- interleave inside one sweep; the account they would count is already fenced
-- and refusing writes, so the exposure is a miscount, and a miscount now
-- always shows as uncertainty rather than as a smaller exact number.
--
-- Deploy order: the worker first, then this migration. A worker deployed first
-- refuses with 503 because the service RPC it needs is absent: once the
-- begin/finish RPCs from 20261210030000 are live and the case still has its rows,
-- that refusal comes after admission and before any Storage sweep. The only other
-- lane (the authenticated holder) cannot produce a verified count, and recording
-- one there is exactly the defect B03/B04 removed: a successful sweep whose count
-- is lost would close on a lower total presented as exact. Admission already
-- fenced the case, dropped its roles and set purge_account_id, so a purge
-- attempted in the gap is paused, not untouched; finish it by retrying after this
-- file lands. No count is written in the gap, so the gap cannot make a receipt
-- wrong. Where 20261210030000 is not live yet, or the case is already_deleted,
-- the same 503 comes before admission and nothing is touched.
--
-- The reverse order — this migration while an older worker is still deployed —
-- is not supported. That older worker sweeps before it writes anything, so a
-- purge it starts in the gap and never finishes leaves a zero count and no
-- in-flight marker. After this file lands that row reads as a clean zero, and the
-- next sweep settles it as exact. Replacing the worker first means no purge
-- started after this migration can come from the old code. See
-- docs/runbooks/account-deletion.md.
--
-- BACKEND_SCHEMA_VERSION moves to this version because it always names the
-- newest migration prefix; the client calls no RPC from this file, so the
-- deploy-readiness gate still proves the newest client-facing RPC set.
begin;

alter table public.account_deletion_requests
  add column if not exists purge_storage_uncertain boolean not null default false,
  add column if not exists purge_sweep_inflight boolean not null default false;

comment on column public.account_deletion_requests.purge_storage_uncertain is
  'True when the recorded storage removal count may be short: a sweep write was lost, a sweep failed, an invocation died mid-sweep, a later total was lower than the stored one, or a staff session supplied a count this table cannot verify. The count stays a lower bound and is never presented as exact while this is true. Sticky: raised by any of those events and never cleared.';

comment on column public.account_deletion_requests.purge_sweep_inflight is
  'True from the moment a worker opens a Storage sweep until that same invocation settles it. A case found still in flight means a sweep may have deleted objects without recording them, so the count is a lower bound.';

-- Rows that already exist were priced by the lane this file stops trusting. The
-- column default would read them as exact, which is the defect B04 names: a
-- holder could write any number, and a pre-migration worker wrote its own count
-- through that same holder lane. A started purge is marked whatever its count
-- says: the previous worker swept first and wrote only afterwards, so a case
-- killed mid-sweep kept a zero count and no in-flight marker, and it is
-- indistinguishable from a clean zero after the fact. Marking a clean zero as
-- uncertain is the safe direction. From here on the worker's own open/settle
-- carries the in-flight state, so this is a one-time correction of history.
update public.account_deletion_requests
   set purge_storage_uncertain = true
 where purge_account_id is not null
    or purge_finished_at is not null
    or purge_storage_removed > 0;

-- ---------------------------------------------------------------------------
-- B04. The only lane that can write a count that is presented as verified: the
-- purge worker, with the service role, for the case AND the account it is
-- processing.
--
-- `p_phase`:
--   start      open the receipt before the sweep deletes anything
--   settle     the sweep finished and its cumulative total is recorded
--   uncertain  the sweep, or its count write, failed; the total may be short
--
-- A service key that does not know the case's account cannot move its count,
-- and a missing account is a refusal rather than a wildcard.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_worker_record_purge_progress(
  p_id uuid,
  p_purge_account_id text,
  p_storage_removed integer default 0,
  p_phase text default 'settle'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_uid text;
  v_storage integer;
  v_uncertain boolean;
  v_inflight boolean;
  v_profile boolean;
  v_auth boolean;
begin
  -- Belt and braces: the grant below already keeps a user JWT out. A request
  -- that reaches here with any other role is refused.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if p_phase is null or p_phase not in ('start', 'settle', 'uncertain') then
    raise exception 'unknown purge phase' using errcode = '22023';
  end if;
  if p_purge_account_id is null or btrim(p_purge_account_id) = '' then
    raise exception 'the purge account is required' using errcode = '22023';
  end if;
  if p_storage_removed is null or p_storage_removed < 0 then
    raise exception 'invalid removal count' using errcode = '22023';
  end if;

  select r.status, r.purge_account_id, r.purge_storage_removed,
         r.purge_storage_uncertain, r.purge_sweep_inflight
    into v_status, v_uid, v_storage, v_uncertain, v_inflight
    from public.account_deletion_requests r
   where r.id = p_id
   for update;

  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status <> 'IN_PROGRESS' then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;
  if v_uid is null then
    raise exception 'start the staff purge before recording progress' using errcode = '22023';
  end if;
  if v_uid <> p_purge_account_id then
    raise exception 'purge progress is for a different account' using errcode = '42501';
  end if;

  if p_phase = 'start' then
    -- A case still marked in flight means the previous invocation never
    -- settled: it may have deleted objects that were never counted, so the
    -- receipt can never be exact again.
    if coalesce(v_inflight, false) then
      v_uncertain := true;
    end if;
    v_inflight := true;
    -- Opening a sweep proves nothing about the count, so it is not touched.
  else
    -- Monotonic. A lower total cannot shrink the receipt; it is evidence that
    -- an overlapping or retried sweep may not have been counted, so it raises
    -- the marker instead of disappearing.
    if p_storage_removed < coalesce(v_storage, 0) then
      v_uncertain := true;
    end if;
    v_storage := greatest(coalesce(v_storage, 0), p_storage_removed);
    if p_phase = 'uncertain' then
      v_uncertain := true;
    end if;
    v_inflight := false;
  end if;
  v_uncertain := coalesce(v_uncertain, false);

  -- The two stage flags stay facts about the tables, not the caller's claim.
  v_profile := not exists (select 1 from public.users u where u.id = v_uid);
  v_auth := not exists (select 1 from auth.users a where a.id::text = v_uid);

  update public.account_deletion_requests
     set purge_storage_removed = coalesce(v_storage, 0),
         purge_storage_uncertain = v_uncertain,
         purge_sweep_inflight = v_inflight,
         purge_profile_deleted = v_profile,
         purge_auth_deleted = v_auth,
         updated_at = clock_timestamp()
   where id = p_id;

  return jsonb_build_object(
    'status', 'recorded',
    'phase', p_phase,
    'uid', v_uid,
    'storage_removed', coalesce(v_storage, 0),
    'storage_uncertain', v_uncertain,
    'sweep_inflight', v_inflight,
    'profile_deleted', v_profile,
    'auth_deleted', v_auth);
end;
$$;
revoke all on function public.norfold_worker_record_purge_progress(uuid, text, integer, text)
  from public, anon, authenticated;
grant execute on function public.norfold_worker_record_purge_progress(uuid, text, integer, text)
  to service_role, postgres;

comment on function public.norfold_worker_record_purge_progress(uuid, text, integer, text) is
  'Service-role only: opens, settles or marks uncertain one Storage sweep for the case and account it names. Monotonic count; a lower total, an uncertain phase or an abandoned in-flight sweep raises purge_storage_uncertain instead of silently accepting a short receipt.';

-- ---------------------------------------------------------------------------
-- B04. The authenticated holder lane cannot verify a count, so it no longer
-- writes one: the count is written only by the service lane that sweeps. This
-- lane still records the stage flags an older worker sends and raises the sticky
-- uncertainty marker, so a case minted before this migration cannot present its
-- number as verified.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- B03. The receipt read the worker uses on finish and on replay. It reports the
-- durable count with its confidence, so a lost write is never replaced by a
-- clean-looking later total.
-- ---------------------------------------------------------------------------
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

-- ---------------------------------------------------------------------------
-- B03/B04. Completion now closes any open sweep as uncertain, stores the
-- marker, and puts it in both its response and its audit row. A count that may
-- be short is never written into the log as if it were exact.
-- ---------------------------------------------------------------------------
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
  v_uncertain boolean;
  v_inflight boolean;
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
         r.purge_storage_removed, r.purge_storage_uncertain, r.purge_sweep_inflight,
         r.purge_profile_deleted, r.purge_auth_deleted, r.purge_finished_at
    into v_status, v_assigned, v_verified, v_uid,
         v_storage, v_uncertain, v_inflight, v_profile, v_auth, v_finished
    from public.account_deletion_requests r
   where r.id = p_id
   for update;

  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  -- A lost finish response replayed: the transaction committed and the case is
  -- closed with its receipts. Answer with the same success, and the same
  -- confidence, instead of a conflict the caller would have to interpret. A
  -- case closed by the self-service path carries no purge account, so it is not
  -- this replay.
  if v_status = 'COMPLETED' then
    if v_uid is null or v_finished is null then
      raise exception 'deletion request is closed' using errcode = '22023';
    end if;
    return jsonb_build_object('status', 'completed', 'uid', v_uid,
      'storage_removed', coalesce(v_storage, 0),
      'storage_uncertain', coalesce(v_uncertain, false) or coalesce(v_inflight, false),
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
  -- A sweep that was opened and never settled may have removed objects nobody
  -- counted. Closing the case therefore records the doubt, permanently.
  v_uncertain := coalesce(v_uncertain, false) or coalesce(v_inflight, false);

  update public.account_deletion_requests
     set status = 'COMPLETED',
         resolved_at = clock_timestamp(),
         closed_by = v_actor,
         purge_storage_removed = v_storage,
         purge_storage_uncertain = v_uncertain,
         purge_sweep_inflight = false,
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
                       'storage_removed', v_storage,
                       'storage_uncertain', v_uncertain));
  perform public.norfold_minimise_deletion_request(p_id);

  return jsonb_build_object('status', 'completed', 'uid', v_uid,
                            'storage_removed', v_storage,
                            'storage_uncertain', v_uncertain,
                            'profile_deleted', true, 'auth_deleted', true);
end;
$$;
revoke all on function public.norfold_staff_finish_deletion_purge(uuid, integer) from public, anon;
grant execute on function public.norfold_staff_finish_deletion_purge(uuid, integer) to authenticated;

comment on function public.norfold_staff_finish_deletion_purge(uuid, integer) is
  'Closes a staff purge only when the profile row and the Auth identity are both gone, records the count with its confidence (an unsettled sweep is uncertain), audits a fixed code, and minimises the case; replays the stored receipts, and the same confidence, when the case is already COMPLETED.';

-- ---------------------------------------------------------------------------
-- B03, second completion path. `norfold_staff_complete_deletion_request` closes
-- a verified case whose rows another route removed (the self-service purge, or a
-- manual one). It previously wrote COMPLETED without touching the two receipt
-- columns, so a case with an abandoned sweep ended COMPLETED and
-- `purge_sweep_inflight = true`, `purge_storage_uncertain = false`: the receipt
-- read said uncertain while the durable row and its audit row said nothing. It
-- now closes the sweep and records the same confidence finish records.
-- ---------------------------------------------------------------------------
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
