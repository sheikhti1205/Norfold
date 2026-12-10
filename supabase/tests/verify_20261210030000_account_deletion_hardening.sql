-- Engine proof for 20261210030000_account_deletion_hardening.sql (10 December
-- audit: A01, A02, A03, A09).
--
-- Runs on the full chain in a disposable PostgreSQL and rolls back: no fence,
-- request, audit row or account fixture survives. This is the SQL path only. It
-- does NOT prove the `staff-delete-account` Edge Function (its own tests do) and
-- it is NOT hosted acceptance.
--
-- What it measures, per finding:
--   A03  the owner mapping and the fail-closed list cover all six namespaces,
--        and a fenced account cannot write into ANY of the five buckets.
--   A02  `norfold_account_deletion_pending()` is caller-scoped, and the
--        profile-insert trigger refuses to recreate a row for a fenced
--        account even when the client never asks.
--   A01  a claimed, verified request can be purged by its holder; begin is
--        idempotent and keeps one admission; completion requires both the
--        profile row and the Auth identity to be absent; receipts are durable.
--   A09  completion and rejection write fixed codes and no operator free text,
--        and the terminal row is minimised in the same transaction.
--   B01  a verification whose bound account is missing or has moved can be
--        revoked by the holder and redone on the same case, but never after an
--        admitted purge.

begin;

-- A lock wait must fail loudly instead of hanging the gate.
set local lock_timeout = '15s';

create function pg_temp.hp_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'ACCOUNT DELETION HARDENING FAILED: %', label;
  end if;
end $$;

