-- Operating workflow for public account-deletion requests (NF-FRESH-009). Runs
-- on the full chain in a disposable local PostgreSQL and rolls back, so no
-- request, audit row or backdated timestamp survives. This is engine proof for
-- the SQL path only: NOT a hosted acceptance run, NOT the Edge Function's
-- purge, and NOT a claim that a staffed queue is being watched.
--
-- The gaps it locks down: a request could not be claimed, ownership could not
-- be recorded, a resolved row kept the address and the typed reason forever,
-- and nothing closed a request that was never verified.
begin;

create function pg_temp.fb_flow_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'DELETION WORKFLOW FAILED: %', label;
  end if;
end $$;

create function pg_temp.fb_flow_act_as(p_uid text, p_role text) returns void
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
  ('00000000-0000-4000-9a07-000000000001', 'flow_admin', 'flow_admin@example.invalid', '+8801990700001', 1, now(), now()),
  ('00000000-0000-4000-9a07-000000000002', 'flow_admin2', 'flow_admin2@example.invalid', '+8801990700002', 1, now(), now()),
  ('00000000-0000-4000-9a07-000000000003', 'flow_plain', 'flow_plain@example.invalid', '+8801990700003', 1, now(), now());

insert into public.user_roles (user_id, role, granted_by, granted_at) values
  ('00000000-0000-4000-9a07-000000000001', 'ADMIN', '00000000-0000-4000-9a07-000000000001', '2026-12-07T00:00:00.000Z'),
  ('00000000-0000-4000-9a07-000000000002', 'ADMIN', '00000000-0000-4000-9a07-000000000001', '2026-12-07T00:00:00.000Z')
on conflict do nothing;

-- 1. Catalog: the queue and the state changes are authenticated-only, the
--    scheduled expiry/prune are service_role-only, and the table stays private.
select 'A1 the workflow grants are narrow' as probe
where has_function_privilege('authenticated', 'public.norfold_staff_deletion_queue()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_deletion_queue()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_claim_deletion_request(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_claim_deletion_request(uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_verify_deletion_request(uuid,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_complete_deletion_request(uuid,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_reject_deletion_request(uuid,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_release_deletion_request(uuid)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.norfold_staff_expire_deletion_requests(integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_staff_expire_deletion_requests(integer)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.norfold_staff_prune_deletion_requests(integer)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_staff_prune_deletion_requests(integer)', 'EXECUTE')
  and not has_function_privilege('service_role', 'public.norfold_minimise_deletion_request(uuid)', 'EXECUTE')
  and not has_table_privilege('authenticated', 'public.account_deletion_requests', 'SELECT')
  and not has_table_privilege('authenticated', 'public.admin_audit_log', 'SELECT')
  and not exists (
    select 1 from information_schema.columns c
     where c.table_schema = 'public'
       and c.table_name = 'account_deletion_requests'
       and c.column_name = 'password'
  );

-- 2. Behaviour: a plain account cannot read the queue, a holder cannot close a
--    case before verifying it, only the claimant verifies, and completion
--    minimises the address and the typed reason.
do $$
declare
  v_id uuid;
  v_row record;
  v_assigned text;
  v_status text;
  v_email text;
  v_reason text;
  v_note text;
  v_verified timestamptz;
  v_method text;
  v_reason text;
  v_minimised timestamptz;
  v_resolved timestamptz;
