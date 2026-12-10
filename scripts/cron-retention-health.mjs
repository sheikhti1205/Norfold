/**
 * Prove the two deletion-request retention jobs are registered as the runbook
 * promises, and that the scheduler has actually run them.
 *
 * Why this exists (10 December audit, cron re-registration): the migration
 * could commit having scheduled nothing — pg_cron missing, a different role,
 * an inactive job, an edited command — and the 90-day expiry and 365-day prune
 * would rest on a job that never fires. A job id returned by `cron.schedule`
 * proves a row exists, not that it runs the promised statement on the promised
 * schedule, in the promised database, as the scheduler's role, active.
 *
 * Two checks, both read-only:
 *
 *   --registration  every expected job exists with the exact schedule, command,
 *                   database, username and `active = true`. Run right after
 *                   `supabase db push`.
 *   --execution     the scheduler's own `cron.job_run_details` holds a
 *                   succeeded run for each job within the last 26 hours. Run
 *                   after the first 03:41/03:47 UTC window and record the
 *                   output in the deploy notes.
 *
 * Connection comes from the ambient libpq environment (PGHOST, PGPORT,
 * PGUSER, PGDATABASE, PGPASSWORD), the same way the deploy workflow's psql
 * steps connect. The queries only read.
 *
 * Run: node scripts/cron-retention-health.mjs --registration
 *      node scripts/cron-retention-health.mjs --execution
 */
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The two jobs the runbook promises, with their exact registration. */
export const RETENTION_JOBS = [
  {
    jobname: "norfold-expire-deletion-requests",
    schedule: "41 3 * * *",
    command: "select public.norfold_staff_expire_deletion_requests(90)",
  },
  {
    jobname: "norfold-prune-deletion-requests",
    schedule: "47 3 * * *",
    command: "select public.norfold_staff_prune_deletion_requests(365)",
  },
];

/**
 * A daily job's last terminal run is at most 24 hours old. 26 hours leaves room
 * for a slow or skipped tick without hiding a job that stopped firing.
 */
export const MAX_RUN_AGE_MS = 26 * 60 * 60 * 1000;

const JOB_NAMES = RETENTION_JOBS.map((job) => `'${job.jobname}'`).join(", ");

/**
 * One round trip: the server's own database name and current role, plus the
 * rows the registrations should have produced. RLS on `cron.job` scopes rows to
 * `username = current_user`, so a job registered by another role reads as
 * absent — which is the honest answer for a caller that cannot see it.
 */
export function registrationQuery() {
  return `
select json_build_object(
  'database', current_database(),
  'role', current_user,
  'jobs', coalesce((
    select json_agg(json_build_object(
      'jobname', j.jobname,
      'schedule', j.schedule,
      'command', j.command,
      'database', j.database,
      'username', j.username,
      'active', j.active
    ))
    from cron.job j
    where j.jobname in (${JOB_NAMES})
  ), '[]'::json)
)::text;
`.trim();
}

/**
 * The server's clock and the latest *completed* run per job. `running` and
 * `starting` are not terminal, so they are left out: a check that happens to
 * land while a job is mid-run must judge its previous result, not fail.
 */
export function executionQuery() {
  return `
select json_build_object(
  'now', now(),
  'jobs', coalesce((
    select json_agg(json_build_object(
      'jobname', j.jobname,
      'status', d.status,
      'startTime', d.start_time,
      'endTime', d.end_time,
      'returnMessage', d.return_message
    ))
    from cron.job j
    join lateral (
      select r.status, r.start_time, r.end_time, r.return_message
      from cron.job_run_details r
      where r.jobid = j.jobid
        and r.status in ('succeeded', 'failed')
      order by r.start_time desc nulls last
      limit 1
    ) d on true
    where j.jobname in (${JOB_NAMES})
  ), '[]'::json)
)::text;
`.trim();
}

/** True when the scheduler's table exists at all. */
export function presenceQuery() {
  return "select to_regclass('cron.job') is not null;";
}

/** One read-only psql call that must return a single JSON value. */
export function psqlJson(sql, { env = process.env, psql = process.env.PSQL ?? "psql" } = {}) {
  const result = spawnSync(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-c", sql], {
    encoding: "utf8",
    env,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`psql failed (exit ${result.status}): ${(result.stderr ?? "").trim()}`);
  }
  const text = (result.stdout ?? "").trim();
  if (!text) throw new Error("psql returned no row");
  return text;
}