create function pg_temp.hp_act_as(p_uid text, p_role text) returns void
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
-- Fixtures. Inserted before any fence exists, so the new profile-insert guard
-- is exercised in its passing direction too.
-- ---------------------------------------------------------------------------
insert into public.users (id, username, email, phone, email_verified, created_at, updated_at) values
  ('00000000-0000-4000-9a08-000000000001', 'hp_admin',    'hp_admin@example.invalid',    '+8801990800001', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000002', 'hp_plain',    'hp_plain@example.invalid',    '+8801990800002', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000003', 'hp_admin2',   'hp_admin2@example.invalid',   '+8801990800003', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000010', 'hp_target',   'hp_target@example.invalid',   '+8801990800010', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000011', 'hp_store',    'hp_store@example.invalid',    '+8801990800011', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000013', 'hp_complete', 'hp_complete@example.invalid', '+8801990800013', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000014', 'hp_last',     'hp_last@example.invalid',     '+8801990800014', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000019', 'hp_stage',    'hp_stage@example.invalid',    '+8801990800019', 1, now(), now()),
  ('00000000-0000-4000-9a08-000000000020', 'hp_race',     'hp_race@example.invalid',     '+8801990800020', 1, now(), now());

insert into public.user_roles (user_id, role, granted_by, granted_at) values
  ('00000000-0000-4000-9a08-000000000001', 'ADMIN', null, '2026-12-10T00:00:00Z'),
  ('00000000-0000-4000-9a08-000000000003', 'ADMIN', '00000000-0000-4000-9a08-000000000001', '2026-12-10T00:00:00Z'),
  ('00000000-0000-4000-9a08-000000000010', 'MODERATOR', '00000000-0000-4000-9a08-000000000001', '2026-12-10T00:00:00Z');

insert into auth.users (id, email, created_at, updated_at) values
  ('00000000-0000-4000-9a08-000000000001', 'hp_admin@example.invalid', now(), now()),
  ('00000000-0000-4000-9a08-000000000010', 'hp_target@example.invalid', now(), now()),
  ('00000000-0000-4000-9a08-000000000012', 'hp_orphan@example.invalid', now(), now()),
  ('00000000-0000-4000-9a08-000000000013', 'hp_complete@example.invalid', now(), now()),
  ('00000000-0000-4000-9a08-000000000014', 'hp_last@example.invalid', now(), now()),
  ('00000000-0000-4000-9a08-000000000019', 'hp_stage@example.invalid', now(), now()),
  ('00000000-0000-4000-9a08-000000000020', 'hp_race@example.invalid', now(), now());

-- 1. Catalogue: the new/rewritten objects exist with the right shape and no
--    client grants.
select 'H1 the pending reader is a definer, authenticated-only' as probe
where exists (
  select 1 from pg_proc p
   join pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'public' and p.proname = 'norfold_account_deletion_pending'
     and p.prosecdef
     and coalesce(array_to_string(p.proconfig, ','), '') like '%search_path=public, pg_temp%'
)
and has_function_privilege('authenticated', 'public.norfold_account_deletion_pending()', 'EXECUTE')
and not has_function_privilege('anon', 'public.norfold_account_deletion_pending()', 'EXECUTE');

select 'H2 the profile-insert guard is a BEFORE INSERT trigger with no client grant' as probe
where exists (
  select 1 from pg_trigger t
   join pg_class c on c.oid = t.tgrelid
   join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relname = 'users'
     and t.tgname = 'norfold_guard_profile_insert'
     and not t.tgisinternal
     and (t.tgtype & 4) = 4              -- INSERT
     and (t.tgtype & 2) = 2              -- BEFORE
)
and not has_function_privilege('authenticated', 'public.norfold_guard_profile_insert()', 'EXECUTE')
and not has_function_privilege('anon', 'public.norfold_guard_profile_insert()', 'EXECUTE')
and not has_function_privilege('authenticated', 'public.norfold_storage_account(text,text)', 'EXECUTE')
and not has_function_privilege('authenticated', 'public.norfold_guard_storage_account_write()', 'EXECUTE');

select 'H3 the staff purge RPCs are authenticated-only; admission stays service_role' as probe
where has_function_privilege('authenticated', 'public.norfold_staff_begin_deletion_purge(uuid)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_begin_deletion_purge(uuid)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_finish_deletion_purge(uuid,integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_finish_deletion_purge(uuid,integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_record_purge_progress(uuid,integer,boolean,boolean)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_record_purge_progress(uuid,integer,boolean,boolean)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_complete_deletion_request(uuid,text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_begin_account_deletion(text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_begin_account_deletion(text)', 'EXECUTE')
  and has_function_privilege('service_role', 'public.norfold_begin_account_deletion(text)', 'EXECUTE');

-- 2. A03: the owner mapping resolves all six namespaces and rejects a bare key.
select 'H4 the owner mapping covers all six namespaces' as probe
where public.norfold_storage_account('norfold-images', 'hp-uid/a.jpg') = 'hp-uid'
  and public.norfold_storage_account('norfold-images', 'avatars/hp-uid/a.jpg') = 'hp-uid'
  and public.norfold_storage_account('norfold-comment-media', 'hp-uid/a.jpg') = 'hp-uid'
  and public.norfold_storage_account('norfold-report-media', 'hp-uid/a.jpg') = 'hp-uid'
  and public.norfold_storage_account('norfold-chat-files', 'files/hp-uid/a.jpg') = 'hp-uid'
  and public.norfold_storage_account('norfold-feedback-attachments', 'hp-uid/a.jpg') = 'hp-uid'
  and public.norfold_storage_account('norfold-images', 'bare.jpg') is null
  and public.norfold_storage_account('norfold-images', 'avatars') is null
  and public.norfold_storage_account('norfold-comment-media', 'bare.jpg') is null
  and public.norfold_storage_account('norfold-report-media', 'bare.jpg') is null
  and public.norfold_storage_account('norfold-chat-files', 'files/bare.jpg') is null
  and public.norfold_storage_account('norfold-chat-files', 'hp-uid/a.jpg') is null
  and public.norfold_storage_account('norfold-feedback-attachments', 'bare.jpg') is null
  and public.norfold_storage_account('norfold-chat-media', 'hp-uid/a.jpg') is null;

select 'H5 the fail-closed list names every swept bucket' as probe
where (
  select count(*)
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    cross join unnest(array[
      'norfold-images', 'norfold-comment-media', 'norfold-report-media',
      'norfold-chat-files', 'norfold-feedback-attachments'
    ]) as b(bucket)
   where n.nspname = 'public'
     and p.proname = 'norfold_guard_storage_account_write'
     and position(b.bucket in pg_get_functiondef(p.oid)) > 0
) = 5;

-- 3. A02: pending is caller-scoped, and the insert guard refuses to recreate a
--    deleted profile for a fenced account.
do $$
declare
  v_pending boolean;
  v_message text;
begin
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000011', 'authenticated');
  select public.norfold_account_deletion_pending() into v_pending;
  perform pg_temp.hp_assert(v_pending is false, 'an unfenced account reads as deletion-pending');

  perform public.norfold_begin_account_deletion('00000000-0000-4000-9a08-000000000011');
  select public.norfold_account_deletion_pending() into v_pending;
  perform pg_temp.hp_assert(v_pending is true, 'a fenced account does not read as deletion-pending');

  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000002', 'authenticated');
  select public.norfold_account_deletion_pending() into v_pending;
  perform pg_temp.hp_assert(v_pending is false, 'another account inherits the fence answer');

  perform pg_temp.hp_act_as('', 'anon');
  select public.norfold_account_deletion_pending() into v_pending;
  perform pg_temp.hp_assert(v_pending is false, 'an unauthenticated caller gets a pending answer');

  -- The profile row is gone (the fence stands in for it), and a writer that
  -- ignores the pending state still cannot recreate it.
  delete from public.users where id = '00000000-0000-4000-9a08-000000000011';
  begin
    insert into public.users (id, username, email, phone, email_verified, created_at, updated_at)
    values ('00000000-0000-4000-9a08-000000000011', 'hp_store_again',
            'hp_store_again@example.invalid', '+8801990800091', 1, now(), now());
    raise exception 'a fenced account recreated its profile row';
  exception when others then
    v_message := sqlerrm;
    if sqlstate not in ('42501') then raise; end if;
  end;
  perform pg_temp.hp_assert(
    v_message = 'account deletion is pending',
    'the profile-insert refusal was not the server sentence');
end $$;

-- 4. A03: a fenced account cannot write into ANY of the five buckets, and a
--    key with no owner is refused inside each of them.
do $$
declare
  v_bucket text;
  v_name text;
  v_message text;
begin
  -- The write target is a live, unfenced account with a profile row.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000002', 'authenticated');

  for v_bucket, v_name in
    select * from (values
      ('norfold-images',               '00000000-0000-4000-9a08-000000000002/probe.jpg'),
      ('norfold-comment-media',        '00000000-0000-4000-9a08-000000000002/probe.jpg'),
      ('norfold-report-media',         '00000000-0000-4000-9a08-000000000002/probe.jpg'),
      ('norfold-chat-files',           'files/00000000-0000-4000-9a08-000000000002/probe.jpg'),
      ('norfold-feedback-attachments', '00000000-0000-4000-9a08-000000000002/probe.jpg')
    ) v(bucket, name)
  loop
    begin
      insert into storage.objects (bucket_id, name) values (v_bucket, v_name);
    exception when others then
      raise exception 'an unfenced write in % was refused: %', v_bucket, sqlerrm;
    end;
  end loop;

  -- Fence the account. Admission removes privileges and inserts the fence; the
  -- profile row stays so the outside world can still be cleaned up.
  perform pg_temp.hp_act_as('', 'service_role');
  perform public.norfold_begin_account_deletion('00000000-0000-4000-9a08-000000000002');

  for v_bucket, v_name in
    select * from (values
      ('norfold-images',               '00000000-0000-4000-9a08-000000000002/blocked.jpg'),
      ('norfold-comment-media',        '00000000-0000-4000-9a08-000000000002/blocked.jpg'),
      ('norfold-report-media',         '00000000-0000-4000-9a08-000000000002/blocked.jpg'),
      ('norfold-chat-files',           'files/00000000-0000-4000-9a08-000000000002/blocked.jpg'),
      ('norfold-feedback-attachments', '00000000-0000-4000-9a08-000000000002/blocked.jpg')
    ) v(bucket, name)
  loop
    begin
      insert into storage.objects (bucket_id, name) values (v_bucket, v_name);
      raise exception 'a fenced write was accepted in %', v_bucket;
    exception when others then
      if sqlstate <> '42501' then raise; end if;
      perform pg_temp.hp_assert(
        sqlerrm = 'account deletion prevents storage writes',
        format('the fence refusal in %s said the wrong thing: %s', v_bucket, sqlerrm));
    end;
  end loop;

  -- A bare key inside every fenced bucket fails closed even with no fence.
  for v_bucket in
    select unnest(array[
      'norfold-images', 'norfold-comment-media', 'norfold-report-media',
      'norfold-chat-files', 'norfold-feedback-attachments'
    ])
  loop
    begin
      insert into storage.objects (bucket_id, name) values (v_bucket, 'bare-key.jpg');
      raise exception 'an ownerless key was accepted in %', v_bucket;
    exception when others then
      if sqlstate <> '42501' then raise; end if;
      perform pg_temp.hp_assert(
        sqlerrm = 'account required for storage write',
        format('the bare-key refusal in %s said the wrong thing: %s', v_bucket, sqlerrm));
    end;
  end loop;

  -- Outside the six namespaces an ownerless key stays writable.
  insert into storage.objects (bucket_id, name) values ('norfold-chat-media', 'bare-key.jpg');

  -- Cleanup decisions still pass: a delete marker is a removal, not a write.
  insert into storage.objects (bucket_id, name, is_delete_marker)
  values ('norfold-images', '00000000-0000-4000-9a08-000000000002/gone.jpg', true);
end $$;

-- 5. A01: the holder purges a claimed, verified request; the admission is
--    idempotent; completion needs absence and writes durable receipts.
do $$
declare
  v_id uuid;
  v_result jsonb;
  v_status text;
  v_uid text;
  v_started timestamptz;
  v_removed integer;
  v_uncertain boolean;
  v_profile boolean;
  v_auth boolean;
  v_finished timestamptz;
  v_started_audits integer;
begin
  perform public.norfold_file_account_deletion_request(
    'hp_target@example.invalid', 'cannot sign in, please delete');

  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_target@example.invalid' and r.status = 'PENDING';

  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');

  -- Start: resolves the account, removes its privileges, writes the fence and
  -- the durable id on the case.
  v_result := public.norfold_staff_begin_deletion_purge(v_id);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'admitted', 'begin did not admit the purge');
  perform pg_temp.hp_assert(
    (v_result ->> 'uid') = '00000000-0000-4000-9a08-000000000010',
    'begin resolved the wrong account');

  select r.purge_account_id, r.purge_started_at into v_uid, v_started
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_uid = '00000000-0000-4000-9a08-000000000010', 'the case did not record the account');
  perform pg_temp.hp_assert(v_started is not null, 'the case did not record the purge start');
  perform pg_temp.hp_assert(
    exists (select 1 from public.account_deletion_fences f where f.user_id = v_uid),
    'begin left no fence');
  perform pg_temp.hp_assert(
    not exists (select 1 from public.user_roles r where r.user_id = v_uid),
    'begin left the target privileges in place');
  perform pg_temp.hp_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_PURGE_STARTED') = 1,
    'begin left no (or more than one) start audit row');

  -- A retry while rows still exist is idempotent: same uid, no second audit.
  select to_jsonb(public.norfold_staff_begin_deletion_purge(v_id)) into v_result;
  perform pg_temp.hp_assert((v_result ->> 'status') = 'admitted', 'a retry did not re-admit');
  select count(*) into v_started_audits from public.admin_audit_log a
   where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_PURGE_STARTED';
  perform pg_temp.hp_assert(v_started_audits = 1, 'a retry duplicated the start audit row');

  -- Completion is refused while either row remains.
  begin
    perform public.norfold_staff_finish_deletion_purge(v_id, 0);
    raise exception 'completion was accepted while the account still existed';
  exception when others then
    if sqlstate not in ('55000') then raise; end if;
    perform pg_temp.hp_assert(
      sqlerrm = 'account deletion is not complete',
      'the incomplete refusal was not the server sentence');
  end;
  select r.status into v_status from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_status = 'IN_PROGRESS', 'a refused completion closed the case');

  -- Remove both rows. While the case is still IN_PROGRESS the retry now reads
  -- the durable uid, proves both rows gone, and reports already_deleted.
  delete from public.users where id = v_uid;
  delete from auth.users where id = v_uid::uuid;

  select public.norfold_staff_begin_deletion_purge(v_id) into v_result;
  perform pg_temp.hp_assert((v_result ->> 'status') = 'already_deleted', 'a finished-data retry was not recognised');
  perform pg_temp.hp_assert((v_result ->> 'uid') = v_uid, 'the retry lost the durable account id');
  select count(*) into v_started_audits from public.admin_audit_log a
   where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_PURGE_STARTED';
  perform pg_temp.hp_assert(v_started_audits = 1, 'the already-deleted retry duplicated the start audit row');

  -- Now the completion is accepted. Nothing in this scenario can write a count:
  -- the holder lane cannot (B04), so the receipt is 0 and records that no
  -- verified count ever existed.
  perform public.norfold_staff_record_purge_progress(v_id, 7, false, false);
  v_result := public.norfold_staff_finish_deletion_purge(v_id, 0);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'completed', 'finish did not close the purge');

  select r.status, r.purge_storage_removed, r.purge_storage_uncertain, r.purge_profile_deleted,
         r.purge_auth_deleted, r.purge_finished_at
    into v_status, v_removed, v_uncertain, v_profile, v_auth, v_finished
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_status = 'COMPLETED', 'the case did not reach COMPLETED');
  perform pg_temp.hp_assert(v_removed = 0, 'the holder lane wrote a storage count');
  perform pg_temp.hp_assert(v_uncertain, 'the receipt did not record that no verified count existed');
  perform pg_temp.hp_assert(v_profile is true and v_auth is true, 'the absence receipts were not written');
  perform pg_temp.hp_assert(v_finished is not null, 'the finish time was not kept');

  -- A lost finish response replays as the same success, from the stored
  -- receipts, without a second audit row or a second minimisation.
  v_result := public.norfold_staff_finish_deletion_purge(v_id, 0);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'completed', 'a replayed finish was not a success');
  perform pg_temp.hp_assert((v_result ->> 'uid') = v_uid, 'the replayed finish lost the account id');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'the replayed finish invented a removal count');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_uncertain')::boolean,
    'the replayed finish called a case with no verified count exact');
  v_result := public.norfold_staff_begin_deletion_purge(v_id);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'completed', 'begin did not replay a completed case');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'the begin replay invented a removal count');
  perform pg_temp.hp_assert(
    (select r.minimised_at from public.account_deletion_requests r where r.id = v_id) is not null,
    'the completed case was not minimised');
  perform pg_temp.hp_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text
        and a.action = 'DELETION_REQUEST_COMPLETED'
        and a.reason = 'deletion_request_completed') = 1,
    'completion did not write the fixed code');
  perform pg_temp.hp_assert(
    not exists (
      select 1 from public.admin_audit_log a
       where a.target_id = v_id::text
         and (coalesce(a.reason, '') like '%hp_target%'
              or a.previous_state::text like '%hp_target%'
              or a.new_state::text like '%hp_target%'
              or a.previous_state::text like '%cannot sign in%'
              or a.new_state::text like '%cannot sign in%')),
    'the address or typed reason reached the audit log');
