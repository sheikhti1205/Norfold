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
  const runRows = runs
    .map(
      (run, index) =>
        `(${run.jobid}, ${index + 1}, ${quote(run.status)}, ${quote(run.returnMessage ?? "")}, ` +
          `now() - interval '${run.endHoursAgo} hours', now() - interval '${run.endHoursAgo} hours')`,
    )
    .join(",\n");
  runPsql(`
begin;
truncate cron.job, cron.job_run_details;
${jobRows ? `insert into cron.job (jobid, schedule, command, database, username, active, jobname)\nvalues\n${jobRows};` : ""}
${runRows ? `insert into cron.job_run_details (jobid, runid, status, return_message, start_time, end_time)\nvalues\n${runRows};` : ""}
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
    const since = Date.parse("2026-12-10T04:00:00Z");
    const failures = evaluateExecutions(
      {
        now: "2026-12-10T06:00:00Z",
        jobs: RETENTION_JOBS.map((job) => ({
          jobname: job.jobname,
          status: "succeeded",
          startTime: null,
          endTime: null,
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
