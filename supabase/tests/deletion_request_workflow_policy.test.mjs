/**
 * Static guard for the public deletion-request workflow (NF-FRESH-009).
 *
 * No database, no network: the migration is parsed and the properties that
 * keep the queue honest are asserted. Engine proof lives in
 * supabase/tests/verify_20261207170000_deletion_request_workflow.sql; this is
 * the guard that runs everywhere.
 *
 * Run: node --test supabase/tests/deletion_request_workflow_policy.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");

/** The newest migration prefix, so a later migration bumps the stamp instead
 *  of breaking this guard on its own. */
const NEWEST_MIGRATION = readdirSync(join(ROOT, "supabase", "migrations"))
  .map((name) => name.match(/^(\d{14})_/)?.[1])
  .filter((prefix) => prefix !== undefined)
  .sort()
  .at(-1);

const MIGRATION = "supabase/migrations/20261207170000_deletion_request_workflow.sql";
const PROBE = "supabase/tests/verify_20261207170000_deletion_request_workflow.sql";
const RUNBOOK = "docs/runbooks/account-deletion.md";
const CI = ".github/workflows/ci.yml";
const CAPABILITIES = "apps/mobile/src/services/appCapabilities.ts";

function stripComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

const source = read(MIGRATION);
const code = stripComments(source);
const flat = code.replace(/\s+/g, " ");

function functionBody(header) {
  const start = code.indexOf(header);
  assert.ok(start >= 0, `${header} is present`);
  const asAt = code.indexOf("as $$", start);
  assert.ok(asAt > start, `${header} declares a body`);
  const bodyStart = asAt + "as $$".length;
  const bodyEnd = code.indexOf("$$;", bodyStart);
  assert.ok(bodyEnd > bodyStart, `${header} closes its body`);
  return { header: code.slice(start, asAt), body: code.slice(bodyStart, bodyEnd) };
}

