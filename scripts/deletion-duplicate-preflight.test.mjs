import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DUPLICATE_PREFLIGHT_SQL,
  main,
  parsePreflight,
  readPooler,
} from "./deletion-duplicate-preflight.mjs";

const runbook = readFileSync("docs/runbooks/account-deletion.md", "utf8");
const workflow = readFileSync(".github/workflows/backend-deploy.yml", "utf8").replace(/\r\n/g, "\n");

/** A fake target database: one answer per query, in order. */
function fakeDatabase(answers) {
  const queries = [];
  return {
    queries,
    open: async () => (sql) => {
      queries.push(sql);
      if (answers.length === 0) throw Error(`unexpected query: ${sql}`);
      return answers.shift();
    },
  };
}

test("a group names every case bound to the same identity", () => {
  const groups = parsePreflight(
    JSON.stringify([
      {
        purgeAccountId: "uid-1",
        openCases: 2,
        caseIds: ["00000000-0000-4000-9200-000000000001", "00000000-0000-4000-9200-000000000002"],
      },
    ]),
  );
  assert.deepEqual(groups, [
    {
      purgeAccountId: "uid-1",
      openCases: 2,
      caseIds: ["00000000-0000-4000-9200-000000000001", "00000000-0000-4000-9200-000000000002"],
    },
  ]);
});

test("an empty list means the upgrade is clear", () => {
  assert.deepEqual(parsePreflight("[]"), []);
});

test("a broken read is refused, never read as 'no duplicates'", () => {
  for (const output of ["", "   ", "not json", "{}", '[{"purgeAccountId":"uid-1"}]']) {
    assert.throws(() => parsePreflight(output), /preflight/, `refused ${JSON.stringify(output)}`);
  }
});

test("a run that finds duplicates exits non-zero and names account and case ids", async () => {
  const db = fakeDatabase([
    "t\n",
    JSON.stringify([
      { purgeAccountId: "uid-9", openCases: 2, caseIds: ["case-a", "case-b"] },
    ]),
  ]);
  const lines = [];
  const code = await main({}, { open: db.open, log: (line) => lines.push(line) });
  assert.equal(code, 1);
  const text = lines.join("\n");
  assert.match(text, /uid-9/);
  assert.match(text, /case-a, case-b/);
  assert.match(text, /docs\/runbooks\/account-deletion\.md/);
  // The preflight is read-only: no statement may change the target.
  for (const sql of db.queries) {
    assert.doesNotMatch(sql, /^\s*(insert|update|delete|drop|alter|create)\b/i);
  }
});

test("a clear run passes and still performs no write", async () => {
  const db = fakeDatabase(["t\n", "[]\n"]);
  const lines = [];
  const code = await main({}, { open: db.open, log: (line) => lines.push(line) });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /no duplicate open deletion cases/);
  assert.doesNotMatch(db.queries[1], /^\s*(insert|update|delete|drop|alter|create)\b/i);
});

test("a database that predates the table has nothing to reconcile", async () => {
  const db = fakeDatabase(["f\n"]);
  const lines = [];
  const code = await main({}, { open: db.open, log: (line) => lines.push(line) });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /does not exist yet/);
  assert.equal(db.queries.length, 1);
});

test("the tool and the runbook document the same query", () => {
  // Path:line evidence lives next to the behaviour. If either drifts, the
  // preflight and the recovery instructions stop describing the same check.
  for (const sql of [DUPLICATE_PREFLIGHT_SQL, runbook]) {
    assert.match(sql, /from public\.account_deletion_requests/);
    assert.match(sql, /status = 'IN_PROGRESS'/);
    assert.match(sql, /purge_account_id is not null/);
    assert.match(sql, /group by purge_account_id/);
    assert.match(sql, /having count\(\*\) > 1/);
    assert.match(sql, /array_agg\(id order by requested_at\)/);
  }
});

test("the deploy workflow runs the preflight before the first migration push", () => {
  const preflight = workflow.indexOf("node scripts/deletion-duplicate-preflight.mjs");
  const firstPush = workflow.indexOf("supabase db push --linked --skip-vault --yes");
  assert.ok(preflight >= 0, "the preflight step is wired in");
  assert.ok(firstPush > preflight, "the preflight step precedes the first push");

  const stepStart = workflow.lastIndexOf("\n      - name:", preflight);
  const step = workflow.slice(stepStart, preflight);
  // Every lane that can push migrations is covered: the general push and the
  // three narrow repairs all run `db push`.
  assert.match(step, /if: inputs\.push_migrations \|\| inputs\.deploy_device_list/);
  assert.match(step, /inputs\.deploy_chat_media_ack/);
  assert.match(step, /inputs\.deploy_history_peers/);
});

test("the pooler read accepts a list and refuses a missing host", () => {
  assert.deepEqual(
    readPooler([
      { database_type: "PRIMARY", db_host: "aws-0-eu.pooler.supabase.com", db_port: 6543 },
    ]),
    { host: "aws-0-eu.pooler.supabase.com", port: "6543" },
  );
  assert.deepEqual(readPooler({ db_host: "h", db_port: 5432 }), { host: "h", port: "5432" });
  assert.throws(() => readPooler({ db_port: 5432 }), /pooler host/);
});