end $$;

-- 6. A01: the guards around the purge — capability, holder, verification and
--    the Auth-only admission — all hold before any write.
do $$
declare
  v_id uuid;
  v_message text;
  v_orphan_id uuid;
  v_orphan jsonb;
begin
  -- a) A plain account holds no data_delete capability.
  perform public.norfold_file_account_deletion_request('hp_plain_target@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_plain_target@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000002', 'authenticated');
  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'a plain account began a purge';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(v_message = 'not authorised', 'the capability refusal was not the server sentence');

  -- b) The holder has not claimed it yet.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'an unclaimed request was purged';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(v_message = 'claim the request before purging it', 'the claim refusal was not the server sentence');

  perform public.norfold_staff_claim_deletion_request(v_id);

  -- c) A different staff holder cannot purge it.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000003', 'authenticated');
  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'a non-holder began a purge';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'only the holder can purge this request',
    'the non-holder refusal was not the holder check');

  -- d) Even the holder cannot purge before verification.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'an unverified request was purged';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(v_message = 'verify the request before purging it', 'the verification refusal was not the server sentence');

  -- e) An Auth identity with no profile row is a legitimate account (the person
  --    signed in once and never completed a profile). The verified request
  --    names that identity, so admission fences it and the purge completes
  --    once the identity is gone.
  perform public.norfold_file_account_deletion_request('hp_orphan@example.invalid', 'delete');
  select r.id into v_orphan_id from public.account_deletion_requests r
   where r.email_key = 'hp_orphan@example.invalid' and r.status = 'PENDING';
  perform public.norfold_staff_claim_deletion_request(v_orphan_id);
  perform public.norfold_staff_verify_deletion_request(v_orphan_id, 'ACCOUNT_EMAIL_REPLY');

  v_orphan := public.norfold_staff_begin_deletion_purge(v_orphan_id);
  perform pg_temp.hp_assert((v_orphan ->> 'status') = 'admitted', 'an Auth-only account was not admitted');
  perform pg_temp.hp_assert(
    (v_orphan ->> 'uid') = '00000000-0000-4000-9a08-000000000012',
    'the Auth-only purge resolved the wrong account');
  perform pg_temp.hp_assert(
    (select r.purge_account_id from public.account_deletion_requests r where r.id = v_orphan_id)
      = '00000000-0000-4000-9a08-000000000012',
    'the Auth-only purge did not record the account id');
  perform pg_temp.hp_assert(
    exists (select 1 from public.account_deletion_fences f
             where f.user_id = '00000000-0000-4000-9a08-000000000012'),
    'the Auth-only purge left no fence');
  begin
    perform public.norfold_staff_finish_deletion_purge(v_orphan_id, 0);
    raise exception 'the Auth-only purge completed while the identity still existed';
  exception when others then
    if sqlstate not in ('55000') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'account deletion is not complete',
    'the Auth-only completion refusal was not the server sentence');

  delete from auth.users where id = '00000000-0000-4000-9a08-000000000012';
  v_orphan := public.norfold_staff_finish_deletion_purge(v_orphan_id, 0);
  perform pg_temp.hp_assert((v_orphan ->> 'status') = 'completed', 'the Auth-only purge did not complete');
  perform pg_temp.hp_assert(
    (select r.status from public.account_deletion_requests r where r.id = v_orphan_id) = 'COMPLETED',
    'the Auth-only case did not reach COMPLETED');

  -- f) A staff member cannot purge their own account. Admission strips every
  --    privilege, including the one needed to finish or hand off the case, so
  --    it is refused before any write.
  perform public.norfold_file_account_deletion_request('hp_admin@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_admin@example.invalid' and r.status = 'PENDING';
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'a staff member purged their own account';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'a staff member cannot purge their own account; hand the case to another holder',
    'the self-purge refusal was not the server sentence');
  perform pg_temp.hp_assert(
    (select r.purge_account_id from public.account_deletion_requests r where r.id = v_id) is null,
    'a refused self-purge wrote an account id');
  perform pg_temp.hp_assert(
    not exists (select 1 from public.account_deletion_fences f
                 where f.user_id = '00000000-0000-4000-9a08-000000000001'),
    'a refused self-purge left a fence');
  perform pg_temp.hp_assert(
    exists (select 1 from public.user_roles r
             where r.user_id = '00000000-0000-4000-9a08-000000000001' and r.role = 'ADMIN'),
    'a refused self-purge removed the caller privileges');