begin
  perform public.norfold_file_account_deletion_request(
    'flow-person@example.invalid', 'lost my phone and cannot sign in');
  select r.id into v_id
    from public.account_deletion_requests r
   where r.email_key = 'flow-person@example.invalid'
     and r.status = 'PENDING'
   order by r.requested_at desc
   limit 1;
  perform pg_temp.fb_flow_assert(v_id is not null, 'the public seam filed no request');

  -- A plain authenticated account cannot read the queue or change the case.
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000003', 'authenticated');
  begin
    perform * from public.norfold_staff_deletion_queue();
    raise exception 'a plain account read the deletion queue';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
  end;
  begin
    perform public.norfold_staff_claim_deletion_request(v_id);
    raise exception 'a plain account claimed a deletion request';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
  end;

  -- The holder reads the address and the due date, and cannot complete before
  -- ownership is verified.
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000001', 'authenticated');
  select * into v_row from public.norfold_staff_deletion_queue() q where q.id = v_id;
  perform pg_temp.fb_flow_assert(v_row.email = 'flow-person@example.invalid', 'the queue lost the contact address');
  perform pg_temp.fb_flow_assert(v_row.status = 'PENDING', 'the queue lost the state');
  perform pg_temp.fb_flow_assert(v_row.overdue = false, 'a fresh request is already overdue');
  begin
    perform public.norfold_staff_complete_deletion_request(v_id, 'closed too early');
    raise exception 'a request was completed without verification';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
  end;

  perform public.norfold_staff_claim_deletion_request(v_id);
  select r.status, r.assigned_to into v_status, v_assigned
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.fb_flow_assert(v_status = 'IN_PROGRESS', 'claiming did not move the case');
  perform pg_temp.fb_flow_assert(v_assigned = '00000000-0000-4000-9a07-000000000001', 'claiming lost the holder');

  -- A second holder can neither steal the case nor verify it.
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000002', 'authenticated');
  begin
    perform public.norfold_staff_claim_deletion_request(v_id);
    raise exception 'another holder stole a claimed request';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
  end;
  begin
    perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
    raise exception 'a non-holder verified the request';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
  end;

  -- The holder verifies, then completes. The requester's address and typed
  -- reason are gone; the state, method and timestamps remain.
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000001', 'authenticated');
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  select r.verified_at, r.verification_method into v_verified, v_method
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.fb_flow_assert(v_verified is not null, 'verification left no timestamp');
  perform pg_temp.fb_flow_assert(v_method = 'ACCOUNT_EMAIL_REPLY', 'verification lost the method');

  perform public.norfold_staff_complete_deletion_request(
    v_id, 'reply from the account address; deletion confirmed');
  select r.status, r.email, r.reason, r.resolution_note, r.minimised_at, r.resolved_at
    into v_status, v_email, v_reason, v_note, v_minimised, v_resolved
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.fb_flow_assert(v_status = 'COMPLETED', 'completion did not close the case');
  perform pg_temp.fb_flow_assert(v_minimised is not null, 'the terminal row was not minimised');
  perform pg_temp.fb_flow_assert(v_resolved is not null, 'the terminal row has no resolution time');
  perform pg_temp.fb_flow_assert(v_reason is null, 'the typed reason survived minimisation');
  perform pg_temp.fb_flow_assert(v_note is null, 'the internal note survived minimisation');
  perform pg_temp.fb_flow_assert(
    v_email = 'redacted-' || left(v_id::text, 8) || '@invalid.invalid',
    'the completed row kept the address');

  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_CLAIMED') >= 1,
    'the claim left no audit row');
  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_VERIFIED') >= 1,
    'the verification left no audit row');
  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_COMPLETED') >= 1,
    'the completion left no audit row');
  perform pg_temp.fb_flow_assert(
    not exists (
      select 1 from public.admin_audit_log a
       where a.target_id = v_id::text
         and (coalesce(a.reason, '') like '%flow-person%'
              or a.previous_state::text like '%flow-person%'
              or a.new_state::text like '%flow-person%'
              or a.previous_state::text like '%lost my phone%'
              or a.new_state::text like '%lost my phone%')),
    'the requester address or typed reason reached the audit log');
end $$;

-- 3. Behaviour: release returns a case to the queue, rejection closes without
--    deletion, and both leave an audit row.
do $$
declare
  v_id uuid;
  v_status text;
  v_assigned text;