function sameText(actual, expected) {
  return typeof actual === "string" && actual.trim() === expected;
}

/**
 * Every way a registration can mislead. Empty means the scheduler holds
 * exactly what the runbook promises.
 */
export function evaluateRegistration({ database, role, jobs }) {
  const failures = [];
  for (const expected of RETENTION_JOBS) {
    const rows = (jobs ?? []).filter((job) => job.jobname === expected.jobname);
    if (rows.length === 0) {
      failures.push(`${expected.jobname} is not registered`);
      continue;
    }
    if (rows.length > 1) {
      failures.push(`${expected.jobname} is registered ${rows.length} times`);
      continue;
    }
    const job = rows[0];
    if (!sameText(job.schedule, expected.schedule)) {
      failures.push(`${expected.jobname} runs on "${job.schedule}", not "${expected.schedule}"`);
    }
    if (!sameText(job.command, expected.command)) {
      failures.push(`${expected.jobname} runs "${job.command}", not "${expected.command}"`);
    }
    if (!sameText(job.database, database)) {
      failures.push(`${expected.jobname} targets database "${job.database}", not "${database}"`);
    }
    if (!sameText(job.username, role)) {
      failures.push(`${expected.jobname} runs as "${job.username}", not "${role}"`);
    }
    if (job.active !== true) {
      failures.push(`${expected.jobname} is inactive`);
    }
  }
  return failures;
}

/** Every way the scheduler's run history can leave the promise unmet. */
export function evaluateExecutions({ now, jobs }, { maxAgeMs = MAX_RUN_AGE_MS } = {}) {
  const failures = [];
  const reference = Date.parse(now);
  if (Number.isNaN(reference)) return ["the server returned no usable timestamp"];
  for (const expected of RETENTION_JOBS) {
    const rows = (jobs ?? []).filter((job) => job.jobname === expected.jobname);
    if (rows.length === 0) {
      failures.push(`${expected.jobname} has no completed run`);
      continue;
    }
    const job = rows[0];
    if (job.status !== "succeeded") {
      failures.push(
        `${expected.jobname} last completed run ${job.status}: ${job.returnMessage ?? "no message"}`,
      );
      continue;
    }
    const finished = Date.parse(job.endTime ?? job.startTime);
    if (Number.isNaN(finished)) {
      failures.push(`${expected.jobname} succeeded but recorded no run time`);
      continue;
    }
    const ageMs = reference - finished;
    if (ageMs > maxAgeMs) {
      const hours = Math.round(ageMs / 3_600_000);
      failures.push(
        `${expected.jobname} last succeeded ${hours}h ago, beyond the ${Math.round(maxAgeMs / 3_600_000)}h limit`,
      );
    }
  }
  return failures;
}

function report(label, failures, passLines) {
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${label}: ${failure}`);
    return 1;
  }
  for (const line of passLines) console.log(`PASS ${label}: ${line}`);
  return 0;
}

export function main(args, { env = process.env } = {}) {
  const mode = args[0] ?? "--registration";
  if (!["--registration", "--execution", "--all"].includes(mode)) {
    throw new Error("expected --registration, --execution or --all");
  }

  const present = psqlJson(presenceQuery(), { env }).trim();
  if (present !== "t") {
    console.error(
      "FAIL retention jobs: cron.job is not visible; pg_cron is not installed in this database",
    );
    return 1;
  }

  let status = 0;

  if (mode !== "--execution") {
    const registration = JSON.parse(psqlJson(registrationQuery(), { env }));
    const failures = evaluateRegistration(registration);
    const passLines = RETENTION_JOBS.filter(
      (expected) => !failures.some((failure) => failure.startsWith(expected.jobname)),
    ).map(
      (expected) =>
        `${expected.jobname}: "${expected.schedule}" in ${registration.database} as ${registration.role}, active`,
    );
    status += report("registration", failures, passLines);
  }

  if (mode !== "--registration") {
    const executions = JSON.parse(psqlJson(executionQuery(), { env }));
    const failures = evaluateExecutions(executions);
    const passLines = RETENTION_JOBS.filter(
      (expected) => !failures.some((failure) => failure.startsWith(expected.jobname)),
    ).map((expected) => {
      const run = executions.jobs.find((job) => job.jobname === expected.jobname);
      return `${expected.jobname}: succeeded at ${run.endTime ?? run.startTime}`;
    });
    status += report("execution", failures, passLines);
  }

  return status ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`FAIL retention jobs: ${error.message}`);
    process.exitCode = 1;
  }
}
