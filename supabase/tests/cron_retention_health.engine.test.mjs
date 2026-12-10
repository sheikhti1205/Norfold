/**
 * Behavior proof for scripts/cron-retention-health.mjs on the disposable chain.
 *
 * pg_cron cannot be installed in the CI image, so the scheduler is modelled by
 * the same tables and columns pg_cron documents (`cron.job`,
 * `cron.job_run_details`). The two queries the script ships with are executed
 * unchanged against those tables: a wrong command, schedule, database, role, an
 * inactive job, a duplicate registration, a failed run and a stale run must all
 * be named. The tables are dropped at the end, so nothing later in the job sees
 * them.
 *
 * This is a platform stub, never hosted acceptance evidence: it proves the
 * check reads what pg_cron records, not that a hosted job fired.
 *
 * Requires the explicitly named disposable DB; no skip/fallback to text tests.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { runPsql } from "../../scripts/sql-behavior.mjs";
import {
  MAX_RUN_AGE_MS,
  RETENTION_JOBS,
  evaluateExecutions,
  evaluateRegistration,
  parseSince,
  psqlJson,
  registrationQuery,
  executionQuery,
} from "../../scripts/cron-retention-health.mjs";

const DATABASE = process.env.PGDATABASE ?? "norfold_sql_test";
const ROLE = process.env.PGUSER ?? "postgres";
const [EXPIRE, PRUNE] = RETENTION_JOBS;

/** The scheduler tables pg_cron 1.5 documents, with a jobid column we can pin. */
const STUB = `
drop schema if exists cron cascade;
create schema cron;
create table cron.job(
  jobid bigint primary key,
  schedule text not null,
  command text not null,
  nodename text not null default 'localhost',
  nodeport int,
  database text not null default current_database(),
  username text not null default current_user,
  active boolean not null default true,
  jobname text
);
create table cron.job_run_details(
  jobid bigint,
  runid bigint primary key,
  job_pid int,
  database text,
  username text,
  command text,
  status text,
  return_message text,
  start_time timestamptz,
  end_time timestamptz
);
-- The registration call itself. pg_cron's cron.schedule(name, schedule,
-- command) inserts, and on a name collision with the calling role it updates
-- only schedule, command and database; the active flag and the owning role are kept.
-- See src/job_metadata.c (on conflict on constraint jobname_username_uniq do
-- update set schedule, command, database). This stub does the same so a
-- migration that registers jobs can be executed, and it can be told to fail on
-- the nth call to one name. No unique constraint is modelled: the health check
-- must still be able to see a duplicate registration.
create table cron.stub_control(
  fail_on text,
  fail_times int not null default 1,
  seen int not null default 0
);
create sequence cron.stub_jobid;
create function cron.schedule(p_name text, p_schedule text, p_command text)
returns bigint
language plpgsql
as $fn$
declare
  v_fail_on text;
  v_limit int;
  v_seen int;
  v_id bigint;
begin
  select fail_on, fail_times, seen into v_fail_on, v_limit, v_seen
    from cron.stub_control limit 1 for update;
  if v_fail_on is not null and p_name = v_fail_on then
    update cron.stub_control set seen = seen + 1;
    if v_seen < v_limit then
      raise exception 'stub: cron.schedule failed for %', p_name;
    end if;
  end if;
  update cron.job
     set schedule = p_schedule, command = p_command, database = current_database()
   where jobname = p_name and username = current_user
  returning jobid into v_id;
  if v_id is null then
    insert into cron.job (jobid, schedule, command, database, username, active, jobname)
    values (nextval('cron.stub_jobid'), p_schedule, p_command, current_database(), current_user, true, p_name)
    returning jobid into v_id;
  end if;
  return v_id;
end
$fn$;
`;

function quote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