end $$;

-- 6b. Re-audit: verification binds the account it resolved, and admission
--     refuses when the same address now resolves to a different account.
do $$
declare
  v_id uuid;
  v_message text;
begin
  perform public.norfold_file_account_deletion_request('hp_moved@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_moved@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);

  insert into auth.users (id, email, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000015', 'hp_moved@example.invalid', now(), now());
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  perform pg_temp.hp_assert(
    (select r.verified_user_id from public.account_deletion_requests r where r.id = v_id)
      = '00000000-0000-4000-9a08-000000000015',
    'verification did not bind the account it resolved');

  -- Before admission, the address moves to a different account.
  update auth.users set email = 'hp_moved_old@example.invalid'
   where id = '00000000-0000-4000-9a08-000000000015';
  insert into auth.users (id, email, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000016', 'hp_moved@example.invalid', now(), now());

  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'an address that moved after verification still reached a purge';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'the verified account no longer matches this address; verify the request again',
    'the moved-address refusal was not the server sentence');
  perform pg_temp.hp_assert(
    (select r.purge_account_id from public.account_deletion_requests r where r.id = v_id) is null,
    'a refused moved-address purge recorded an account');
  perform pg_temp.hp_assert(
    not exists (select 1 from public.account_deletion_fences f
                 where f.user_id in ('00000000-0000-4000-9a08-000000000015',
                                     '00000000-0000-4000-9a08-000000000016')),
    'a refused moved-address purge left a fence');

  -- Completion is about the bound account too: the address may now belong to
  -- someone else while the verified account still exists.
  begin
    perform public.norfold_staff_complete_deletion_request(v_id, null);
    raise exception 'completion accepted a surviving verified account';
  exception when others then
    if sqlstate not in ('55000') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'account still exists; purge it before completing the request',
    'the bound-account completion refusal was not the server sentence');
end $$;

-- 6c. Re-audit: an address that matches no account is left unbound, and
--     admission refuses to guess instead of purging something else.
do $$
declare
  v_id uuid;
  v_message text;
begin
  perform public.norfold_file_account_deletion_request('hp_gone@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_gone@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  perform pg_temp.hp_assert(
    (select r.verified_user_id from public.account_deletion_requests r where r.id = v_id) is null,
    'an unmatched address was bound to an account');

  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'an unbound request reached a purge';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'the verified account could not be identified; verify the request again',
    'the unbound refusal was not the server sentence');