begin
  perform public.norfold_file_account_deletion_request('flow-reject@example.invalid', 'please delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'flow-reject@example.invalid' and r.status = 'PENDING'
   order by r.requested_at desc limit 1;
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_release_deletion_request(v_id);
  select r.status, r.assigned_to into v_status, v_assigned
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.fb_flow_assert(v_status = 'PENDING', 'release did not return the case');
  perform pg_temp.fb_flow_assert(v_assigned is null, 'release kept the holder');

  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'SIGNED_IN_SELF_SERVICE');
  perform public.norfold_staff_reject_deletion_request(v_id, 'address does not match an account');
  select r.status into v_status from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.fb_flow_assert(v_status = 'REJECTED', 'rejection did not close the case');
  perform pg_temp.fb_flow_assert(
    (select r.email from public.account_deletion_requests r where r.id = v_id)
      = 'redacted-' || left(v_id::text, 8) || '@invalid.invalid',
    'the rejected row kept the address');
  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_RELEASED') >= 1,
    'the release left no audit row');
  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_REJECTED') >= 1,
    'the rejection left no audit row');
end $$;

-- 4. Behaviour: an unverified open case expires, a verified one does not, and
--    the expired row is minimised. The scheduled reader is service_role only.
do $$
declare
  v_old uuid;
  v_verified uuid;
  v_expired integer;
  v_status text;
begin
  perform public.norfold_file_account_deletion_request('flow-expire@example.invalid', 'old request');
  select r.id into v_old from public.account_deletion_requests r
   where r.email_key = 'flow-expire@example.invalid' and r.status = 'PENDING'
   order by r.requested_at desc limit 1;

  perform public.norfold_file_account_deletion_request('flow-verified@example.invalid', 'verified request');
  select r.id into v_verified from public.account_deletion_requests r
   where r.email_key = 'flow-verified@example.invalid' and r.status = 'PENDING'
   order by r.requested_at desc limit 1;

  update public.account_deletion_requests
     set requested_at = now() - interval '91 days'
   where id in (v_old, v_verified);
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_verified);
  perform public.norfold_staff_verify_deletion_request(v_verified, 'SECONDARY_CONTACT');

  perform pg_temp.fb_flow_act_as('', 'service_role');
  v_expired := public.norfold_staff_expire_deletion_requests(90);
  perform pg_temp.fb_flow_assert(v_expired >= 1, 'the expiry pass closed nothing');

  select r.status into v_status from public.account_deletion_requests r where r.id = v_old;
  perform pg_temp.fb_flow_assert(v_status = 'REJECTED', 'the old unverified case stayed open');
  perform pg_temp.fb_flow_assert(
    (select r.email from public.account_deletion_requests r where r.id = v_old)
      = 'redacted-' || left(v_old::text, 8) || '@invalid.invalid',
    'the expired row kept the address');
  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_old::text and a.action = 'DELETION_REQUEST_EXPIRED') >= 1,
    'the expiry left no audit row');
  perform pg_temp.fb_flow_assert(
    (select r.status from public.account_deletion_requests r where r.id = v_verified) = 'IN_PROGRESS',
    'a verified case expired');
end $$;

-- 5. Behaviour: pruning removes a terminal row after the retention window and
--    keeps the content-free audit trail.
do $$
declare
  v_id uuid;
  v_pruned integer;
begin
  perform public.norfold_file_account_deletion_request('flow-prune@example.invalid', 'prune me');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'flow-prune@example.invalid' and r.status = 'PENDING'
   order by r.requested_at desc limit 1;
  perform pg_temp.fb_flow_act_as('00000000-0000-4000-9a07-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  perform public.norfold_staff_complete_deletion_request(v_id, 'deleted from Settings');
  update public.account_deletion_requests
     set resolved_at = now() - interval '400 days'
   where id = v_id;

  perform pg_temp.fb_flow_act_as('', 'service_role');
  v_pruned := public.norfold_staff_prune_deletion_requests(365);
  perform pg_temp.fb_flow_assert(v_pruned >= 1, 'the prune removed nothing');
  perform pg_temp.fb_flow_assert(
    not exists (select 1 from public.account_deletion_requests r where r.id = v_id),
    'the terminal row survived the retention window');
  perform pg_temp.fb_flow_assert(
    (select count(*) from public.admin_audit_log a where a.target_id = v_id::text) >= 1,
    'the audit trail was removed with the row');
end $$;

rollback;