/** Replace the scheduler contents with exactly these rows. */
function fixtures({ jobs, runs = [] }) {
  const jobRows = jobs
    .map((job) => {
      const jobname = job.jobname ?? EXPIRE.jobname;
      const expected = RETENTION_JOBS.find((candidate) => candidate.jobname === jobname) ?? EXPIRE;
      return (
        `(${job.jobid}, ${quote(job.schedule ?? expected.schedule)}, ${quote(job.command ?? expected.command)}, ` +
        `${quote(job.database ?? DATABASE)}, ${quote(job.username ?? ROLE)}, ${job.active ?? true}, ` +
        `${quote(jobname)})`
      );
    })
    .join(",\n");
  const jobnamesById = new Map(jobs.map((job) => [String(job.jobid), job.jobname ?? EXPIRE.jobname]));
  const runRows = runs
    .map((run, index) => {
      const jobname = jobnamesById.get(String(run.jobid)) ?? EXPIRE.jobname;
      const expected = RETENTION_JOBS.find((candidate) => candidate.jobname === jobname) ?? EXPIRE;
      // start and end are separate so a check that reads end_time where it
      // should read start_time is caught by the rollout tests below.
      const startHours = run.startHoursAgo ?? run.endHoursAgo;
      const commandSql = run.command === null ? "null" : quote(run.command ?? expected.command);
      return (
        `(${run.jobid}, ${index + 1}, ${quote(run.status)}, ${quote(run.returnMessage ?? "")}, ` +
        `now() - interval '${startHours} hours', now() - interval '${run.endHoursAgo} hours', ` +
        `${commandSql}, ${quote(run.database ?? DATABASE)}, ${quote(run.username ?? ROLE)})`
      );
    })
    .join(",\n");
  runPsql(`
begin;
truncate cron.job, cron.job_run_details;
${jobRows ? `insert into cron.job (jobid, schedule, command, database, username, active, jobname)\nvalues\n${jobRows};` : ""}
${runRows ? `insert into cron.job_run_details (jobid, runid, status, return_message, start_time, end_time, command, database, username)\nvalues\n${runRows};` : ""}
commit;
`);
}

const bothJobs = [
  { jobid: 1, jobname: EXPIRE.jobname },
  { jobid: 2, jobname: PRUNE.jobname },
];

function readRegistration() {
  return JSON.parse(psqlJson(registrationQuery()));
}

function readExecutions() {
  return JSON.parse(psqlJson(executionQuery()));
}

before(() => {
  runPsql(STUB);
});

after(() => {
  runPsql("drop schema if exists cron cascade;");
});

describe("registration is proven from the scheduler's own row", () => {
  it("passes only when both jobs match the runbook exactly", () => {
    fixtures({ jobs: bothJobs });
    const rows = readRegistration();
    assert.equal(rows.database, DATABASE);
    assert.equal(rows.role, ROLE);
    assert.equal(rows.jobs.length, 2);
    assert.deepEqual(evaluateRegistration(rows), []);
  });

  it("names a missing job", () => {
    fixtures({ jobs: [bothJobs[0]] });
    const failures = evaluateRegistration(readRegistration());
    assert.equal(failures.length, 1);
    assert.match(failures[0], /norfold-prune-deletion-requests is not registered/);
  });

  it("names a changed command, schedule, database, role and an inactive job", () => {
    fixtures({
      jobs: [
        { jobid: 1, jobname: EXPIRE.jobname, command: "select 1", active: false },
        { jobid: 2, jobname: PRUNE.jobname, schedule: "0 0 * * *", database: "other", username: "someone" },
      ],
    });
    const failures = evaluateRegistration(readRegistration());
    assert.match(failures.join("\n"), /norfold-expire-deletion-requests runs "select 1"/);
    assert.match(failures.join("\n"), /norfold-expire-deletion-requests is inactive/);
    assert.match(failures.join("\n"), /norfold-prune-deletion-requests runs on "0 0 \* \* \*"/);
    assert.match(failures.join("\n"), /norfold-prune-deletion-requests targets database "other"/);
    assert.match(failures.join("\n"), /norfold-prune-deletion-requests runs as "someone"/);
  });

  it("names a job registered twice", () => {
    fixtures({ jobs: [...bothJobs, { jobid: 3, jobname: EXPIRE.jobname }] });
    const failures = evaluateRegistration(readRegistration());
    assert.match(failures.join("\n"), /norfold-expire-deletion-requests is registered 2 times/);
  });
});

