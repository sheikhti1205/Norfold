-- D02. A database that predates the hardening can hold two open deletion cases
-- bound to one Auth identity: `purge_account_id` was reusable across admissions
-- before the guard. `20261210050000` then cannot create its unique partial index
-- and the whole migration rolls back. This probe builds that legacy shape on the
-- disposable chain, proves the documented preflight names it, proves the index
-- refuses it, and proves reconciliation (one case closed) is what lets the index
-- exist. The D02 tooling runs the same query before a push.
begin;

-- The chain has already created the hardening index. The legacy state is what
-- precedes it, so remove it and recreate the duplicates it would refuse.
drop index if exists public.account_deletion_requests_active_purge;

insert into public.account_deletion_requests
  (id, email, status, requested_at, purge_account_id)
values
  ('00000000-0000-4000-9300-000000000001', 'legacy.one@example.invalid', 'IN_PROGRESS',
   '2026-12-01T00:00:00Z', 'legacy-account-1'),
  ('00000000-0000-4000-9300-000000000002', 'legacy.two@example.invalid', 'IN_PROGRESS',
   '2026-12-02T00:00:00Z', 'legacy-account-1');

-- D02a. The preflight groups both cases under one account. This is the same
-- shape `scripts/deletion-duplicate-preflight.mjs` reports, and the same query
-- the runbook documents.
select 'D02a the preflight names both cases bound to one identity' as probe
where (
  select array_agg(id order by requested_at)
    from public.account_deletion_requests
   where status = 'IN_PROGRESS'
     and purge_account_id = 'legacy-account-1'
   group by purge_account_id
  having count(*) > 1
) = array[
  '00000000-0000-4000-9300-000000000001',
  '00000000-0000-4000-9300-000000000002'
]::uuid[];

-- D02b. Creating the index on that shape is refused by the database, which is
-- why the push would fail late. The refusal is caught so the probe continues.
do $$
begin
  execute 'create unique index account_deletion_requests_active_purge
             on public.account_deletion_requests (purge_account_id)
            where purge_account_id is not null and status = ''IN_PROGRESS''';
  raise exception 'D02b FAILED: the index accepted two open cases bound to one identity'
    using errcode = '0A000';
exception when unique_violation then
  raise notice 'D02b ok: %', sqlerrm;
end $$;
select 'D02b the unique index refuses the legacy duplicate' as probe
where not exists (
  select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
     and c.relname = 'account_deletion_requests_active_purge'
);

-- D02c. Reconciliation, as the runbook describes: finish the purge on one case
-- and close the other. Only after that does the preflight return nothing.
update public.account_deletion_requests
   set status = 'COMPLETED',
       resolved_at = clock_timestamp(),
       resolution_note = 'duplicate open case; the account was purged through the other case'
 where id = '00000000-0000-4000-9300-000000000002';

select 'D02c the preflight is clear once one case stays open' as probe
where not exists (
  select 1
    from public.account_deletion_requests
   where status = 'IN_PROGRESS'
     and purge_account_id is not null
   group by purge_account_id
  having count(*) > 1
);

do $$
begin
  execute 'create unique index account_deletion_requests_active_purge
             on public.account_deletion_requests (purge_account_id)
            where purge_account_id is not null and status = ''IN_PROGRESS''';
exception when others then
  raise exception 'D02d FAILED: the index still refuses after reconciliation: %', sqlerrm
    using errcode = '0A000';
end $$;
select 'D02d the index exists after reconciliation' as probe
where exists (
  select 1
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public'
     and c.relname = 'account_deletion_requests_active_purge'
);

rollback;
