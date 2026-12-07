-- Operating workflow for public account-deletion requests (NF-FRESH-009).
--
-- The intake table records a request but nothing moved it: an operator could
-- not claim a case, could not record that ownership was verified, and resolved
-- rows kept the address and the reason forever. This migration adds the
-- missing state machine, an audit trail on the existing admin log, and the
-- retention rules the public page implies:
--
--   * PENDING -> IN_PROGRESS (claimed by one data_delete holder)
--   * IN_PROGRESS -> verified (an explicit second step, with the method)
--   * verified -> COMPLETED or REJECTED
--   * an open case that is never verified expires after 90 days
--   * a terminal case is minimised immediately and deleted after one year
--
-- Deletion itself stays where it was: the authenticated `delete-account` Edge
-- Function is the only purge path. This workflow records that a person was
-- verified and that the case is closed; it does not add a second authority
-- that can delete an account by email.
--
-- No requester content is written to an audit row: not the address, not the
-- reason the person typed. A staff-authored closure note is kept as the audit
-- reason. The queue returns the address only to a caller holding data_delete,
-- because that is the contact channel the operator needs.

begin;

alter table public.account_deletion_requests
  add column if not exists assigned_to text references public.users(id) on delete set null,
  add column if not exists assigned_at timestamptz,
  add column if not exists verified_at timestamptz,
  add column if not exists verification_method text,
  add column if not exists minimised_at timestamptz,
  add column if not exists closed_by text references public.users(id) on delete set null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'account_deletion_requests_verification_method'
  ) then
    alter table public.account_deletion_requests
      add constraint account_deletion_requests_verification_method
      check (
        verification_method is null
        or verification_method in ('ACCOUNT_EMAIL_REPLY', 'SECONDARY_CONTACT', 'SIGNED_IN_SELF_SERVICE')
      );
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'account_deletion_requests_verification_shape'
  ) then
    alter table public.account_deletion_requests
      add constraint account_deletion_requests_verification_shape
      check ((verified_at is null) = (verification_method is null));
  end if;
end $$;

create index if not exists ix_account_deletion_requests_assigned
  on public.account_deletion_requests (assigned_to, status);

comment on column public.account_deletion_requests.assigned_to is
  'The data_delete holder who claimed the case, or null while it waits.';
comment on column public.account_deletion_requests.verified_at is
  'When ownership was confirmed out of band. A completed case must have this set.';
comment on column public.account_deletion_requests.verification_method is
  'How ownership was confirmed: a reply from the account address, a secondary contact, or the requester signing in and deleting through Settings.';
comment on column public.account_deletion_requests.minimised_at is
  'When the address, reason and note were removed. Terminal cases are minimised immediately.';
comment on column public.account_deletion_requests.closed_by is
  'The data_delete holder who closed the case, or null when it expired automatically.';

