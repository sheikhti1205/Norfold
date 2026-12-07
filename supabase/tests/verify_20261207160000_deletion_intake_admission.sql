-- Admission bound for the public deletion intake (NF-FRESH-007). Runs on the
-- full chain in a disposable local PostgreSQL and rolls back, so no counter,
-- secret or request row survives. This is engine proof for the SQL path only:
-- NOT a hosted acceptance run, not the Edge Function's HTTP answer, and not a
-- claim that a staffed queue exists.
--
-- The gap it locks down: the public intake accepted unlimited POSTs, and each
-- one is a durable support obligation plus a stored address. The admission RPC
-- must bound the aggregate and a single client source, keep no raw address, and
-- still let a normal person through with the same acknowledgement.
begin;

create function pg_temp.fb_del_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'DELETION INTAKE FAILED: %', label;
  end if;
end $$;

create function pg_temp.fb_del_act_as(p_uid text, p_role text) returns void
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
  ('00000000-0000-4000-9a06-000000000001', 'del_admin', 'del_admin@example.invalid', '+8801990600001', 1, now(), now()),
  ('00000000-0000-4000-9a06-000000000002', 'del_plain', 'del_plain@example.invalid', '+8801990600002', 1, now(), now());

insert into public.user_roles (user_id, role, granted_by, granted_at)
values ('00000000-0000-4000-9a06-000000000001', 'ADMIN', '00000000-0000-4000-9a06-000000000001', '2026-12-07T00:00:00.000Z')
on conflict do nothing;

-- 1. Catalog: the counters are RLS-only with no client grant, the salt is not
--    readable by the Edge Function, and the window index exists.
select 'A1 admission counters and salt are definer-only' as probe
where exists (
    select 1 from pg_class c
     where c.oid = to_regclass('public.deletion_intake_admissions')
       and c.relrowsecurity
  )
  and exists (
    select 1 from pg_class c
     where c.oid = to_regclass('public.deletion_intake_secrets')
       and c.relrowsecurity
  )
  and not has_table_privilege('anon', 'public.deletion_intake_admissions', 'SELECT')
  and not has_table_privilege('authenticated', 'public.deletion_intake_admissions', 'SELECT')
  and not has_table_privilege('service_role', 'public.deletion_intake_admissions', 'SELECT')
  and not has_table_privilege('service_role', 'public.deletion_intake_admissions', 'INSERT')
  and not has_table_privilege('service_role', 'public.deletion_intake_secrets', 'SELECT')
  and not has_table_privilege('authenticated', 'public.deletion_intake_secrets', 'SELECT')
  and exists (
    select 1 from pg_indexes i
     where i.schemaname = 'public'
       and i.tablename = 'deletion_intake_admissions'
       and i.indexname = 'ix_deletion_intake_admissions_window'
  )
  and not exists (
    select 1 from information_schema.columns c
     where c.table_schema = 'public'
       and c.table_name in ('deletion_intake_admissions', 'deletion_intake_secrets')
       and c.column_name ~ '(email|address|reason|payload|content)'
  );