end $$;

-- 6d. Re-audit: stage receipts are durable, a lost finish replays as success,
--     and two live purges cannot share one account.
do $$
declare
  v_stage uuid;
  v_race uuid;
  v_second uuid;
  v_uid text;
  v_result jsonb;
  v_message text;
  v_removed integer;
begin
  perform public.norfold_file_account_deletion_request('hp_stage@example.invalid', 'delete');
  select r.id into v_stage from public.account_deletion_requests r
   where r.email_key = 'hp_stage@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_stage);
  perform public.norfold_staff_verify_deletion_request(v_stage, 'ACCOUNT_EMAIL_REPLY');
  v_result := public.norfold_staff_begin_deletion_purge(v_stage);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'admitted', 'the stage-purge case did not start');
  v_uid := v_result ->> 'uid';
  perform pg_temp.hp_assert(
    v_uid = '00000000-0000-4000-9a08-000000000019',
    'the stage-purge case resolved the wrong account');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'a fresh case carried removals');

  -- B04: the holder lane never writes a count, so a number it supplies cannot
  -- become a receipt. It still records the stage flags and raises the marker.
  v_result := public.norfold_staff_record_purge_progress(v_stage, 4, false, false);
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'the holder lane wrote a storage count');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_count_unverified')::boolean,
    'the holder lane did not report the ignored count');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_uncertain')::boolean,
    'the holder lane did not mark the receipt uncertain');
  v_result := public.norfold_staff_record_purge_progress(v_stage, 3, false, false);
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'a lower holder total changed the removal count');
  v_result := public.norfold_staff_record_purge_progress(v_stage, 7, true, false);
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'an inflated holder total was recorded');
  -- The caller's flag is not trusted: the profile row still exists.
  perform pg_temp.hp_assert(
    not (v_result ->> 'profile_deleted')::boolean,
    'a claimed profile flag was trusted while the row existed');
  select r.purge_storage_removed into v_removed
    from public.account_deletion_requests r where r.id = v_stage;
  perform pg_temp.hp_assert(v_removed = 0, 'the durable row took a holder count');

  -- Only the holder of a data_delete case may add progress.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000003', 'authenticated');
  begin
    perform public.norfold_staff_record_purge_progress(v_stage, 1);
    raise exception 'a non-holder recorded progress';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'only the holder can record purge progress',
    'the non-holder progress refusal was not the holder check');
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000002', 'authenticated');
  begin
    perform public.norfold_staff_record_purge_progress(v_stage, 1);
    raise exception 'a plain account recorded progress';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'not authorised',
    'the progress capability refusal was not the server sentence');

  -- A second account can be purged while the first is still live: the
  -- one-live-purge rule is per account, not global.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_file_account_deletion_request('hp_race@example.invalid', 'delete');
  select r.id into v_race from public.account_deletion_requests r
   where r.email_key = 'hp_race@example.invalid' and r.status = 'PENDING';
  perform public.norfold_staff_claim_deletion_request(v_race);
  perform public.norfold_staff_verify_deletion_request(v_race, 'ACCOUNT_EMAIL_REPLY');
  v_result := public.norfold_staff_begin_deletion_purge(v_race);
  perform pg_temp.hp_assert(
    (v_result ->> 'status') = 'admitted',
    'a second account could not purge while another was live');

  -- The same account cannot have two live cases: the partial unique index is
  -- the atomic guard behind admission's pre-check.
  perform public.norfold_file_account_deletion_request('hp_race2@example.invalid', 'delete');
  select r.id into v_second from public.account_deletion_requests r
   where r.email_key = 'hp_race2@example.invalid' and r.status = 'PENDING';
  begin
    update public.account_deletion_requests
       set status = 'IN_PROGRESS', purge_account_id = v_uid
     where id = v_second;
    raise exception 'a second live case claimed the same account';
  exception when unique_violation then
    null;
  end;
  perform pg_temp.hp_assert(
    (select r.purge_account_id from public.account_deletion_requests r where r.id = v_second) is null,
    'a refused concurrent case kept the account id');

  -- A lost finish response replays as the same success, with the durable
  -- receipts, and does not write a second audit row.
  delete from public.users where id = '00000000-0000-4000-9a08-000000000019';
  delete from auth.users where id = '00000000-0000-4000-9a08-000000000019';
  -- With both rows gone, the same receipt derives both flags from absence.
  v_result := public.norfold_staff_record_purge_progress(v_stage, 0, false, false);
  perform pg_temp.hp_assert(
    (v_result ->> 'profile_deleted')::boolean
      and (v_result ->> 'auth_deleted')::boolean,
    'absence was not derived at receipt time');
  v_result := public.norfold_staff_finish_deletion_purge(v_stage, 0);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'completed', 'the stage purge did not finish');
  -- B04: no lane in this scenario wrote a count, so there is none to report, and
  -- the receipt says so instead of inventing one.
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'finish invented a removal count from the holder lane');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_uncertain')::boolean,
    'finish called a case with no verified count exact');

  v_result := public.norfold_staff_finish_deletion_purge(v_stage, 0);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'completed', 'a replayed finish was not a success');
  perform pg_temp.hp_assert((v_result ->> 'uid') = v_uid, 'the replay lost the account id');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'the replay invented a removal count');
  perform pg_temp.hp_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_stage::text and a.action = 'DELETION_REQUEST_COMPLETED') = 1,
    'the replay wrote a second completion audit row');

  v_result := public.norfold_staff_begin_deletion_purge(v_stage);
  perform pg_temp.hp_assert(
    (v_result ->> 'status') = 'completed',
    'begin did not replay a completed case');
  perform pg_temp.hp_assert(
    (v_result ->> 'storage_removed')::integer = 0,
    'the begin replay invented a removal count');

  -- The second live case finishes on its own account without touching the first.
  delete from public.users where id = '00000000-0000-4000-9a08-000000000020';
  delete from auth.users where id = '00000000-0000-4000-9a08-000000000020';
  v_result := public.norfold_staff_finish_deletion_purge(v_race, 0);
  perform pg_temp.hp_assert((v_result ->> 'status') = 'completed', 'the concurrent case did not finish');
  perform pg_temp.hp_assert(
    (select r.status from public.account_deletion_requests r where r.id = v_stage) = 'COMPLETED',
    'finishing the second case changed the first');