-- The queue read. One row per open case, with the address the operator needs
-- to contact the requester. Only an authenticated caller holding data_delete
-- may read it, and the grant is on the function rather than the table.
create or replace function public.norfold_staff_deletion_queue()
returns table (
  id uuid,
  email text,
  status text,
  requested_at timestamptz,
  due_at timestamptz,
  assigned_to text,
  verified_at timestamptz,
  verification_method text,
  overdue boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  return query
    select r.id,
           r.email,
           r.status,
           r.requested_at,
           r.due_at,
           r.assigned_to,
           r.verified_at,
           r.verification_method,
           (r.due_at < now()) as overdue
      from public.account_deletion_requests r
     where r.status in ('PENDING', 'IN_PROGRESS')
     order by r.due_at asc, r.requested_at asc;
end;
$$;

revoke all on function public.norfold_staff_deletion_queue() from public, anon;
grant execute on function public.norfold_staff_deletion_queue() to authenticated;

comment on function public.norfold_staff_deletion_queue() is
  'Open public deletion requests for a data_delete holder: state, due age and the contact address. Contains personal data, so the function, not the table, is the grant.';

-- Claim: one holder takes the case. Claiming an unassigned case is the only
-- way to move it to IN_PROGRESS, and an already-claimed case cannot be stolen.
create or replace function public.norfold_staff_claim_deletion_request(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_assigned text;
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if v_actor is null then
    raise exception 'not authorised' using errcode = '42501';
  end if;

  select r.status, r.assigned_to into v_status, v_assigned
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status not in ('PENDING', 'IN_PROGRESS') then
    raise exception 'deletion request is closed' using errcode = '22023';
  end if;
  if v_assigned is not null and v_assigned <> v_actor then
    raise exception 'deletion request is already claimed' using errcode = '22023';
  end if;

  update public.account_deletion_requests
     set status = 'IN_PROGRESS',
         assigned_to = v_actor,
         assigned_at = coalesce(assigned_at, clock_timestamp()),
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_CLAIMED',
    'account_deletion_request',
    p_id::text,
    null,
    jsonb_build_object('status', v_status),
    jsonb_build_object('status', 'IN_PROGRESS', 'assigned_to', v_actor));
end;
$$;

revoke all on function public.norfold_staff_claim_deletion_request(uuid) from public, anon;
grant execute on function public.norfold_staff_claim_deletion_request(uuid) to authenticated;

-- Release: a stuck or reassigned case goes back to the queue. The audit keeps
-- who released it; the next holder claims it normally.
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
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;

  select r.status, r.assigned_to into v_status, v_assigned
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status not in ('PENDING', 'IN_PROGRESS') then
    raise exception 'deletion request is closed' using errcode = '22023';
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

-- Verification: the explicit second step. Only the holder who claimed the case
-- may record it, so a single actor cannot claim and verify in the same breath
-- without at least leaving two audited actions.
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
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if p_method is null
     or p_method not in ('ACCOUNT_EMAIL_REPLY', 'SECONDARY_CONTACT', 'SIGNED_IN_SELF_SERVICE') then
    raise exception 'invalid verification method' using errcode = '22023';
  end if;

  select r.status, r.assigned_to, r.verified_at
    into v_status, v_assigned, v_verified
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

  update public.account_deletion_requests
     set verified_at = clock_timestamp(),
         verification_method = p_method,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_VERIFIED',
    'account_deletion_request',
    p_id::text,
    null,
    jsonb_build_object('status', v_status, 'verified', false),
    jsonb_build_object('status', v_status, 'verified', true, 'method', p_method));
end;
$$;

revoke all on function public.norfold_staff_verify_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_verify_deletion_request(uuid, text) to authenticated;

-- Minimisation is the last write to a terminal row: the address, the reason
-- the person typed and the internal note are removed, while the state, method,
-- actor and timestamps stay for accountability.
create or replace function public.norfold_minimise_deletion_request(p_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
begin
  update public.account_deletion_requests
     set email = 'redacted-' || left(id::text, 8) || '@invalid.invalid',
         reason = null,
         resolution_note = null,
         minimised_at = coalesce(minimised_at, clock_timestamp()),
         updated_at = clock_timestamp()
   where id = p_id
     and status in ('COMPLETED', 'REJECTED');
end;
$$;

revoke all on function public.norfold_minimise_deletion_request(uuid)
  from public, anon, authenticated, service_role;

-- Completion: the case is closed only after verification. The purge itself is
-- the authenticated Edge Function's job; the note records what the operator
-- observed, and is minimised with the row.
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
  v_actor text := auth.uid()::text;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if p_note is not null and char_length(p_note) > 1000 then
    raise exception 'note is too long' using errcode = '22023';
  end if;

  select r.status, r.verified_at, r.verification_method
    into v_status, v_verified, v_method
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

  update public.account_deletion_requests
     set status = 'COMPLETED',
         resolved_at = clock_timestamp(),
         closed_by = v_actor,
         updated_at = clock_timestamp()
   where id = p_id;

  perform public.norfold_write_audit(
    'DELETION_REQUEST_COMPLETED',
    'account_deletion_request',
    p_id::text,
    nullif(btrim(coalesce(p_note, '')), ''),
    jsonb_build_object('status', v_status, 'method', v_method),
    jsonb_build_object('status', 'COMPLETED', 'method', v_method));
  perform public.norfold_minimise_deletion_request(p_id);
end;
$$;

revoke all on function public.norfold_staff_complete_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_complete_deletion_request(uuid, text) to authenticated;

-- Rejection: a request that cannot be verified, or that does not belong to the
-- named account, is closed without deletion. The reason is audited; the row is
-- minimised like any other terminal case.
create or replace function public.norfold_staff_reject_deletion_request(p_id uuid, p_reason text default null)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_status text;
  v_actor text := auth.uid()::text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  if v_reason is not null and char_length(v_reason) > 1000 then
    raise exception 'reason is too long' using errcode = '22023';
  end if;

  select r.status into v_status
    from public.account_deletion_requests r
   where r.id = p_id
   for update;
  if v_status is null then
    raise exception 'deletion request not found' using errcode = '22023';
  end if;
  if v_status not in ('PENDING', 'IN_PROGRESS') then
    raise exception 'deletion request is closed' using errcode = '22023';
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
    v_reason,
    jsonb_build_object('status', v_status),
    jsonb_build_object('status', 'REJECTED'));
  perform public.norfold_minimise_deletion_request(p_id);
