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
 *   --execution     the registration check, then the scheduler's own
 *                   `cron.job_run_details` holds a succeeded run for each job
 *                   within the last 26 hours, recorded against the registered
 *                   command. This is the ongoing health signal.
 *   --rollout       the registration check, then a succeeded run that STARTED at
 *                   or after `--since <timestamp>` and executed the registered
 *                   command. Use this for rollout acceptance and pass the
 *                   instant `supabase db push` finished (after the migration
 *                   committed), never the push start: a run that began while
 *                   the push was in flight proves nothing. The 26-hour window
 *                   would accept yesterday's run if today's 03:41/03:47 UTC
 *                   tick has not happened yet.
 *
 * Connection comes from the ambient libpq environment (PGHOST, PGPORT,
 * PGUSER, PGDATABASE, PGPASSWORD), the same way the deploy workflow's psql
 * steps connect. The queries only read.
 *
 * Run: node scripts/cron-retention-health.mjs --registration
 *      node scripts/cron-retention-health.mjs --execution
 *      node scripts/cron-retention-health.mjs --rollout --since 2026-12-10T04:00:00Z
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
      'jobid', j.jobid,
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
      'returnMessage', d.return_message,
      'command', d.command,
      'database', d.database,
      'username', d.username,
      -- The run row is only proof when it ran the job that is registered now.
      -- These are the same job's values, so the check compares the run's record
      -- with the registration instead of trusting either alone.
      'registeredDatabase', j.database,
      'registeredUsername', j.username
    ))
    from cron.job j
    join lateral (
      select r.status, r.start_time, r.end_time, r.return_message,
             r.command, r.database, r.username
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
export function evaluateExecutions({ now, jobs }, { maxAgeMs = MAX_RUN_AGE_MS, since } = {}) {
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
    // The job id survives re-registration, so a run row can belong to an older
    // registration under the same id. The run's own recorded statement is the
    // proof that it executed this registration's command; a missing command is
    // refused rather than treated as agreement.
    if (typeof job.command !== "string" || job.command.trim() === "") {
      failures.push(`${expected.jobname} last completed run recorded no command`);
      continue;
    }
    if (!sameText(job.command, expected.command)) {
      failures.push(
        `${expected.jobname} last completed run executed "${job.command}", not "${expected.command}"`,
      );
      continue;
    }
    // The run's own database and role must be the ones the job is registered
    // with. A run recorded elsewhere is real, but it proves nothing about this
    // registration. The registered values are always present in the query, so
    // their absence is a broken read and is refused rather than skipped.
    if (typeof job.registeredDatabase !== "string" || job.registeredDatabase === "") {
      failures.push(`${expected.jobname} has no registered database to compare`);
      continue;
    }
    if (job.database !== job.registeredDatabase) {
      failures.push(
        `${expected.jobname} last completed run ran in database "${job.database ?? "none"}", not the registered "${job.registeredDatabase}"`,
      );
      continue;
    }
    if (typeof job.registeredUsername !== "string" || job.registeredUsername === "") {
      failures.push(`${expected.jobname} has no registered role to compare`);
      continue;
    }
    if (job.username !== job.registeredUsername) {
      failures.push(
        `${expected.jobname} last completed run ran as "${job.username ?? "none"}", not the registered "${job.registeredUsername}"`,
      );
      continue;
    }
    // Rollout acceptance: the run must have STARTED after the deploy window
    // opened. A run that finished today at 03:41 but began before the new
    // registration existed cannot prove anything about the new registration,
    // and a missing start time is refused rather than replaced by the end time.
    if (since !== undefined) {
      const started = Date.parse(job.startTime);
      if (Number.isNaN(started)) {
        failures.push(`${expected.jobname} succeeded but recorded no start time`);
        continue;
      }
      if (started < since) {
        failures.push(
          `${expected.jobname} started at ${new Date(started).toISOString()}, before the deploy window opened at ${new Date(since).toISOString()}; wait for the next scheduled run`,
        );
        continue;
      }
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

/**
 * The `--since` value for `--rollout`. Accepts an ISO timestamp or an epoch
 * value in seconds or milliseconds; anything else is a refusal, because a
 * silently dropped window would accept the previous day's run.
 */
export function parseSince(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("--rollout needs --since <ISO timestamp> for the deploy's scheduler window");
  }
  const text = value.trim();
  let ms = NaN;
  if (/^\d+$/.test(text)) {
    const numeric = Number(text);
    ms = numeric < 1e11 ? numeric * 1000 : numeric;
  } else {
    ms = Date.parse(text);
  }
  if (!Number.isFinite(ms)) throw new Error(`--since is not a timestamp: ${value}`);
  return ms;
}

function report(label, failures, passLines) {
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${label}: ${failure}`);
    return 1;
  }
  for (const line of passLines) console.log(`PASS ${label}: ${line}`);
  return 0;
}

function optionValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  return args[index + 1];
}

export function main(args, { env = process.env } = {}) {
  const mode = args[0] ?? "--registration";
  if (!["--registration", "--execution", "--all", "--rollout"].includes(mode)) {
    throw new Error("expected --registration, --execution or --rollout --since <timestamp>");
  }
  // --all is the earlier name for registration plus the ongoing health signal.
  const since = mode === "--rollout" ? parseSince(optionValue(args, "--since")) : undefined;

  const present = psqlJson(presenceQuery(), { env }).trim();
  if (present !== "t") {
    console.error(
      "FAIL retention jobs: cron.job is not visible; pg_cron is not installed in this database",
    );
    return 1;
  }

  let status = 0;

  // Registration runs in every mode: a run that belongs to an inactive or
  // edited job proves nothing about the jobs the runbook promises.
  const registration = JSON.parse(psqlJson(registrationQuery(), { env }));
  const registrationFailures = evaluateRegistration(registration);
  const registrationPassLines = RETENTION_JOBS.filter(
    (expected) => !registrationFailures.some((failure) => failure.startsWith(expected.jobname)),
  ).map(
    (expected) =>
      `${expected.jobname}: "${expected.schedule}" in ${registration.database} as ${registration.role}, active`,
  );
  status += report("registration", registrationFailures, registrationPassLines);

  if (mode !== "--registration") {
    const executions = JSON.parse(psqlJson(executionQuery(), { env }));
    const failures = evaluateExecutions(executions, { since });
    // Two checks can name the same job (a stale registration and a stale run);
    // a pass line needs both to be clean for that job.
    const passLines = RETENTION_JOBS.filter(
      (expected) =>
        !failures.some((failure) => failure.startsWith(expected.jobname)) &&
        !registrationFailures.some((failure) => failure.startsWith(expected.jobname)),
    ).map((expected) => {
      const run = executions.jobs.find((job) => job.jobname === expected.jobname);
      const started = run.startTime ?? run.endTime;
      return since === undefined
        ? `${expected.jobname}: succeeded at ${run.endTime ?? run.startTime}`
        : `${expected.jobname}: succeeded, started ${started} after the deploy window`;
    });
    status += report(since === undefined ? "execution" : "rollout", failures, passLines);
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
