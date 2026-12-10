-- Engine proof for 20261211000000_deletion_purge_receipt_integrity.sql
-- (10 December re-audit, B03 and B04).
--
-- Runs on the full chain in a disposable PostgreSQL and rolls back: no fence,
-- request, audit row or account fixture survives. This is the SQL path only. It
-- does NOT prove the `staff-delete-account` Edge Function (its Deno tests do)
-- and it is NOT hosted acceptance.
--
-- What it measures, per finding:
--   B04  the storage count is written by the service lane, which refuses a user
--        JWT and refuses a case whose account it was not given; a count the
--        holder lane records is kept but marked unverified, so it can never be
--        presented as a verified total.
--   B03  a sweep opened and never settled is reported as a lower bound by the
--        receipt read and again by finish; a lower total cannot shrink the
--        count and raises the sticky marker; the marker never clears, and the
--        completion audit row carries it.

begin;

-- A lock wait must fail loudly instead of hanging the gate.
set local lock_timeout = '15s';

create function pg_temp.rp_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'PURGE RECEIPT INTEGRITY FAILED: %', label;
  end if;
end $$;

create function pg_temp.rp_act_as(p_uid text, p_role text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
  perform set_config('request.jwt.claim.role', p_role, true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_uid, 'role', p_role)::text,
    true);
end $$;

-- ---------------------------------------------------------------------------
-- Fixtures. One admin to drive the case, and two targets: one for the count
-- path, one for the abandoned-sweep path.
-- ---------------------------------------------------------------------------
insert into public.users (id, username, email, phone, email_verified, created_at, updated_at) values
  ('00000000-0000-4000-9b08-000000000031', 'rp_admin',  'rp_admin@example.invalid',  '+8801991800031', 1, now(), now()),
  ('00000000-0000-4000-9b08-000000000041', 'rp_count',  'rp_count@example.invalid',  '+8801991800041', 1, now(), now()),
  ('00000000-0000-4000-9b08-000000000042', 'rp_abandon','rp_abandon@example.invalid','+8801991800042', 1, now(), now());

insert into public.user_roles (user_id, role, granted_by, granted_at) values
  ('00000000-0000-4000-9b08-000000000031', 'ADMIN', null, '2026-12-11T00:00:00Z');

insert into auth.users (id, email, created_at, updated_at) values
  ('00000000-0000-4000-9b08-000000000031', 'rp_admin@example.invalid', now(), now()),
  ('00000000-0000-4000-9b08-000000000041', 'rp_count@example.invalid', now(), now()),
  ('00000000-0000-4000-9b08-000000000042', 'rp_abandon@example.invalid', now(), now());

-- 1. Catalogue: the lanes have the grants the design needs, and the two new
--    columns are present with the shape finish and the receipt read rely on.
select 'R1 the worker count lane is service-only; the holder lanes stay authenticated' as probe
where has_function_privilege('service_role', 'public.norfold_worker_record_purge_progress(uuid,text,integer,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_worker_record_purge_progress(uuid,text,integer,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_worker_record_purge_progress(uuid,text,integer,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_purge_receipt(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_purge_receipt(uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_record_purge_progress(uuid,integer,boolean,boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_record_purge_progress(uuid,integer,boolean,boolean)', 'EXECUTE');

select 'R2 both receipt columns are NOT NULL booleans defaulting to false' as probe
where (
  select count(*) from information_schema.columns c
   where c.table_schema = 'public' and c.table_name = 'account_deletion_requests'
     and c.column_name in ('purge_storage_uncertain', 'purge_sweep_inflight')
     and c.data_type = 'boolean' and c.is_nullable = 'NO' and c.column_default = 'false'
) = 2;

-- 2. B03/B04 on the count path.
do $$
declare
  v_id uuid;
  v_uid text;
  v_result jsonb;
  v_receipt jsonb;
  v_message text;
  v_uncertain boolean;
  v_inflight boolean;
  v_storage integer;
