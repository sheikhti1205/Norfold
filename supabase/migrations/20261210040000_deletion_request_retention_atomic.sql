-- Deletion-request retention: register both jobs atomically (10 December audit,
-- A08).
--
-- ADDITIVE ONLY. LIVE-PENDING; the static proof is
-- supabase/tests/account_deletion_hardening_policy.test.mjs ("A08 retention
-- jobs are re-registered atomically"), which runs on every CI push.
--
-- Registration is proven after the push, from the scheduler's own rows, not
-- from the job id this block receives: `node scripts/cron-retention-health.mjs
-- --registration` compares command, schedule, database, role and `active` for
-- both jobs, and `--execution` requires a succeeded run inside 26 hours (10
-- December audit, cron re-registration). Its queries are executed against
-- pg_cron-shaped tables on every CI push
-- (`supabase/tests/cron_retention_health.engine.test.mjs`).
--
-- 20261210010000 registered the two daily jobs, but it removed both by name
-- first and swallowed every error. A rerun could therefore delete two working
-- jobs, fail to register their replacements and still commit: the promise of a
-- 90-day expiry and a 365-day prune would quietly rest on nothing.
--
-- `cron.schedule(name, …)` is an upsert keyed on (jobname, username): it
-- updates the existing row in place and returns its jobid. This migration
-- never unschedules, so an error rolls the whole transaction back and the jobs
-- that were already registered stay exactly as they were. It then schedules
-- each name a second time and requires the same jobid, which reads the
-- registration back from the scheduler itself.
--
-- The commands are unchanged: the functions are service-role-only, bounded and
-- idempotent, and `postgres` (the scheduler's role) keeps EXECUTE as their
-- owner. Times are UTC and stay clear of the report-view prune at 03:23.

begin;

do $do$
declare
  v_expire bigint;
  v_expire_again bigint;
  v_prune bigint;
  v_prune_again bigint;
begin
  if to_regclass('cron.job') is null then
    raise warning 'cron.job is not visible; deletion-request retention stays manual';
    return;
  end if;

  -- Upsert by name. An existing job is updated in place, never removed first.
  v_expire := cron.schedule(
    'norfold-expire-deletion-requests',
    '41 3 * * *',
    'select public.norfold_staff_expire_deletion_requests(90)'
  );
  v_prune := cron.schedule(
    'norfold-prune-deletion-requests',
    '47 3 * * *',
    'select public.norfold_staff_prune_deletion_requests(365)'
  );

  -- Readback: the second call must return the same row ids, proving the names
  -- are registered and are not two copies.
  v_expire_again := cron.schedule(
    'norfold-expire-deletion-requests',
    '41 3 * * *',
    'select public.norfold_staff_expire_deletion_requests(90)'
  );
  v_prune_again := cron.schedule(
    'norfold-prune-deletion-requests',
    '47 3 * * *',
    'select public.norfold_staff_prune_deletion_requests(365)'
  );

  if v_expire is null or v_prune is null
     or v_expire = v_prune
     or v_expire_again is distinct from v_expire
     or v_prune_again is distinct from v_prune then
    raise exception 'deletion-request retention jobs were not registered idempotently';
  end if;

  raise notice 'deletion-request retention registered: expire=%, prune=%', v_expire, v_prune;
end
$do$;

commit;
