/**
 * Two-connection storage-fence regression: a Storage write that is already in
 * progress when account deletion is admitted must finish BEFORE the fence is
 * evaluated, and a write that starts afterwards must be refused.
 *
 * The single-transaction probe in
 * `supabase/tests/verify_20261210030000_account_deletion_hardening.sql` can
 * insert before the fence and after it, but it cannot show the lock ordering:
 * an upload holds the per-account advisory lock, so admission waits for it to
 * commit, and only then writes the fence. Without that serialisation an upload
 * could pass the check while the fence was still uncommitted.
 *
 * What this script proves against a disposable local PostgreSQL that has the
 * real migration chain applied:
 *
 *   1. An upload (privileged writer) holds an uncommitted row and the account
 *      lock.
 *   2. `norfold_begin_account_deletion` queues behind it on the lock.
 *   3. After the upload commits, admission fences the account.
 *   4. The pre-admission object still exists (the purge removes it later); a
 *      write that starts after the fence is refused with 42501.
 *
 * Node builtins + psql only, like scripts/roles-lock-concurrency.mjs. Local
 * loopback database only: this is a platform stub, never hosted acceptance
 * evidence.
 *
 * Run: PGHOST=127.0.0.1 PGDATABASE=norfold_sql_test PGUSER=postgres \
 *      node scripts/storage-write-race.mjs
 */
import { spawn, spawnSync } from "node:child_process";
import { assertLocalDatabase } from "./sql-behavior.mjs";

const UID = "00000000-0000-4000-8000-0000000de101";
const EMAIL = "storage-race@example.invalid";
const BUCKET = "norfold-images";
const KEY = `${UID}/race.jpg`;
const HOLD_SECONDS = 5;

const psql = process.env.PSQL ?? "psql";

function env(extra = {}) {
  return { ...process.env, ...extra };
}

/** One synchronous psql run; throws on a non-zero exit. */
function run(sql) {
  const result = spawnSync(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: sql,
    encoding: "utf8",
    env: env(),
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`psql failed (exit ${result.status})\n${result.stderr}`);
  return result.stdout.trim();
}

/** One synchronous psql run whose failure is the assertion. */
function attempt(sql) {
  return spawnSync(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
    input: sql,
    encoding: "utf8",
    env: env(),
    maxBuffer: 8 * 1024 * 1024,
  });
}

/** A single scalar, as text. */
function scalar(sql) {
  const rows = run(sql).split("\n").map((line) => line.trim()).filter(Boolean);
  if (rows.length !== 1) throw new Error(`expected one row, got:\n${rows.join("\n")}`);
  return rows[0];
}

function check(label, actual, expected) {
  if (actual !== expected) {
    console.error(`FAIL ${label}: expected ${expected}, got ${actual}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${label}`);
  }
}

function cleanup() {
  run(`
delete from storage.objects where bucket_id = '${BUCKET}' and name = '${KEY}';
delete from public.admin_audit_log where target_id = '${UID}';
delete from public.account_deletion_fences where user_id = '${UID}';
delete from public.user_role_capabilities where user_id = '${UID}';
delete from public.user_roles where user_id = '${UID}';
delete from public.users where id = '${UID}';
`);
}

assertLocalDatabase(process.env);

// --- arrange -------------------------------------------------------------
cleanup();
run(`
insert into public.users (id, username, email, phone, email_verified, created_at, updated_at)
values ('${UID}', 'storage_race', '${EMAIL}', '+8801710000999', 1, '2020-01-01', '2020-01-01');
`);

// --- act: an upload holds the account lock --------------------------------
const upload = spawn(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
  env: env({ PGAPPNAME: "norfold-storage-u" }),
  stdio: ["pipe", "pipe", "pipe"],
});
const uploadExit = new Promise((resolve) => upload.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0))));
let uploadOut = "", uploadErr = "";
upload.stdout.on("data", (chunk) => { uploadOut += chunk; });
upload.stderr.on("data", (chunk) => { uploadErr += chunk; });
upload.stdin.end(`
begin;
insert into storage.objects (bucket_id, name) values ('${BUCKET}', '${KEY}');
select pg_sleep(${HOLD_SECONDS});
commit;
`);

// Wait until the upload is inside pg_sleep: the insert has run and it holds
// the per-account advisory lock. Matching the backend's wait event is
// deterministic; a sleep would only be a guess.
const uploadDeadline = Date.now() + 20_000;
let holding = false;
while (Date.now() < uploadDeadline) {
  const n = scalar(`
select count(*) from pg_stat_activity
 where application_name = 'norfold-storage-u' and wait_event = 'PgSleep';
`);
  if (n === "1") { holding = true; break; }
  await new Promise((resolve) => setTimeout(resolve, 100));
}
if (!holding) {
  upload.kill("SIGTERM");
  throw new Error("the upload session never reached the lock-holding sleep");
}

// --- act: admission queues behind the upload ------------------------------
const admission = spawn(psql, ["-X", "-q", "-tA", "-v", "ON_ERROR_STOP=1", "-f", "-"], {
  env: env({ PGAPPNAME: "norfold-storage-a" }),
  stdio: ["pipe", "pipe", "pipe"],
});
const admissionExit = new Promise((resolve) => admission.once("close", (code, signal) => resolve(code ?? (signal ? 1 : 0))));
let admissionOut = "", admissionErr = "";
admission.stdout.on("data", (chunk) => { admissionOut += chunk; });
admission.stderr.on("data", (chunk) => { admissionErr += chunk; });
admission.stdin.end(`
set statement_timeout = '20s';
begin;
select public.norfold_begin_account_deletion('${UID}');
commit;
`);

// Admission must actually be WAITING on the account lock. Without this the run
// could pass on a slow machine where admission only started after the upload
// committed, and prove nothing about the ordering.
const admissionDeadline = Date.now() + 15_000;
let queued = false;
while (Date.now() < admissionDeadline) {
  const n = scalar(`
select count(*) from pg_stat_activity
 where application_name = 'norfold-storage-a' and wait_event_type = 'Lock';
`);
  if (n === "1") { queued = true; break; }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

const uploadCode = await uploadExit;
if (uploadCode !== 0) throw new Error(`upload session failed (exit ${uploadCode})\n${uploadErr}\n${uploadOut}`);
const admissionCode = await admissionExit;

// --- assert --------------------------------------------------------------
check("the upload held the account lock while admission waited", String(queued), "true");
check("admission completed after the upload committed", String(admissionCode), "0");
if (admissionCode !== 0) console.error("admission stderr:\n" + admissionErr.trim());

check("admission wrote the fence", scalar(
  `select count(*) from public.account_deletion_fences where user_id = '${UID}';`,
), "1");
check("the pre-admission object survived (the sweep removes it later)", scalar(
  `select count(*) from storage.objects where bucket_id = '${BUCKET}' and name = '${KEY}';`,
), "1");

const late = attempt(`
insert into storage.objects (bucket_id, name) values ('${BUCKET}', '${UID}/late.jpg');
`);
check("a write that starts after the fence is refused", String(late.status !== 0), "true");
check(
  "the refusal is the fence refusal (SQLSTATE 42501)",
  String(/42501/.test(late.stderr) && /account deletion prevents storage writes/.test(late.stderr)),
  "true",
);

// Leave the database as it was found.
cleanup();

if (process.exitCode) console.error("storage write race: FAILED");
else console.log("storage write race: PASS");
