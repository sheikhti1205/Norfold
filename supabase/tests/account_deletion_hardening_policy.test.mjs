/**
 * Static guard for the 10 December account-deletion hardening
 * (20261210030000_account_deletion_hardening.sql applied, forwarded by
 * 20261210050000_account_deletion_hardening_forward.sql, findings
 * A01/A02/A03/A09) and the retention re-registration
 * (20261210040000_deletion_request_retention_atomic.sql, finding A08).
 *
 * It asserts EXECUTABLE shape, not prose. The behavioural proof lives in
 * supabase/tests/verify_20261210030000_account_deletion_hardening.sql on the
 * disposable chain; this file runs everywhere, including where no engine does.
 *
 * Run: node --test supabase/tests/account_deletion_hardening_policy.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { RETENTION_JOBS } from "../../scripts/cron-retention-health.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, "..", "migrations");
const RUNBOOK_PATH = join(HERE, "..", "..", "docs", "runbooks", "account-deletion.md");

const HARDENING_PATH = join(MIGRATIONS, "20261210050000_account_deletion_hardening_forward.sql");
const RETENTION_PATH = join(MIGRATIONS, "20261210040000_deletion_request_retention_atomic.sql");

const hardening = readFileSync(HARDENING_PATH, "utf8");
const retention = readFileSync(RETENTION_PATH, "utf8");
const runbook = readFileSync(RUNBOOK_PATH, "utf8");

/** Executable lines only: a `--` comment that mentions a call must not count as
 * one, so these counts describe what the migration runs. */