begin
  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  perform public.norfold_file_account_deletion_request('rp_count@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'rp_count@example.invalid' and r.status = 'PENDING';
  perform pg_temp.rp_assert(v_id is not null, 'the fixture request was not created');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  v_result := public.norfold_staff_begin_deletion_purge(v_id);
  perform pg_temp.rp_assert((v_result ->> 'status') = 'admitted', 'the fixture purge did not start');
  v_uid := v_result ->> 'uid';
  perform pg_temp.rp_assert(v_uid = '00000000-0000-4000-9b08-000000000041',
    'the purge resolved the wrong account');

  select r.purge_storage_removed, r.purge_storage_uncertain, r.purge_sweep_inflight
    into v_storage, v_uncertain, v_inflight
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.rp_assert(v_storage = 0 and not v_uncertain and not v_inflight,
    'a fresh case did not start exact and settled');

  -- Opening a sweep proves nothing about the count, and while it is open the
  -- receipt read must describe the count as a lower bound.
  perform pg_temp.rp_act_as(null, 'service_role');
  v_result := public.norfold_worker_record_purge_progress(v_id, v_uid, 0, 'start');
  perform pg_temp.rp_assert((v_result ->> 'sweep_inflight')::boolean, 'opening a sweep did not mark it in flight');
  perform pg_temp.rp_assert((v_result ->> 'storage_removed')::integer = 0,
    'opening a sweep moved the count');
  perform pg_temp.rp_assert(not (v_result ->> 'storage_uncertain')::boolean,
    'opening a sweep was reported as a lost count');

  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  v_receipt := public.norfold_staff_purge_receipt(v_id);
  perform pg_temp.rp_assert((v_receipt ->> 'storage_uncertain')::boolean,
    'the receipt read called an in-flight sweep exact');

  -- A side-acting holder cannot write the count. This is asserted by the
  -- executed guard, not only by the grant: the replay runs as the owner.
  begin
    perform public.norfold_worker_record_purge_progress(v_id, v_uid, 3, 'settle');
    raise exception 'a user JWT reached the worker count lane';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.rp_assert(v_message = 'not authorised',
    'the worker lane refusal was not the role check');

  -- The worker lane refuses a case and account that do not match.
  perform pg_temp.rp_act_as(null, 'service_role');
  begin
    perform public.norfold_worker_record_purge_progress(v_id, '00000000-0000-4000-9b08-000000000099', 3, 'settle');
    raise exception 'the worker lane moved a count for another account';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.rp_assert(v_message = 'purge progress is for a different account',
    'the mismatched account refusal was not the account check');

  -- Settling records the cumulative total and clears the in-flight marker.
  v_result := public.norfold_worker_record_purge_progress(v_id, v_uid, 4, 'settle');
  perform pg_temp.rp_assert((v_result ->> 'storage_removed')::integer = 4,
    'the settled count was not recorded');
  perform pg_temp.rp_assert(not (v_result ->> 'sweep_inflight')::boolean,
    'settling a sweep left it in flight');
  perform pg_temp.rp_assert(not (v_result ->> 'storage_uncertain')::boolean,
    'a clean settle was reported as uncertain');

  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  v_receipt := public.norfold_staff_purge_receipt(v_id);
  perform pg_temp.rp_assert(not (v_receipt ->> 'storage_uncertain')::boolean,
    'the receipt read called a settled sweep uncertain');
  perform pg_temp.rp_assert((v_receipt ->> 'storage_removed')::integer = 4,
    'the receipt read lost the settled count');

  -- A retry that lists empty prefixes re-sends a lower total. It cannot shrink
  -- the receipt, and the doubt it proves is recorded permanently.
  perform pg_temp.rp_act_as(null, 'service_role');
  v_result := public.norfold_worker_record_purge_progress(v_id, v_uid, 2, 'settle');
  perform pg_temp.rp_assert((v_result ->> 'storage_removed')::integer = 4,
    'a lower cumulative total shrank the removal count');
  perform pg_temp.rp_assert((v_result ->> 'storage_uncertain')::boolean,
    'a lower cumulative total was absorbed silently');

  -- The marker is sticky: a later, higher total does not clear it.
  v_result := public.norfold_worker_record_purge_progress(v_id, v_uid, 9, 'settle');
  perform pg_temp.rp_assert((v_result ->> 'storage_removed')::integer = 9,
    'a higher cumulative total was not recorded');
  perform pg_temp.rp_assert((v_result ->> 'storage_uncertain')::boolean,
    'a higher total cleared the uncertainty marker');

  -- B04: a count the holder lane writes is kept for an older worker, and is
  -- always marked unverified.
  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  v_result := public.norfold_staff_record_purge_progress(v_id, 12);
  perform pg_temp.rp_assert((v_result ->> 'storage_count_unverified')::boolean,
    'the holder lane presented its count as verified');
  perform pg_temp.rp_assert((v_result ->> 'storage_uncertain')::boolean,
    'the holder lane did not mark its count uncertain');
  select r.purge_storage_removed into v_storage
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.rp_assert(v_storage = 12, 'the holder count was not kept for an older worker');

  -- Stage flags are still derived from the tables, never from the caller.
  perform pg_temp.rp_assert(not (v_result ->> 'profile_deleted')::boolean,
    'a claimed profile flag was trusted while the row existed');
end $$;

-- 3. B03 on the abandoned-sweep path: a case whose sweep never settled is
--    uncertain before anyone raises the sticky marker, and finish says so in
--    its response and in the audit row.
do $$
declare
  v_id uuid;
  v_uid text;
  v_result jsonb;
  v_receipt jsonb;
  v_new_state jsonb;
  v_uncertain boolean;
  v_inflight boolean;
begin
  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  perform public.norfold_file_account_deletion_request('rp_abandon@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'rp_abandon@example.invalid' and r.status = 'PENDING';
  perform pg_temp.rp_assert(v_id is not null, 'the abandon fixture request was not created');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  v_result := public.norfold_staff_begin_deletion_purge(v_id);
  perform pg_temp.rp_assert((v_result ->> 'status') = 'admitted', 'the abandon purge did not start');
  v_uid := v_result ->> 'uid';

  -- First sweep opens and the invocation dies: nothing settles it.
  perform pg_temp.rp_act_as(null, 'service_role');
  perform public.norfold_worker_record_purge_progress(v_id, v_uid, 0, 'start');
  select r.purge_storage_uncertain, r.purge_sweep_inflight into v_uncertain, v_inflight
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.rp_assert(not v_uncertain and v_inflight,
    'an abandoned sweep was not left in flight');

  -- The receipt read already describes the count as a lower bound.
  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  v_receipt := public.norfold_staff_purge_receipt(v_id);
  perform pg_temp.rp_assert((v_receipt ->> 'storage_uncertain')::boolean,
    'the receipt read called an abandoned sweep exact');

  -- The retry opens a sweep again and finds the abandoned one, so the doubt is
  -- recorded durably rather than only in the abandoned run's own answer.
  perform pg_temp.rp_act_as(null, 'service_role');
  perform public.norfold_worker_record_purge_progress(v_id, v_uid, 0, 'start');
  select r.purge_storage_uncertain into v_uncertain
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.rp_assert(v_uncertain,
    'a retry over an abandoned sweep did not raise the durable marker');

  -- The account is gone, so the case can be closed.
  delete from public.users where id = v_uid;
  delete from auth.users where id = v_uid::uuid;

  perform pg_temp.rp_act_as('00000000-0000-4000-9b08-000000000031', 'authenticated');
  v_result := public.norfold_staff_finish_deletion_purge(v_id, 0);
  perform pg_temp.rp_assert((v_result ->> 'status') = 'completed', 'the case did not close');
  perform pg_temp.rp_assert((v_result ->> 'storage_uncertain')::boolean,
    'finish dropped the uncertainty marker');

  select r.purge_storage_uncertain, r.purge_sweep_inflight into v_uncertain, v_inflight
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.rp_assert(v_uncertain and not v_inflight,
    'the closed case kept an in-flight sweep or lost its marker');

  select a.new_state into v_new_state from public.admin_audit_log a
   where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_COMPLETED';
  perform pg_temp.rp_assert(v_new_state is not null, 'the completion audit row was not written');
  perform pg_temp.rp_assert((v_new_state ->> 'storage_uncertain')::boolean,
    'the audit row presented a lower bound as an exact count');

  -- The replay of a lost finish answer reports the same confidence.
  v_result := public.norfold_staff_finish_deletion_purge(v_id, 0);
  perform pg_temp.rp_assert((v_result ->> 'status') = 'completed', 'the finish replay did not answer success');
  perform pg_temp.rp_assert((v_result ->> 'storage_uncertain')::boolean,
    'the finish replay reported more confidence than the first attempt');

  -- A closed case refuses further progress.
  perform pg_temp.rp_act_as(null, 'service_role');
  begin
    perform public.norfold_worker_record_purge_progress(v_id, v_uid, 1, 'settle');
    raise exception 'a closed case accepted progress';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
  end;
end $$;

select 'deletion purge receipt integrity: probes passed' as result;

rollback;
