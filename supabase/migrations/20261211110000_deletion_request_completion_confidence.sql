-- Deletion request completion: the confidence read the hosted text lacks.
--
-- WHY THIS FILE EXISTS. `20261211100000` reached the hosted project before its
-- last commit added `norfold_staff_complete_deletion_request`, and an applied
-- version cannot be changed, so the correction ships as this new version. The
-- hosted ledger row for `20261211100000` records 11 statements and no such
-- function, which is what this file supplies.
--
-- What the live database still did without it: completion closed a verified case
-- without reading `purge_storage_uncertain` or `purge_sweep_inflight`. The body it
-- replaces left `purge_sweep_inflight` true on a case whose sweep never settled,
-- left `purge_storage_uncertain` false, and wrote an audit row carrying neither
-- the count nor the confidence. So a sweep that died mid-way read as settled in
-- the case row and as unmentioned in the audit row. This is the same B03 defect
-- the purge functions no longer have; completion was the remaining lane.
--
-- Idempotent: `create or replace` over the definition `20261210050000` created,
-- with the confidence handling the pending file had. Grants are restated so the
-- signature keeps its holder-only access.
begin;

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