describe("execution is proven from the scheduler's own run history", () => {
  it("passes when each job's latest completed run succeeded inside the window", () => {
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 2 },
        { jobid: 2, status: "succeeded", endHoursAgo: 2 },
      ],
    });
    assert.deepEqual(evaluateExecutions(readExecutions()), []);
  });

  it("ignores a run that is still in progress and judges the previous result", () => {
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 3 },
        { jobid: 1, status: "running", endHoursAgo: 0 },
        { jobid: 2, status: "succeeded", endHoursAgo: 3 },
      ],
    });
    assert.deepEqual(evaluateExecutions(readExecutions()), []);
  });

  it("names a failed run and shows why", () => {
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "failed", returnMessage: "relation does not exist", endHoursAgo: 1 },
        { jobid: 2, status: "succeeded", endHoursAgo: 1 },
      ],
    });
    const failures = evaluateExecutions(readExecutions());
    assert.equal(failures.length, 1);
    assert.match(failures[0], /norfold-expire-deletion-requests last completed run failed: relation does not exist/);
  });

  it("names a run that executed a different statement", () => {
    // The job id survives re-registration, so a run row can belong to an older
    // statement. The run's recorded command is what separates the two.
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 1, command: "select public.old_retention(90)" },
        { jobid: 2, status: "succeeded", endHoursAgo: 1 },
      ],
    });
    const failures = evaluateExecutions(readExecutions());
    assert.equal(failures.length, 1);
    assert.match(
      failures[0],
      /norfold-expire-deletion-requests last completed run executed "select public\.old_retention\(90\)"/,
    );
  });

  it("names a run that recorded no command", () => {
    // A null command cannot prove which statement ran, so it is refused rather
    // than compared loosely.
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 1, command: null },
        { jobid: 2, status: "succeeded", endHoursAgo: 1 },
      ],
    });
    const failures = evaluateExecutions(readExecutions());
    assert.equal(failures.length, 1);
    assert.match(failures[0], /norfold-expire-deletion-requests last completed run recorded no command/);
  });

  it("names a run recorded in another database or role", () => {
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 1, database: "other" },
        { jobid: 2, status: "succeeded", endHoursAgo: 1, username: "someone" },
      ],
    });
    const failures = evaluateExecutions(readExecutions()).join("\n");
    assert.match(
      failures,
      new RegExp(
        `norfold-expire-deletion-requests last completed run ran in database "other", not the registered "${DATABASE}"`,
      ),
    );
    assert.match(
      failures,
      new RegExp(
        `norfold-prune-deletion-requests last completed run ran as "someone", not the registered "${ROLE}"`,
      ),
    );
  });

  it("compares against the registered row, not the connection", () => {
    // Both sides carry values that exist nowhere else, so a substitution of the
    // connection's current_database()/current_user cannot pass.
    const failures = evaluateExecutions({
      now: "2026-12-10T06:00:00Z",
      jobs: RETENTION_JOBS.map((job) => ({
        jobname: job.jobname,
        status: "succeeded",
        startTime: "2026-12-10T05:00:00Z",
        endTime: "2026-12-10T05:30:00Z",
        command: job.command,
        database: "tenant_a",
        username: "scheduler",
        registeredDatabase: "tenant_a",
        registeredUsername: "scheduler",
      })),
    });
    assert.deepEqual(failures, []);
  });

  it("refuses a run it cannot compare with the registration", () => {
    // A read that loses the registered values must fail closed, not skip the
    // comparison.
    const failures = evaluateExecutions({
      now: "2026-12-10T06:00:00Z",
      jobs: RETENTION_JOBS.map((job) => ({
        jobname: job.jobname,
        status: "succeeded",
        startTime: "2026-12-10T05:00:00Z",
        endTime: "2026-12-10T05:30:00Z",
        command: job.command,
        database: "tenant_a",
        username: "scheduler",
      })),
    });
    assert.deepEqual(failures, [
      "norfold-expire-deletion-requests has no registered database to compare",
      "norfold-prune-deletion-requests has no registered database to compare",
    ]);
  });

  it("refuses a rollout run that started before the window and ended after it", () => {
    // The cutoff is about start_time. A run that began eight hours ago and
    // finished a few minutes ago must not pass because its end is recent.
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", startHoursAgo: 8, endHoursAgo: 0.1 },
        { jobid: 2, status: "succeeded", startHoursAgo: 8, endHoursAgo: 0.1 },
      ],
    });
    const since = Date.now() - 2 * 3_600_000;
    const failures = evaluateExecutions(readExecutions(), { since });
    assert.equal(failures.length, 2);
    assert.match(failures[0], /before the deploy window opened at .*; wait for the next scheduled run/);
  });

  it("names a run older than the window and a job that never ran", () => {
    fixtures({
      jobs: bothJobs,
      runs: [{ jobid: 1, status: "succeeded", endHoursAgo: Math.round(MAX_RUN_AGE_MS / 3_600_000) + 4 }],
    });
    const failures = evaluateExecutions(readExecutions());
    assert.match(failures.join("\n"), /norfold-expire-deletion-requests last succeeded \d+h ago/);
    assert.match(failures.join("\n"), /norfold-prune-deletion-requests has no completed run/);
  });

  it("refuses a timestamp it cannot read instead of passing", () => {
    const failures = evaluateExecutions({ now: null, jobs: [] });
    assert.deepEqual(failures, ["the server returned no usable timestamp"]);
  });

  it("accepts a rollout run that started after the deploy window", () => {
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 2 },
        { jobid: 2, status: "succeeded", endHoursAgo: 2 },
      ],
    });
    const since = Date.now() - 6 * 3_600_000;
    assert.deepEqual(evaluateExecutions(readExecutions(), { since }), []);
  });

  it("refuses yesterday's run as rollout proof even inside the 26-hour window", () => {
    // The scheduler re-registers under the same job ids, so a run from before
    // the push is a real row for the same job. Only its start time separates
    // the two.
    fixtures({
      jobs: bothJobs,
      runs: [
        { jobid: 1, status: "succeeded", endHoursAgo: 20 },
        { jobid: 2, status: "succeeded", endHoursAgo: 20 },
      ],
    });
    const since = Date.now() - 2 * 3_600_000;
    // The ongoing signal alone would pass; the rollout gate must not.
    assert.deepEqual(evaluateExecutions(readExecutions()), []);
    const failures = evaluateExecutions(readExecutions(), { since });
    assert.equal(failures.length, 2);
    assert.match(failures[0], /before the deploy window opened at .*; wait for the next scheduled run/);
  });

  it("refuses a run with no start time in rollout mode", () => {
    // A missing start_time must not fall back to end_time: a run that ended
    // today could have started before the registration.
    const since = Date.parse("2026-12-10T04:00:00Z");
    const failures = evaluateExecutions(
      {
        now: "2026-12-10T06:00:00Z",
        jobs: RETENTION_JOBS.map((job) => ({
          jobname: job.jobname,
          status: "succeeded",
          startTime: null,
          endTime: "2026-12-10T05:30:00Z",
          command: job.command,
          database: DATABASE,
          username: ROLE,
          registeredDatabase: DATABASE,
          registeredUsername: ROLE,
        })),
      },
      { since },
    );
    assert.deepEqual(failures, [
      "norfold-expire-deletion-requests succeeded but recorded no start time",
      "norfold-prune-deletion-requests succeeded but recorded no start time",
    ]);
  });

  it("parses --since as a timestamp and refuses anything else", () => {
    assert.equal(parseSince("2026-12-10T04:00:00Z"), Date.parse("2026-12-10T04:00:00Z"));
    assert.equal(parseSince("1796856000"), 1796856000 * 1000);
    assert.equal(parseSince("1796856000000"), 1796856000000);
    assert.throws(() => parseSince(undefined), /--since <ISO timestamp>/);
    assert.throws(() => parseSince("  "), /--since <ISO timestamp>/);
    assert.throws(() => parseSince("yesterday"), /not a timestamp: yesterday/);
  });
});

