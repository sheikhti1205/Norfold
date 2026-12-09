-- Deletion-request retention runs on a schedule instead of by hand.
--
-- The runbook promises 90 days for an unverified case and 365 days for a
-- terminal row, and the functions that implement both already exist. Nothing
-- invoked them: `cron.job` held only report-view pruning and the push backstop,
-- so a promise about deleting data depended on an operator remembering to type
-- SQL. Register the two jobs the runbook already describes.
--
-- Times are UTC. 03:41 and 03:47 stay clear of the report-view prune at 03:23.
-- Both functions are service_role-only, bounded and idempotent, so a missed run
-- is harmless and the next one catches up.

begin;

do $do$
declare
  v_job text;
begin
  begin
    execute 'create extension if not exists pg_cron';
  exception when others then
    raise warning 'pg_cron is unavailable (%); deletion-request retention stays manual', sqlerrm;
  end;

  if to_regclass('cron.job') is null then
    raise warning 'cron.job is not visible; deletion-request retention stays manual';
    return;
  end if;

  -- Remove by name through the pg_cron API: this role holds EXECUTE on
  -- cron.unschedule but no privilege on the scheduler's own table. A first
  -- registration has nothing to remove, so that failure is swallowed.
  foreach v_job in array array[
    'norfold-expire-deletion-requests',
    'norfold-prune-deletion-requests'
  ] loop
    begin
      perform cron.unschedule(v_job);
    exception when others then
      null;
    end;
  end loop;

  begin
    perform cron.schedule(
      'norfold-expire-deletion-requests',
      '41 3 * * *',
      'select public.norfold_staff_expire_deletion_requests(90)'
    );
    perform cron.schedule(
      'norfold-prune-deletion-requests',
      '47 3 * * *',
      'select public.norfold_staff_prune_deletion_requests(365)'
    );
  exception when others then
    raise warning 'deletion-request retention was not scheduled (%)', sqlerrm;
  end;
end;
$do$;

-- The earlier comments described a "scheduled operator check" that did not
-- exist. Name the jobs, so reading the function tells you what runs it.
comment on function public.norfold_staff_expire_deletion_requests(integer) is
  'Closes open unverified deletion requests older than the argument, minimises them and audits each one. service_role only. Daily from pg_cron job norfold-expire-deletion-requests, or by hand from the runbook.';
comment on function public.norfold_staff_prune_deletion_requests(integer) is
  'Deletes terminal deletion-request rows after the retention window. The admin audit rows carry no content and are kept. service_role only. Daily from pg_cron job norfold-prune-deletion-requests, or by hand from the runbook.';

commit;