describe("the request gains a queue state without gaining a deletion path", () => {
  it("adds the workflow columns idempotently", () => {
    for (const column of [
      "assigned_to",
      "assigned_at",
      "verified_at",
      "verification_method",
      "minimised_at",
      "closed_by",
    ]) {
      assert.match(
        code,
        new RegExp(`add column if not exists ${column}\\b`, "i"),
        `${column} is added without a destructive rewrite`,
      );
    }
    assert.match(code, /assigned_to text references public\.users\(id\) on delete set null/i);
    assert.match(code, /closed_by text references public\.users\(id\) on delete set null/i);
    assert.match(
      code,
      /verification_method in \('ACCOUNT_EMAIL_REPLY', 'SECONDARY_CONTACT', 'SIGNED_IN_SELF_SERVICE'\)/i,
    );
    assert.match(code, /\(verified_at is null\) = \(verification_method is null\)/i);
  });

  it("keeps deletion in the authenticated Edge Function", () => {
    assert.doesNotMatch(code, /delete\s+from\s+auth\./i, "no SQL path can delete an auth user");
    assert.doesNotMatch(code, /delete\s+from\s+public\.users/i, "no SQL path can delete a profile");
    assert.match(source, /the authenticated `?delete-account`? Edge/i);
  });

  it("is forward-only and runs one transaction", () => {
    assert.match(source, /^\s*begin;/im);
    assert.match(source, /commit;\s*$/im);
    assert.doesNotMatch(code, /drop\s+(table|column)\s+(if\s+exists\s+)?public\./i);
    assert.doesNotMatch(code, /\btruncate\b/i);
    assert.doesNotMatch(code, /\bexecute\s+format\s*\(/i, "no assembled DDL");
  });
});

describe("every staff action is capability-gated and audited", () => {
  it("gates the queue and each state change on data_delete", () => {
    for (const name of [
      "norfold_staff_deletion_queue",
      "norfold_staff_claim_deletion_request",
      "norfold_staff_release_deletion_request",
      "norfold_staff_verify_deletion_request",
      "norfold_staff_complete_deletion_request",
      "norfold_staff_reject_deletion_request",
    ]) {
      const { body } = functionBody(`create or replace function public.${name}(`);
      assert.match(body, /if not public\.norfold_can\('data_delete'\) then/i, `${name} checks data_delete`);
    }
  });

  it("grants the workflow functions only to authenticated, never anon", () => {
    for (const name of [
      "norfold_staff_deletion_queue",
      "norfold_staff_claim_deletion_request",
      "norfold_staff_release_deletion_request",
      "norfold_staff_verify_deletion_request",
      "norfold_staff_complete_deletion_request",
      "norfold_staff_reject_deletion_request",
    ]) {
      assert.match(
        flat,
        new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to authenticated;`, "i"),
        `${name} is granted to authenticated`,
      );
      assert.match(
        flat,
        new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon;`, "i"),
        `${name} is revoked from public and anon`,
      );
    }
  });

  it("writes one audit row per transition and none of the requester's content", () => {
    assert.equal(
      (code.match(/perform public\.norfold_write_audit\(/g) ?? []).length,
      6,
      "claim, release, verify, complete, reject and expire each audit exactly once",
    );
    assert.doesNotMatch(code, /norfold_write_audit\([^;]*email/i, "no audit payload names the address");
  });

  it("requires verification before completion and only the holder can verify", () => {
    const complete = functionBody("create or replace function public.norfold_staff_complete_deletion_request(");
    assert.match(complete.body, /if v_verified is null then/i);
    assert.match(complete.body, /verify the request before completing it/i);
    const verify = functionBody("create or replace function public.norfold_staff_verify_deletion_request(");
    assert.match(verify.body, /v_assigned is distinct from v_actor/i);
    assert.match(verify.body, /only the holder can verify this request/i);
  });

  it("minimises a terminal row and keeps the audit trail", () => {
    const minimise = functionBody("create or replace function public.norfold_minimise_deletion_request(");
    assert.match(minimise.body, /email = 'redacted-' \|\| left\(id::text, 8\) \|\| '@invalid\.invalid'/i);
    assert.match(minimise.body, /reason = null/i);
    assert.match(minimise.body, /resolution_note = null/i);
    assert.match(minimise.body, /status in \('COMPLETED', 'REJECTED'\)/i);
    assert.match(
      flat,
      /revoke all on function public\.norfold_minimise_deletion_request\(uuid\) from public, anon, authenticated, service_role;/i,
    );
  });

  it("expires an unverified open case and prunes only terminal rows", () => {
    const expire = functionBody("create or replace function public.norfold_staff_expire_deletion_requests(");
    assert.match(expire.body, /verified_at is null/i);
    assert.match(expire.body, /requested_at </i);
    assert.match(expire.body, /DELETION_REQUEST_EXPIRED/);
    const prune = functionBody("create or replace function public.norfold_staff_prune_deletion_requests(");
    assert.match(prune.body, /delete from public\.account_deletion_requests/i);
    assert.match(prune.body, /status in \('COMPLETED', 'REJECTED'\)/i);
    assert.match(prune.body, /resolved_at </i);
    for (const name of [
      "norfold_staff_expire_deletion_requests",
      "norfold_staff_prune_deletion_requests",
    ]) {
      assert.match(
        flat,
        new RegExp(`grant execute on function public\\.${name}\\(integer\\) to service_role;`, "i"),
      );
      assert.match(
        flat,
        new RegExp(`revoke all on function public\\.${name}\\(integer\\) from public, anon, authenticated;`, "i"),
      );
    }
  });

  it("runs both retention functions on a schedule instead of by hand", () => {
    // The functions existed before any job called them, so a promise about
    // deleting data rested on someone remembering to type SQL. Pin the jobs.
    const schedule = stripComments(
      read("supabase/migrations/20261210010000_deletion_request_retention_schedule.sql"),
    ).replace(/\s+/g, " ");
    assert.match(
      schedule,
      /cron\.schedule\(\s*'norfold-expire-deletion-requests'\s*,\s*'41 3 \* \* \*'/i,
    );
    assert.match(
      schedule,
      /cron\.schedule\(\s*'norfold-prune-deletion-requests'\s*,\s*'47 3 \* \* \*'/i,
    );
    assert.match(schedule, /norfold_staff_expire_deletion_requests\(90\)/i);
    assert.match(schedule, /norfold_staff_prune_deletion_requests\(365\)/i);
  });
});

describe("the workflow ships with its proof and its runbook", () => {
  it("advertises the newest migration on the client", () => {
    const caps = read(CAPABILITIES);
    assert.ok(NEWEST_MIGRATION, "at least one 14-digit migration prefix exists");
    assert.ok(
      caps.includes(`BACKEND_SCHEMA_VERSION = "${NEWEST_MIGRATION}"`),
      `BACKEND_SCHEMA_VERSION is ${NEWEST_MIGRATION}`,
    );
  });

  it("runs its engine probe and this guard in CI", () => {
    const ci = read(CI);
    assert.ok(ci.includes(`--probe ${PROBE}`), "the behavioral probe is applied on the chain");
    assert.ok(
      ci.includes("node --test supabase/tests/deletion_request_workflow_policy.test.mjs"),
      "this guard runs in the same job",
    );
  });

  it("documents the operator steps and the retention rules", () => {
    assert.ok(existsSync(join(ROOT, RUNBOOK)), "the runbook exists");
    const runbook = read(RUNBOOK);
    for (const phrase of [
      /claim/i,
      /verify/i,
      /Settings/i,
      /90 days/i,
      /one year|365 days/i,
      /data_delete/i,
      /appeal/i,
      /staging/i,
    ]) {
      assert.match(runbook, phrase, `the runbook covers ${phrase}`);
    }
  });
});