describe("re-registration is atomic against a failing scheduler", () => {
  const MIGRATION = readFileSync(
    "supabase/migrations/20261210040000_deletion_request_retention_atomic.sql",
    "utf8",
  );

  function seedPrevious() {
    runPsql(`
      truncate cron.job, cron.job_run_details;
      delete from cron.stub_control;
      insert into cron.job (jobid, schedule, command, jobname) values
        (41, '0 1 * * *', 'select 1', ${quote(EXPIRE.jobname)}),
        (42, '0 2 * * *', 'select 2', ${quote(PRUNE.jobname)});
    `);
  }

  function previousRows() {
    return JSON.parse(psqlJson(registrationQuery())).jobs
      .sort((a, b) => Number(a.jobid) - Number(b.jobid))
      .map((job) => [job.jobid, job.jobname, job.schedule, job.command]);
  }

  it("keeps the previous registrations when the second schedule fails", () => {
    // The re-audit's failure path: a rerun must never remove two working jobs
    // and then fail to register their replacements.
    seedPrevious();
    runPsql(`insert into cron.stub_control (fail_on, fail_times, seen) values (${quote(PRUNE.jobname)}, 1, 0);`);
    assert.throws(() => runPsql(MIGRATION), /stub: cron\.schedule failed/);
    assert.deepEqual(previousRows(), [
      [41, EXPIRE.jobname, "0 1 * * *", "select 1"],
      [42, PRUNE.jobname, "0 2 * * *", "select 2"],
    ]);
  });

  it("upserts both jobs in place, keeping their ids, on a clean run", () => {
    seedPrevious();
    assert.doesNotThrow(() => runPsql(MIGRATION));
    const rows = readRegistration();
    assert.deepEqual(evaluateRegistration(rows), []);
    assert.deepEqual(
      rows.jobs.sort((a, b) => Number(a.jobid) - Number(b.jobid)).map((job) => [job.jobid, job.jobname]),
      [
        [41, EXPIRE.jobname],
        [42, PRUNE.jobname],
      ],
    );
  });

  it("restores the registered database on an existing row", () => {
    // Upstream cron.schedule() updates schedule, command and database. The
    // upsert fixture starts with the right database, so deleting the database
    // assignment would still pass; seed a stale one to require the update.
    seedPrevious();
    runPsql("update cron.job set database = 'stale_db' where jobid = 41;");
    assert.doesNotThrow(() => runPsql(MIGRATION));
    const rows = readRegistration();
    const expire = rows.jobs.find((job) => job.jobname === EXPIRE.jobname);
    assert.equal(Number(expire.jobid), 41);
    assert.equal(expire.database, DATABASE);
    assert.deepEqual(evaluateRegistration(rows).filter((f) => f.includes(EXPIRE.jobname)), []);
  });

  it("leaves a paused job paused, which the registration check then names", () => {
    // Upstream cron.schedule() updates schedule, command and database only, so
    // a paused job stays paused while the migration's id readback still passes.
    // The health check is the thing that has to name it; this pins that pairing.
    seedPrevious();
    runPsql("update cron.job set active = false where jobid = 41;");
    assert.doesNotThrow(() => runPsql(MIGRATION));
    const rows = readRegistration();
    const expire = rows.jobs.find((job) => job.jobname === EXPIRE.jobname);
    assert.equal(Number(expire.jobid), 41);
    assert.equal(expire.active, false);
    assert.match(
      evaluateRegistration(rows).join("\n"),
      /norfold-expire-deletion-requests is inactive/,
    );
  });
});