end $$;

-- 7. A09/A01: the self-service completion path requires absence and writes no
--    free text; the note is accepted but never durable.
do $$
declare
  v_id uuid;
  v_message text;
  v_note text;
  v_status text;
begin
  perform public.norfold_file_account_deletion_request('hp_complete@example.invalid', 'delete me');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_complete@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'SECONDARY_CONTACT');

  begin
    perform public.norfold_staff_complete_deletion_request(v_id, 'operator free text that must not persist');
    raise exception 'completion was accepted while the account still existed';
  exception when others then
    if sqlstate not in ('55000') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'account still exists; purge it before completing the request',
    'the absence refusal was not the server sentence');
  perform pg_temp.hp_assert(
    (select r.status from public.account_deletion_requests r where r.id = v_id) = 'IN_PROGRESS',
    'a refused self-service completion closed the case');

  delete from public.users where id = '00000000-0000-4000-9a08-000000000013';
  delete from auth.users where id = '00000000-0000-4000-9a08-000000000013';

  perform public.norfold_staff_complete_deletion_request(v_id, 'operator free text that must not persist');
  select r.status, r.resolution_note into v_status, v_note
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_status = 'COMPLETED', 'the self-service completion did not close the case');
  perform pg_temp.hp_assert(v_note is null, 'the operator note survived on the terminal row');
  perform pg_temp.hp_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_COMPLETED') = 1,
    'self-service completion wrote no single audit row');
  perform pg_temp.hp_assert(
    not exists (
      select 1 from public.admin_audit_log a
       where a.target_id = v_id::text
         and (coalesce(a.reason, '') like '%hp_complete%'
              or coalesce(a.reason, '') like '%operator free text%'
              or a.previous_state::text like '%operator free text%'
              or a.new_state::text like '%operator free text%')),
    'free text reached the completion audit row');

  -- A case closed by the self-service path has no purge account to replay, so
  -- a staff finish still refuses it instead of inventing receipts.
  begin
    perform public.norfold_staff_finish_deletion_purge(v_id, 0);
    raise exception 'a self-service completion replayed as a staff purge';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'deletion request is closed',
    'the staff replay of a self-service case was not refused');
end $$;

-- 8. A09: rejection keeps no free text at all.
do $$
declare
  v_id uuid;
  v_note text;
  v_reason text;
begin
  perform public.norfold_file_account_deletion_request('hp_reject@example.invalid', 'please delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_reject@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  perform public.norfold_staff_reject_deletion_request(v_id, 'address does not match an account');

  select r.resolution_note, r.reason into v_note, v_reason
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_note is null, 'the rejection note survived');
  perform pg_temp.hp_assert(v_reason is null, 'the typed reason survived rejection');
  perform pg_temp.hp_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text
        and a.action = 'DELETION_REQUEST_REJECTED'
        and a.reason = 'deletion_request_rejected') = 1,
    'rejection did not write the fixed code');
  perform pg_temp.hp_assert(
    not exists (
      select 1 from public.admin_audit_log a
       where a.target_id = v_id::text
         and (coalesce(a.reason, '') like '%address does not match%'
              or a.new_state::text like '%address does not match%')),
    'the rejection reason reached the audit log');
end $$;

-- 8b. Re-audit: an admitted purge cannot be rejected into a stranded fence;
--     release hands the case to another holder without losing the purge; one
--     account never has two active purges.
do $$
declare
  v_id uuid;
  v_message text;
  v_status text;
  v_assigned text;
  v_purge_id text;
  v_profile_deleted boolean;
  v_auth_deleted boolean;
  v_finished timestamptz;