function executable(sql) {
  return sql
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

/** The declaration block of one function, up to its closing `$$;`. */
function functionBody(sql, name) {
  const start = sql.indexOf(`function public.${name}`);
  assert.ok(start >= 0, `${name} is declared`);
  const end = sql.indexOf("$$;", start);
  assert.ok(end > start, `${name} is closed`);
  return sql.slice(start, end);
}

const beginPurge = functionBody(hardening, "norfold_staff_begin_deletion_purge");
const beginAdmission = functionBody(hardening, "norfold_begin_account_deletion");
const verifyRequest = functionBody(hardening, "norfold_staff_verify_deletion_request");
const revokeVerification = functionBody(hardening, "norfold_staff_revoke_deletion_verification");
const finishPurge = functionBody(hardening, "norfold_staff_finish_deletion_purge");
const recordProgress = functionBody(hardening, "norfold_staff_record_purge_progress");
const complete = functionBody(hardening, "norfold_staff_complete_deletion_request");
const reject = functionBody(hardening, "norfold_staff_reject_deletion_request");
const release = functionBody(hardening, "norfold_staff_release_deletion_request");
const storageAccount = functionBody(hardening, "norfold_storage_account");
const storageGuard = functionBody(hardening, "norfold_guard_storage_account_write");
const profileGuard = functionBody(hardening, "norfold_guard_profile_insert");
const pendingReader = functionBody(hardening, "norfold_account_deletion_pending");

describe("A03 the final-write fence covers every swept namespace", () => {
  it("maps all six key regimes and refuses a key with no owner", () => {
    for (const bucket of [
      "norfold-images",
      "norfold-comment-media",
      "norfold-report-media",
      "norfold-chat-files",
      "norfold-feedback-attachments",
    ]) {
      assert.ok(storageAccount.includes(`'${bucket}'`), `the owner mapping sees ${bucket}`);
      assert.match(storageGuard, new RegExp(`'${bucket}'`), `the fail-closed list sees ${bucket}`);
    }
    assert.match(storageAccount, /split_part\(p_name, '\/', 2\)/, "the avatar and chat-file regimes read segment 2");
    assert.match(storageGuard, /new_account is null/, "an unmapped key inside a fenced bucket fails closed");
    assert.match(storageGuard, /account required for storage write/, "the fail-closed sentence");
  });

  it("still lets a removal through, so the sweep itself can finish", () => {
    assert.match(storageGuard, /is_delete_marker/);
    assert.match(storageGuard, /archived_at/);
    assert.ok(
      storageGuard.indexOf("is_delete_marker") < storageGuard.indexOf("account deletion prevents storage writes"),
      "the removal exit runs before the fence check",
    );
  });

  it("keeps the mapping and the trigger away from clients", () => {
    assert.match(hardening, /revoke all on function public\.norfold_storage_account\(text, text\) from public, anon, authenticated;/);
    assert.match(hardening, /revoke all on function public\.norfold_guard_storage_account_write\(\) from public, anon, authenticated;/);
    assert.match(storageAccount, /set search_path = ''/);
    assert.match(storageGuard, /security definer set search_path = ''/);
  });
});

describe("A02 a signed-in account mid-deletion is detectable and cannot regain a profile", () => {
  it("answers only for the caller", () => {
    assert.match(pendingReader, /auth\.uid\(\)/);
    assert.match(pendingReader, /from public\.account_deletion_fences/);
    assert.match(pendingReader, /security definer/);
    assert.match(pendingReader, /set search_path = public, pg_temp/);
    assert.match(hardening, /revoke all on function public\.norfold_account_deletion_pending\(\) from public, anon;/);
    assert.match(hardening, /grant execute on function public\.norfold_account_deletion_pending\(\) to authenticated;/);
  });

  it("guards the profile INSERT boundary, not just the client RPC", () => {
    assert.match(profileGuard, /pg_advisory_xact_lock/);
    assert.match(profileGuard, /exists \(select 1 from public\.account_deletion_fences f where f\.user_id = new\.id\)/);
    assert.match(profileGuard, /raise exception 'account deletion is pending' using errcode = '42501'/);
    assert.match(profileGuard, /security definer set search_path = public, pg_temp/);
    assert.match(hardening, /create trigger norfold_guard_profile_insert\s+before insert on public\.users/);
    assert.match(hardening, /revoke all on function public\.norfold_guard_profile_insert\(\) from public, anon, authenticated;/);
  });
});

describe("A01 a verified web request can be purged by staff, with receipts", () => {
  it("resolves the account through the same admission as self-service", () => {
    assert.match(beginPurge, /for update/);
    assert.match(beginPurge, /status <> 'IN_PROGRESS'/);
    assert.match(beginPurge, /v_assigned is distinct from v_actor/);
    assert.match(beginPurge, /v_verified is null/);
    assert.match(beginPurge, /perform public\.norfold_begin_account_deletion\(v_uid\)/);
    assert.match(beginPurge, /purge_account_id = v_uid/);
    assert.match(beginPurge, /'DELETION_REQUEST_PURGE_STARTED'/);
    assert.match(beginPurge, /'already_deleted'/);
  });

  it("fails closed when the profile is gone without a reservation or a verified binding", () => {
    assert.match(
      beginPurge,
      /not exists \(select 1 from public\.account_deletion_fences f where f\.user_id = v_uid\)[\s\S]*not exists \(select 1 from public\.users u where u\.id = v_uid\)[\s\S]*v_verified_uid is distinct from v_uid/,
    );
    assert.match(beginPurge, /account profile is already gone and no deletion reservation exists/);
  });

  it("admits an Auth-only account: identity alone is a valid account", () => {
    assert.match(beginAdmission, /not exists\(select 1 from public\.users where id=p_user_id\)\s*\n\s*and not exists\(select 1 from auth\.users where id::text=p_user_id\)/);
    assert.match(
      beginPurge,
      /v_verified_uid is distinct from v_uid\s*\n\s*or not exists \(select 1 from auth\.users a where a\.id::text = v_uid\)/,
    );
  });

  it("refuses a staff member's own account before privileges are removed", () => {
    assert.match(beginPurge, /if v_uid = v_actor then/);
    assert.match(beginPurge, /a staff member cannot purge their own account; hand the case to another holder/);
    assert.ok(
      beginPurge.indexOf("a staff member cannot purge their own account")
        < beginPurge.indexOf("perform public.norfold_begin_account_deletion"),
      "the self check runs before admission strips the caller's capability",
    );
  });

  it("completes only when BOTH rows are absent, and records the proof", () => {
    assert.match(finishPurge, /exists \(select 1 from public\.users u where u\.id = v_uid\)/);
    assert.match(finishPurge, /exists \(select 1 from auth\.users a where a\.id::text = v_uid\)/);
    assert.match(finishPurge, /raise exception 'account deletion is not complete' using errcode = '55000'/);
    assert.ok(
      finishPurge.indexOf("account deletion is not complete") < finishPurge.indexOf("set status = 'COMPLETED'"),
      "the absence check runs before the case is closed",
    );
    assert.match(finishPurge, /v_storage := coalesce\(v_storage, 0\);/);
    assert.doesNotMatch(finishPurge, /\+ p_storage_removed/);
    assert.match(finishPurge, /purge_storage_removed = v_storage/);
    assert.match(finishPurge, /purge_profile_deleted = true/);
    assert.match(finishPurge, /purge_auth_deleted = true/);
    assert.match(finishPurge, /purge_finished_at = clock_timestamp\(\)/);
  });

  it("replays a finish whose response was lost instead of reporting a conflict", () => {
    assert.match(finishPurge, /if v_status = 'COMPLETED' then/);
    assert.match(finishPurge, /jsonb_build_object\('status', 'completed', 'uid', v_uid,/);
    assert.match(beginPurge, /'status', 'completed'/);
  });

  it("keeps stage receipts durable and monotonic", () => {
    assert.match(recordProgress, /for update/);
    assert.match(recordProgress, /v_storage := greatest\(coalesce\(v_storage, 0\), p_storage_removed\)/);
    assert.match(recordProgress, /v_profile := not exists \(select 1 from public\.users u where u\.id = v_uid\)/);
    assert.match(recordProgress, /v_auth := not exists \(select 1 from auth\.users a where a\.id::text = v_uid\)/);
    assert.match(recordProgress, /only the holder can record purge progress/);
    assert.match(recordProgress, /v_uid is null/);
    assert.match(beginPurge, /'storage_removed', coalesce\(v_storage, 0\)/);
  });

  it("binds the account verification resolved and refuses a moved address", () => {
    assert.match(hardening, /add column if not exists verified_user_id text/);
    assert.match(verifyRequest, /verified_user_id = v_uid/);
    assert.match(verifyRequest, /if v_matches <> 1 then\s+v_uid := null;/);
    assert.match(beginPurge, /r\.verified_user_id/);
    assert.match(beginPurge, /v_uid is distinct from v_verified_uid/);
    assert.match(beginPurge, /the verified account could not be identified; verify the request again/);
    assert.match(beginPurge, /the verified account no longer matches this address; verify the request again/);
  });

  it("can revoke a verification that can no longer be acted on, then verify again", () => {
    // Admission tells staff to verify again; the verifier refuses a set
    // verified_at. Without this transition that sentence is a dead end.
    assert.match(revokeVerification, /for update/);
    assert.match(revokeVerification, /only the holder can verify this request/);
    assert.match(revokeVerification, /r\.purge_account_id/);
    assert.match(revokeVerification, /v_purge_id is not null/);
    assert.match(revokeVerification, /account deletion has started; finish or hand off the purge instead of re-verifying it/);
    assert.match(revokeVerification, /set verified_at = null/);
    assert.match(revokeVerification, /verification_method = null/);
    assert.match(revokeVerification, /verified_user_id = null/);
    assert.match(revokeVerification, /'DELETION_REQUEST_VERIFICATION_REVOKED'/);
    assert.ok(
      revokeVerification.indexOf("v_purge_id is not null") < revokeVerification.indexOf("set verified_at = null"),
      "the admitted-purge refusal runs before the verification is cleared",
    );
  });

  it("keeps the self-service completion honest too", () => {
    assert.match(complete, /lower\(btrim\(coalesce\(a\.email, ''\)\)\) = v_email_key/);
    assert.match(complete, /lower\(btrim\(coalesce\(u\.email, ''\)\)\) = v_email_key/);
    assert.match(complete, /r\.verified_user_id/);
    assert.match(complete, /where a\.id::text = v_verified_uid/);
    assert.match(complete, /account still exists; purge it before completing the request/);
  });

  it("cannot reject an admitted purge into a stranded fence", () => {
    assert.match(reject, /r\.purge_account_id into v_status, v_purge_id/);
    assert.match(reject, /if v_purge_id is not null then/);
    assert.match(reject, /account deletion has started; finish or hand off the purge instead of rejecting it/);
    assert.match(release, /r\.purge_account_id/);
    assert.match(release, /if v_purge_id is not null then/);
    assert.match(release, /jsonb_build_object\('status', 'IN_PROGRESS', 'purge_started', true\)/);
    assert.match(hardening, /create unique index if not exists account_deletion_requests_active_purge/);
    assert.match(hardening, /where purge_account_id is not null and status = 'IN_PROGRESS'/);
    assert.match(beginPurge, /another deletion case is already purging this account/);
  });

  it("grants each RPC to authenticated only, over a pinned search_path", () => {
    for (const [signature, body] of [
      ["norfold_staff_begin_deletion_purge(uuid)", beginPurge],
      ["norfold_staff_finish_deletion_purge(uuid, integer)", finishPurge],
      ["norfold_staff_record_purge_progress(uuid, integer, boolean, boolean)", recordProgress],
      ["norfold_staff_complete_deletion_request(uuid, text)", complete],
      ["norfold_staff_reject_deletion_request(uuid, text)", reject],
      ["norfold_staff_release_deletion_request(uuid)", release],
      ["norfold_staff_revoke_deletion_verification(uuid)", revokeVerification],
    ]) {
      assert.match(body, /security definer/);
      assert.match(body, /set search_path = public, pg_temp/);
      assert.ok(
        hardening.includes(`revoke all on function public.${signature} from public, anon;`),
        `${signature}: anon revoked`,
      );
      assert.ok(
        hardening.includes(`grant execute on function public.${signature} to authenticated;`),
        `${signature}: authenticated granted`,
      );
    }
  });
});

describe("A09 closure never copies operator free text into the audit log", () => {
  it("completion writes a fixed code", () => {
    assert.match(
      complete,
      /'DELETION_REQUEST_COMPLETED',\s*'account_deletion_request',\s*p_id::text,\s*'deletion_request_completed'/,
    );
    assert.doesNotMatch(complete, /p_note\)/);
  });

  it("rejection writes a fixed code and clears any reason", () => {
    assert.match(
      reject,
      /'DELETION_REQUEST_REJECTED',\s*'account_deletion_request',\s*p_id::text,\s*'deletion_request_rejected'/,
    );
    assert.match(reject, /resolution_note = null/);
    assert.doesNotMatch(reject, /p_reason\)/);
  });

  it("minimises the terminal row in the same transaction", () => {
    assert.ok(complete.indexOf("norfold_minimise_deletion_request(p_id)") > complete.indexOf("status = 'COMPLETED'"));
    assert.ok(reject.indexOf("norfold_minimise_deletion_request(p_id)") > reject.indexOf("status = 'REJECTED'"));
  });
});