-- 2. RPC shape: admission is definer, service_role only; the published limits
--    are client-readable and carry no data; the status read needs a session.
select 'A2 admission is definer and service_role only' as probe
where exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_admit_deletion_request(text)')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and has_function_privilege('service_role', 'public.norfold_admit_deletion_request(text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_admit_deletion_request(text)', 'EXECUTE')
  and not has_function_privilege('authenticated', 'public.norfold_admit_deletion_request(text)', 'EXECUTE')
  and has_function_privilege('anon', 'public.norfold_deletion_intake_limits()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_deletion_intake_limits()', 'EXECUTE')
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_staff_deletion_intake_status()')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and has_function_privilege('authenticated', 'public.norfold_staff_deletion_intake_status()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_deletion_intake_status()', 'EXECUTE');

-- 3. Behaviour: one source is bounded at five an hour, a fresh source still gets
--    in, and the admitted address leaves no readable trace.
do $$
declare
  v_limits record;
  v_i integer;
  v_status text;
  v_source constant text := '203.0.113.9';
  v_salt bytea;
  v_expected_key text;
begin
  select * into v_limits from public.norfold_deletion_intake_limits();
  perform pg_temp.fb_del_assert(
    v_limits.window_minutes = 60
    and v_limits.global_per_window = 60
    and v_limits.source_per_window = 5,
    'the published limits are 60 per hour and 5 per source');

  delete from public.deletion_intake_admissions;

  for v_i in 1..v_limits.source_per_window loop
    v_status := public.norfold_admit_deletion_request(v_source);
    perform pg_temp.fb_del_assert(v_status = 'ADMITTED', 'a normal request was refused');
  end loop;

  v_status := public.norfold_admit_deletion_request(v_source);
  perform pg_temp.fb_del_assert(v_status = 'SOURCE_LIMIT', 'the sixth request from one source was admitted');

  -- A different caller is untouched by that refusal: this is a per-source bound,
  -- not a service-wide lockout.
  v_status := public.norfold_admit_deletion_request('198.51.100.4');
  perform pg_temp.fb_del_assert(v_status = 'ADMITTED', 'a second source was refused by the first source budget');

  -- The stored key is the salted HMAC, never the address itself.
  select s.salt into v_salt from public.deletion_intake_secrets s where s.only_row;
  v_expected_key := encode(extensions.hmac(convert_to(v_source, 'UTF8'), v_salt, 'sha256'), 'hex');
  perform pg_temp.fb_del_assert(
    exists (
      select 1 from public.deletion_intake_admissions a
       where a.bucket_kind = 'SOURCE' and a.bucket_key = v_expected_key),
    'the source bucket is not the salted hash');
  perform pg_temp.fb_del_assert(
    not exists (
      select 1 from public.deletion_intake_admissions a
       where a.bucket_kind = 'SOURCE'
         and (a.bucket_key like '%' || v_source || '%'
              or a.bucket_key !~ '^[0-9a-f]{64}$')),
    'a raw address reached a counter row');

  -- A caller with no platform address still counts, once, against the aggregate
  -- budget alone; it must not create a shared synthetic source bucket.
  v_status := public.norfold_admit_deletion_request(null);
  perform pg_temp.fb_del_assert(v_status = 'ADMITTED', 'a source-less request was refused');
  perform pg_temp.fb_del_assert(
    (select count(*) from public.deletion_intake_admissions where bucket_kind = 'SOURCE')
      = v_limits.source_per_window + 1,
    'a source-less request invented a source bucket');
end $$;

-- 4. Behaviour: the aggregate bound holds even when every request comes from a
--    distinct source, and a refusal files nothing.
do $$
declare
  v_limits record;
  v_i integer;
  v_s integer;
  v_status text;
  v_before bigint;
  v_rows_before bigint;
begin
  select * into v_limits from public.norfold_deletion_intake_limits();
  delete from public.deletion_intake_admissions;

  -- 12 sources x 5 admitted = exactly the 60-per-hour aggregate budget.
  for v_s in 1..(v_limits.global_per_window / v_limits.source_per_window) loop
    for v_i in 1..v_limits.source_per_window loop
      v_status := public.norfold_admit_deletion_request('2001:db8::' || v_s);
      perform pg_temp.fb_del_assert(v_status = 'ADMITTED', 'the aggregate budget refused a distinct source early');
    end loop;
  end loop;

  -- The aggregate budget is counted in admitted requests, and each admitted
  -- request writes one GLOBAL row (plus a SOURCE row when the address is
  -- known), so the budget is the GLOBAL row count, not the whole table.
  select count(*) into v_before
    from public.deletion_intake_admissions
   where bucket_kind = 'GLOBAL';
  perform pg_temp.fb_del_assert(v_before = v_limits.global_per_window, 'the aggregate count drifted from the budget');

  select count(*) into v_rows_before from public.deletion_intake_admissions;
  v_status := public.norfold_admit_deletion_request('2001:db8::ffff');
  perform pg_temp.fb_del_assert(v_status = 'GLOBAL_LIMIT', 'the 61st request in an hour was admitted');
  perform pg_temp.fb_del_assert(
    (select count(*) from public.deletion_intake_admissions) = v_rows_before,
    'a refused request still wrote a counter row');

  -- A malformed source is not evidence of a distinct client: it must not grow
  -- the key space, and the aggregate answer is unchanged.
  perform pg_temp.fb_del_assert(
    public.norfold_admit_deletion_request('not-an-ip') = 'GLOBAL_LIMIT',
    'a malformed source escaped the aggregate bound');
end $$;

-- 5. Behaviour: expired counters are pruned on the next admission, so the table
--    cannot grow without bound, and the status read reports the open queue
--    without exposing an address.
do $$
declare
  v_limits record;
  v_status text;
  v_row record;
  v_open integer;
begin
  select * into v_limits from public.norfold_deletion_intake_limits();
  delete from public.deletion_intake_admissions;

  insert into public.deletion_intake_admissions (bucket_kind, bucket_key, admitted_at)
  values ('GLOBAL', 'ALL', clock_timestamp() - interval '3 days');

  v_status := public.norfold_admit_deletion_request('203.0.113.77');
  perform pg_temp.fb_del_assert(v_status = 'ADMITTED', 'a normal request was refused after expiry');
  perform pg_temp.fb_del_assert(
    not exists (
      select 1 from public.deletion_intake_admissions
       where admitted_at < clock_timestamp() - interval '2 days'),
    'expired counters were kept');

  -- A request filed through the public seam is visible as an open count only.
  perform public.norfold_file_account_deletion_request('person@example.invalid', 'synthetic probe');

  perform pg_temp.fb_del_act_as('00000000-0000-4000-9a06-000000000002', 'authenticated');
  begin
    perform public.norfold_staff_deletion_intake_status();
    raise exception 'a plain account read the deletion queue';
  exception when sqlstate '42501' then
    null;
  end;

  perform pg_temp.fb_del_act_as('', 'anon');
  begin
    perform public.norfold_staff_deletion_intake_status();
    raise exception 'an anonymous caller read the deletion queue';
  exception when sqlstate '42501' then
    null;
  end;

  perform pg_temp.fb_del_act_as('00000000-0000-4000-9a06-000000000001', 'authenticated');
  select * into v_row from public.norfold_staff_deletion_intake_status();
  perform pg_temp.fb_del_assert(v_row.window_minutes = 60, 'the status read lost the window');
  perform pg_temp.fb_del_assert(v_row.source_per_window = 5, 'the status read lost the source bound');
  perform pg_temp.fb_del_assert(v_row.admitted_last_window >= 1, 'the status read lost the admission count');

  select count(*) into v_open
    from public.account_deletion_requests r
   where r.status in ('PENDING', 'IN_PROGRESS');
  perform pg_temp.fb_del_assert(v_open >= 1, 'the open request was not filed');
  perform pg_temp.fb_del_assert(v_row.open_requests = v_open, 'the status read misreports the open queue');
  perform pg_temp.fb_del_assert(v_row.oldest_open_request_at is not null, 'the status read lost the oldest request age');

  perform pg_temp.fb_del_act_as('', 'anon');
end $$;

rollback;