begin
  insert into public.users (id, username, email, phone, email_verified, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000017', 'hp_handoff',
          'hp_handoff@example.invalid', '+8801990800017', 1, now(), now());
  insert into auth.users (id, email, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000017',
          'hp_handoff@example.invalid', now(), now());

  perform public.norfold_file_account_deletion_request('hp_handoff@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_handoff@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');
  perform public.norfold_staff_begin_deletion_purge(v_id);

  select r.status, r.assigned_to, r.purge_account_id
    into v_status, v_assigned, v_purge_id
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_status = 'IN_PROGRESS', 'admission did not keep the case open');
  perform pg_temp.hp_assert(v_purge_id = '00000000-0000-4000-9a08-000000000017',
    'admission recorded the wrong account');

  -- a) Rejection after admission is refused; the fence stays accounted for.
  begin
    perform public.norfold_staff_reject_deletion_request(v_id, 'changed our mind');
    raise exception 'an admitted purge was rejected into a dead end';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'account deletion has started; finish or hand off the purge instead of rejecting it',
    'the post-admission rejection refusal was not the server sentence');
  perform pg_temp.hp_assert(
    (select r.status from public.account_deletion_requests r where r.id = v_id) = 'IN_PROGRESS',
    'a refused rejection closed the case');
  perform pg_temp.hp_assert(
    exists (select 1 from public.admin_audit_log a
             where a.target_id = v_id::text and a.action = 'DELETION_REQUEST_REJECTED') = false,
    'a refused rejection wrote a rejection audit row');

  -- b) Release is a handoff: the case stays in progress and keeps its account.
  perform public.norfold_staff_release_deletion_request(v_id);
  select r.status, r.assigned_to, r.purge_account_id
    into v_status, v_assigned, v_purge_id
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_status = 'IN_PROGRESS', 'release reset an admitted purge to the queue');
  perform pg_temp.hp_assert(v_assigned is null, 'release kept the old holder');
  perform pg_temp.hp_assert(v_purge_id = '00000000-0000-4000-9a08-000000000017',
    'release lost the account being purged');
  perform pg_temp.hp_assert(
    (select count(*) from public.admin_audit_log a
      where a.target_id = v_id::text
        and a.action = 'DELETION_REQUEST_RELEASED'
        and a.reason = 'purge_in_progress') = 1,
    'the handoff was not audited as a purge handoff');

  -- c) One active purge per account, enforced at the table boundary.
  begin
    insert into public.account_deletion_requests
      (email, status, verified_user_id, purge_account_id, purge_started_at)
    values ('hp_handoff_second@example.invalid', 'IN_PROGRESS',
            '00000000-0000-4000-9a08-000000000017',
            '00000000-0000-4000-9a08-000000000017', clock_timestamp());
    raise exception 'a second active purge for one account was accepted';
  exception when unique_violation then
    null;
  end;

  -- d) The next holder finishes the same purge after the data is gone.
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000003', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  delete from public.users where id = '00000000-0000-4000-9a08-000000000017';
  delete from auth.users where id = '00000000-0000-4000-9a08-000000000017';
  perform public.norfold_staff_finish_deletion_purge(v_id, 0);

  select r.status, r.purge_account_id, r.purge_profile_deleted,
         r.purge_auth_deleted, r.purge_finished_at
    into v_status, v_purge_id, v_profile_deleted,
         v_auth_deleted, v_finished
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_status = 'COMPLETED', 'the handed-off purge did not close');
  perform pg_temp.hp_assert(v_purge_id = '00000000-0000-4000-9a08-000000000017',
    'completion lost the purged account');
  perform pg_temp.hp_assert(v_profile_deleted and v_auth_deleted,
    'the handed-off purge wrote no removal receipts');
  perform pg_temp.hp_assert(v_finished is not null,
    'the handed-off purge recorded no finish time');
end $$;

-- 9. A01: the last-admin rule still stops a staff purge before the fence.
do $$
declare
  v_id uuid;
  v_message text;
  v_detail text;