end;
$$;

revoke all on function public.norfold_staff_reject_deletion_request(uuid, text) from public, anon;
grant execute on function public.norfold_staff_reject_deletion_request(uuid, text) to authenticated;

-- Expiry and pruning run from the operator's scheduled check, not from a
-- client. Both are idempotent and bounded by their arguments.
create or replace function public.norfold_staff_expire_deletion_requests(p_max_age_days integer default 90)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_row record;
  v_count integer := 0;
begin
  if p_max_age_days is null or p_max_age_days < 1 then
    raise exception 'invalid expiry age' using errcode = '22023';
  end if;

  for v_row in
    select r.id
      from public.account_deletion_requests r
     where r.status in ('PENDING', 'IN_PROGRESS')
       and r.verified_at is null
       and r.requested_at < clock_timestamp() - make_interval(days => p_max_age_days)
     for update
  loop
    update public.account_deletion_requests
       set status = 'REJECTED',
           resolved_at = clock_timestamp(),
           resolution_note = null,
           updated_at = clock_timestamp()
     where id = v_row.id;

    perform public.norfold_write_audit(
      'DELETION_REQUEST_EXPIRED',
      'account_deletion_request',
      v_row.id::text,
      'expired without verification',
      jsonb_build_object('status', 'OPEN'),
      jsonb_build_object('status', 'REJECTED', 'reason', 'expired without verification'));
    perform public.norfold_minimise_deletion_request(v_row.id);
    v_count := v_count + 1;
  end loop;

  return v_count;
end;
$$;

revoke all on function public.norfold_staff_expire_deletion_requests(integer) from public, anon, authenticated;
grant execute on function public.norfold_staff_expire_deletion_requests(integer) to service_role;

create or replace function public.norfold_staff_prune_deletion_requests(p_retention_days integer default 365)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_count integer;
begin
  if p_retention_days is null or p_retention_days < 30 then
    raise exception 'invalid retention age' using errcode = '22023';
  end if;

  delete from public.account_deletion_requests
   where status in ('COMPLETED', 'REJECTED')
     and resolved_at is not null
     and resolved_at < clock_timestamp() - make_interval(days => p_retention_days);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.norfold_staff_prune_deletion_requests(integer) from public, anon, authenticated;
grant execute on function public.norfold_staff_prune_deletion_requests(integer) to service_role;

comment on function public.norfold_staff_expire_deletion_requests(integer) is
  'Closes open unverified deletion requests older than the argument, minimises them and audits each one. service_role only; the scheduled operator check calls it.';
comment on function public.norfold_staff_prune_deletion_requests(integer) is
  'Deletes terminal deletion-request rows after the retention window. The admin audit rows carry no content and are kept. service_role only.';

commit;