describe("A08 retention jobs are re-registered atomically", () => {
  it("never unschedules first, so a failure leaves the live jobs alone", () => {
    assert.doesNotMatch(retention, /cron\.unschedule/i);
    assert.match(retention, /if to_regclass\('cron\.job'\) is null then/);
    assert.match(retention, /raise warning 'cron\.job is not visible/);
  });

  it("upserts each job by name and reads the registration back", () => {
    const sql = executable(retention);
    assert.equal((sql.match(/cron\.schedule\(/g) ?? []).length, 4, "two names, each scheduled twice");
    assert.equal(
      (sql.match(/'norfold-expire-deletion-requests'/g) ?? []).length,
      2,
      "the expiry job is scheduled and read back",
    );
    assert.equal(
      (sql.match(/'norfold-prune-deletion-requests'/g) ?? []).length,
      2,
      "the prune job is scheduled and read back",
    );
    assert.match(retention, /v_expire_again is distinct from v_expire/);
    assert.match(retention, /v_prune_again is distinct from v_prune/);
    assert.match(retention, /v_expire = v_prune/);
  });

  it("registers the same commands the runbook describes", () => {
    const sql = executable(retention);
    assert.equal(
      (sql.match(/select public\.norfold_staff_expire_deletion_requests\(90\)/g) ?? []).length,
      2,
    );
    assert.equal(
      (sql.match(/select public\.norfold_staff_prune_deletion_requests\(365\)/g) ?? []).length,
      2,
    );
  });

  it("is proven after the push by a check the runbook documents", () => {
    // The deploy check compares the scheduler's own rows, so it and the
    // runbook must not drift apart: the schedule the operator reads and the
    // schedule the check enforces are the same two strings.
    for (const job of RETENTION_JOBS) {
      const [minute, hour] = job.schedule.split(" ");
      const clock = `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`;
      const line = runbook.split(/\r?\n/).find((candidate) => candidate.includes(clock));
      assert.ok(runbook.includes(`\`${job.jobname}\``), `the runbook names ${job.jobname}`);
      assert.ok(runbook.includes(job.command), `the runbook states the command for ${job.jobname}`);
      assert.ok(line, `the runbook states ${clock}`);
      assert.match(line, /UTC/, `the runbook states ${clock} in UTC`);
    }
    assert.match(runbook, /node scripts\/cron-retention-health\.mjs --registration/);
    assert.match(runbook, /node scripts\/cron-retention-health\.mjs --rollout --since/);
    assert.match(runbook, /node scripts\/cron-retention-health\.mjs --execution/);
  });
});

const RECEIPT_PATH = join(MIGRATIONS, "20261211000000_deletion_purge_receipt_integrity.sql");
const receiptMigration = readFileSync(RECEIPT_PATH, "utf8");
const receiptSql = executable(receiptMigration);

describe("B03/B04 the purge receipt cannot be minted by a holder", () => {
  it("adds the durable confidence columns", () => {
    assert.match(receiptSql, /add column if not exists purge_storage_uncertain boolean not null default false/);
    assert.match(receiptSql, /add column if not exists purge_sweep_inflight boolean not null default false/);
  });

  it("keeps the count lane off every client role", () => {
    assert.match(
      receiptSql,
      /revoke all on function public\.norfold_worker_record_purge_progress\(uuid, text, integer, text\)\s+from public, anon, authenticated;/,
    );
    assert.match(
      receiptSql,
      /grant execute on function public\.norfold_worker_record_purge_progress\(uuid, text, integer, text\)\s+to service_role, postgres;/,
    );
  });

  it("never writes a count from the holder lane", () => {
    const holder = functionBody(receiptSql, "norfold_staff_record_purge_progress");
    assert.doesNotMatch(holder, /purge_storage_removed\s*=/, "the holder lane wrote the count");
    assert.match(holder, /purge_storage_uncertain = v_uncertain/, "the holder lane records the doubt");
    assert.match(holder, /storage_count_unverified/, "the holder lane reports that its number was ignored");
  });

  it("scopes the receipt read to the case holder", () => {
    const read = functionBody(receiptSql, "norfold_staff_purge_receipt");
    assert.match(read, /v_assigned is distinct from auth\.uid\(\)::text/);
    assert.doesNotMatch(read, /r\.email|reason|resolution_note/, "the receipt carries no address or free text");
  });

  it("closes the sweep on both completion paths", () => {
    const finish = functionBody(receiptSql, "norfold_staff_finish_deletion_purge");
    assert.match(finish, /coalesce\(v_uncertain, false\) or coalesce\(v_inflight, false\)/);
    assert.match(finish, /purge_sweep_inflight = false/);
    const complete = functionBody(receiptSql, "norfold_staff_complete_deletion_request");
    assert.match(complete, /coalesce\(v_uncertain, false\) or coalesce\(v_inflight, false\)/);
    assert.match(complete, /purge_storage_uncertain = v_uncertain/);
    assert.match(complete, /purge_sweep_inflight = false/);
  });

  it("documents the one supported deploy order", () => {
    assert.match(runbook, /only supported order/);
    assert.match(
      runbook,
      /Deploy `staff-delete-account` first, then push the\s+migration/,
      "the worker must be replaced before the migration, or the old worker can start a purge in the gap",
    );
    assert.match(
      runbook,
      /Wait for the worker deploy to report\s+success before starting the migration push/,
      "the two dispatches share a concurrency group, so the second must not start while the first is queued",
    );
    assert.doesNotMatch(runbook, /Apply the migration first, then deploy/);
    assert.match(receiptMigration, /Deploy order: the worker first, then this migration/);
    assert.doesNotMatch(runbook, /reverse order is safe/i);
    assert.doesNotMatch(receiptMigration, /Both orders are safe/i);
  });

  it("names the same prerequisite in the workflow's staff step", () => {
    // The workflow's staff deploy step is the one an operator actually runs; a
    // stale version here sends the worker out after the wrong migration. Slice
    // to the next step so a later comment cannot satisfy the assertion.
    const workflow = readFileSync(
      join(HERE, "..", "..", ".github", "workflows", "backend-deploy.yml"),
      "utf8",
    );
    const start = workflow.indexOf("name: Deploy staff-delete-account");
    assert.ok(start > 0, "the staff deploy step must exist");
    const rest = workflow.slice(start + "name: Deploy staff-delete-account".length);
    const end = rest.search(/\n\s+- name: /);
    const staffStep = end === -1 ? rest : rest.slice(0, end);
    assert.match(staffStep, /before 20261211000000 is pushed/);
    assert.doesNotMatch(
      staffStep,
      /Deploy only after 20261210030000 is live/,
      "20261210030000 has no service count lane, so that order answers 503 on every purge",
    );
  });

  it("marks pre-existing receipts uncertain instead of trusting the old lane", () => {
    // Nothing else prices a row that existed before this migration: the column
    // default would present an old holder-written count as a verified receipt.
    // A started purge is included because the old worker swept before it wrote,
    // so a sweep killed mid-flight keeps a zero count and looks clean.
    assert.match(
      receiptSql,
      /update public\.account_deletion_requests\s+set purge_storage_uncertain = true\s+where purge_account_id is not null\s+or purge_finished_at is not null\s+or purge_storage_removed > 0;/,
      "every case whose purge started before this migration must read as uncertain",
    );
  });

  it("names the migration the worker actually needs", () => {
    const worker = readFileSync(
      join(HERE, "..", "functions", "staff-delete-account", "index.ts"),
      "utf8",
    );
    assert.match(
      worker,
      /before `20261211000000_deletion_purge_receipt_integrity` is pushed/,
      "the worker header must name the migration its service lane comes from",
    );
    assert.doesNotMatch(
      worker,
      /after `20261210030000_account_deletion_hardening` is live/,
      "the worker header still points at a migration that lacks the service lane",
    );
  });
});

describe("the forward files hold what each applied version actually ran", () => {
  const FORWARD_PATH = join(MIGRATIONS, "20261211100000_deletion_purge_receipt_integrity_forward.sql");
  const COMPLETION_PATH = join(MIGRATIONS, "20261211110000_deletion_request_completion_confidence.sql");

  it("keeps the applied forward file free of the function it never carried", () => {
    // The hosted ledger row for this version records 11 statements, and the
    // completion function was added after the push that applied it. A fresh
    // database and the hosted project must therefore execute the same file, or
    // the tree stops describing production.
    const forward = executable(readFileSync(FORWARD_PATH, "utf8"));
    const created = [...forward.matchAll(/create or replace function public\.(\w+)/g)].map((m) => m[1]);
    assert.deepEqual(
      created,
      ["norfold_staff_record_purge_progress", "norfold_staff_purge_receipt"],
      "20261211100000 must define exactly the two functions its applied text carried",
    );
    assert.doesNotMatch(forward, /norfold_staff_complete_deletion_request/);
  });

  it("carries the completion confidence in the version that reached production", () => {
    const completion = functionBody(
      executable(readFileSync(COMPLETION_PATH, "utf8")),
      "norfold_staff_complete_deletion_request",
    );
    assert.match(completion, /coalesce\(v_uncertain, false\) or coalesce\(v_inflight, false\)/);
    assert.match(completion, /purge_storage_uncertain = v_uncertain/);
    assert.match(completion, /purge_sweep_inflight = false/);
    assert.match(completion, /'storage_uncertain', v_uncertain/);
  });

  it("does not claim the completion function in a header the ledger disagrees with", () => {
    const completion = readFileSync(COMPLETION_PATH, "utf8");
    assert.match(completion, /records 11 statements and no such/);
    assert.doesNotMatch(
      completion,
      /exact total in both the case row and the audit row/,
      "the body it replaces wrote neither the count nor the confidence to the audit row",
    );
  });
});