begin
  -- The actor must hold data_delete while the TARGET holds the only ADMIN
  -- role, so hp_admin acts through a moderator capability grant rather than
  -- through ADMIN (which would make hp_last a second admin).
  insert into public.user_roles (user_id, role, granted_by, granted_at)
  values ('00000000-0000-4000-9a08-000000000001', 'MODERATOR',
          '00000000-0000-4000-9a08-000000000003', '2026-12-10T00:00:00Z');
  insert into public.user_role_capabilities (user_id, capability, granted_by, granted_at)
  values ('00000000-0000-4000-9a08-000000000001', 'data_delete',
          '00000000-0000-4000-9a08-000000000003', '2026-12-10T00:00:00Z');

  -- Claim and verify FIRST, while hp_admin still holds ADMIN.
  perform public.norfold_file_account_deletion_request('hp_last@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_last@example.invalid' and r.status = 'PENDING';
  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');

  -- Make hp_last the only ADMIN. hp_admin and hp_admin2 keep their profiles but
  -- lose the ADMIN role; hp_admin keeps data_delete through MODERATOR.
  delete from public.user_roles
   where role = 'ADMIN'
     and user_id in ('00000000-0000-4000-9a08-000000000001',
                     '00000000-0000-4000-9a08-000000000003');
  insert into public.user_roles (user_id, role, granted_by, granted_at)
  values ('00000000-0000-4000-9a08-000000000014', 'ADMIN',
          '00000000-0000-4000-9a08-000000000003', '2026-12-10T00:00:00Z');

  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'the only ADMIN was purged';
  exception when others then
    if sqlstate not in ('42501') then raise; end if;
    v_message := sqlerrm;
    get stacked diagnostics v_detail = pg_exception_detail;
  end;
  perform pg_temp.hp_assert(
    v_message = 'This is the only admin account. Promote another admin before deleting this one.',
    'the last-admin refusal was not the server sentence');
  perform pg_temp.hp_assert(
    v_detail = 'LAST_ADMIN_DELETION_BLOCKED',
    'the last-admin refusal carried no stable detail code');
  perform pg_temp.hp_assert(
    not exists (select 1 from public.account_deletion_fences f
                 where f.user_id = '00000000-0000-4000-9a08-000000000014'),
    'a refused last-admin purge left a fence');
  perform pg_temp.hp_assert(
    (select r.purge_account_id from public.account_deletion_requests r where r.id = v_id) is null,
    'a refused last-admin purge wrote an account id');
end $$;

-- 11. B01: admission tells staff to verify again when the bound account is
--     missing or has moved. That used to be a dead end, because the verifier
--     refuses a set verified_at. A holder-only revocation clears the stale
--     verification so the same case can be re-verified; an admitted purge can
--     never be retargeted this way.
do $$
declare
  v_id uuid;
  v_second uuid;
  v_message text;
  v_verified_uid text;
  v_verified_at timestamptz;
  v_purge_id text;
begin
  -- A fresh address that resolves to one account at verification time.
  insert into public.users (id, username, email, phone, email_verified, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000030', 'hp_reverify', 'hp_reverify@example.invalid',
          '+8801990800030', 1, now(), now());
  insert into auth.users (id, email, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000030', 'hp_reverify@example.invalid', now(), now());

  perform public.norfold_file_account_deletion_request('hp_reverify@example.invalid', 'delete');
  select r.id into v_id from public.account_deletion_requests r
   where r.email_key = 'hp_reverify@example.invalid' and r.status = 'PENDING';

  perform pg_temp.hp_act_as('00000000-0000-4000-9a08-000000000001', 'authenticated');
  perform public.norfold_staff_claim_deletion_request(v_id);
  perform public.norfold_staff_verify_deletion_request(v_id, 'ACCOUNT_EMAIL_REPLY');

  select r.verified_user_id into v_verified_uid
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_verified_uid = '00000000-0000-4000-9a08-000000000030',
    'verification did not bind the account the address resolved to');

  -- The address moves to a second account before the purge is admitted. Both
  -- tables are freed: `hp_moved@example.invalid` already belongs to the
  -- account section 6b moved it to, and each table has its own unique index.
  update auth.users set email = 'hp_reverify_old@example.invalid'
   where id = '00000000-0000-4000-9a08-000000000030';
  update public.users set email = 'hp_reverify_old@example.invalid'
   where id = '00000000-0000-4000-9a08-000000000030';
  insert into public.users (id, username, email, phone, email_verified, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000031', 'hp_reverify2', 'hp_reverify@example.invalid',
          '+8801990800031', 1, now(), now());
  insert into auth.users (id, email, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000031', 'hp_reverify@example.invalid', now(), now());

  begin
    perform public.norfold_staff_begin_deletion_purge(v_id);
    raise exception 'a moved address was purged without re-verification';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'the verified account no longer matches this address; verify the request again',
    'the moved-address refusal was not the server sentence');

  -- A refused admission preserves verification; revocation clears it.
  select r.verified_at into v_verified_at
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_verified_at is not null, 'a refused admission cleared the verification');
  perform public.norfold_staff_revoke_deletion_verification(v_id);
  select r.verified_at, r.verified_user_id into v_verified_at, v_verified_uid
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_verified_at is null and v_verified_uid is null,
    'revocation left the stale verification in place');

  -- Fresh evidence re-binds the same case to the new account.
  perform public.norfold_staff_verify_deletion_request(v_id, 'SECONDARY_CONTACT');
  select r.verified_user_id into v_verified_uid
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_verified_uid = '00000000-0000-4000-9a08-000000000031',
    're-verification did not bind the new account');

  perform public.norfold_staff_begin_deletion_purge(v_id);
  select r.purge_account_id into v_purge_id
    from public.account_deletion_requests r where r.id = v_id;
  perform pg_temp.hp_assert(v_purge_id = '00000000-0000-4000-9a08-000000000031',
    'the re-verified purge targeted the wrong account');

  -- Once admitted, revocation is refused: an admitted purge is never retargeted.
  begin
    perform public.norfold_staff_revoke_deletion_verification(v_id);
    raise exception 'an admitted purge had its verification revoked';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'account deletion has started; finish or hand off the purge instead of re-verifying it',
    'the admitted-purge refusal was not the server sentence');

  -- A case verified before this migration carries verified_at without
  -- verified_user_id; revocation lets staff re-bind it too.
  insert into public.users (id, username, email, phone, email_verified, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000032', 'hp_preverified', 'hp_preverified@example.invalid',
          '+8801990800032', 1, now(), now());
  insert into auth.users (id, email, created_at, updated_at)
  values ('00000000-0000-4000-9a08-000000000032', 'hp_preverified@example.invalid', now(), now());
  perform public.norfold_file_account_deletion_request('hp_preverified@example.invalid', 'delete');
  select r.id into v_second from public.account_deletion_requests r
   where r.email_key = 'hp_preverified@example.invalid' and r.status = 'PENDING';
  perform public.norfold_staff_claim_deletion_request(v_second);
  update public.account_deletion_requests
     set verified_at = clock_timestamp(),
         verification_method = 'ACCOUNT_EMAIL_REPLY',
         verified_user_id = null
   where id = v_second;

  begin
    perform public.norfold_staff_begin_deletion_purge(v_second);
    raise exception 'a pre-migration verified case was purged without a binding';
  exception when others then
    if sqlstate not in ('22023') then raise; end if;
    v_message := sqlerrm;
  end;
  perform pg_temp.hp_assert(
    v_message = 'the verified account could not be identified; verify the request again',
    'the unbound-case refusal was not the server sentence');

  perform public.norfold_staff_revoke_deletion_verification(v_second);
  perform public.norfold_staff_verify_deletion_request(v_second, 'ACCOUNT_EMAIL_REPLY');
  select r.verified_user_id into v_verified_uid
    from public.account_deletion_requests r where r.id = v_second;
  perform pg_temp.hp_assert(v_verified_uid = '00000000-0000-4000-9a08-000000000032',
    're-verification did not bind the pre-migration case');
end $$;

select 'account deletion hardening: probes passed' as result;

rollback;
