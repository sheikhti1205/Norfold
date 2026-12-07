/**
 * Static guard for the public deletion-intake admission bound (NF-FRESH-007).
 *
 * No database, no network: the migration, the Edge Function and the client
 * service are parsed and the properties that keep the bound honest are
 * asserted. Engine proof for the RPCs lives in
 * supabase/tests/verify_20261207160000_deletion_intake_admission.sql; this is
 * the guard that runs everywhere.
 *
 * It asserts SHAPE, not prose: comments are stripped before matching.
 *
 * Run: node --test supabase/tests/deletion_intake_admission_policy.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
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

const MIGRATION = "supabase/migrations/20261207160000_deletion_intake_admission.sql";
const FUNCTION = "supabase/functions/account-deletion-request/index.ts";
const FUNCTION_TEST = "supabase/functions/account-deletion-request/index.test.ts";
const CLIENT = "apps/mobile/src/services/accountDeletionRequest.ts";
const SCREEN = "apps/mobile/src/screens/DeleteAccountRequest.tsx";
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

describe("the counters are private and content-free", () => {
  it("stores a bucket and a time, and nothing about a person", () => {
    const table = code.slice(
      code.indexOf("create table if not exists public.deletion_intake_admissions"),
      code.indexOf("alter table public.deletion_intake_admissions enable row level security"),
    );
    assert.match(table, /bucket_kind text not null check \(bucket_kind in \('GLOBAL', 'SOURCE'\)\)/i);
    assert.match(table, /bucket_key text not null/i);
    assert.match(table, /admitted_at timestamptz not null default clock_timestamp\(\)/i);
    assert.doesNotMatch(table, /\b(email|address|reason|payload|content|user_id)\b/i,
      "no field can carry an address or request content");
  });

  it("is RLS-only with no grant at all, including the service role", () => {
    assert.match(flat, /alter table public\.deletion_intake_admissions enable row level security;/i);
    assert.match(
      flat,
      /revoke all on table public\.deletion_intake_admissions from public, anon, authenticated, service_role;/i,
    );
    assert.doesNotMatch(flat, /grant (select|insert|update|delete) on table public\.deletion_intake_admissions/i);
    assert.doesNotMatch(code, /create policy [a-z_]+ on public\.deletion_intake_admissions/i);
    assert.doesNotMatch(code, /insert into public\.account_deletion_requests/i,
      "admission never writes the request itself");
  });

  it("keeps the hash salt out of every client and the service role", () => {
    assert.match(flat, /create table if not exists public\.deletion_intake_secrets/i);
    assert.match(flat, /salt bytea not null/i);
    assert.match(
      flat,
      /values \(true, decode\(replace\(gen_random_uuid\(\)::text \|\| gen_random_uuid\(\)::text, '-', ''\), 'hex'\)\)/i,
      "32 salt bytes come from core gen_random_uuid, so the NOSUPERUSER replay needs no USAGE on the extensions schema",
    );
    assert.match(
      flat,
      /revoke all on table public\.deletion_intake_secrets from public, anon, authenticated, service_role;/i,
    );
    assert.doesNotMatch(flat, /grant (select|insert|update|delete) on table public\.deletion_intake_secrets/i);
  });

  it("has one published source for the numbers", () => {
    const { body, header } = functionBody("create or replace function public.norfold_deletion_intake_limits()");
    assert.match(header, /immutable/i);
    assert.match(body, /select 60, 60, 5;/i);
    assert.match(flat, /grant execute on function public\.norfold_deletion_intake_limits\(\) to anon, authenticated;/i);
    assert.doesNotMatch(body, /from public\./i, "the limits read no table");
  });
});

describe("admission is server-authoritative", () => {
  it("is a definer RPC with a pinned search_path, service_role only", () => {
    const { header } = functionBody("create or replace function public.norfold_admit_deletion_request(");
    assert.match(header, /security definer/i);
    assert.match(header, /set search_path = public, pg_temp/i);
    assert.match(
      flat,
      /revoke all on function public\.norfold_admit_deletion_request\(text\) from public, anon, authenticated;/i,
    );
    assert.match(
      flat,
      /grant execute on function public\.norfold_admit_deletion_request\(text\) to service_role;/i,
    );
  });

  it("counts under one lock and prunes expired rows before it counts", () => {
    const { body } = functionBody("create or replace function public.norfold_admit_deletion_request(");
    assert.match(body, /perform pg_advisory_xact_lock\(hashtextextended\('norfold_deletion_intake:global', 0\)\);/i);
    assert.match(body, /delete from public\.deletion_intake_admissions\s+where admitted_at < clock_timestamp\(\) - v_retention;/i);
    assert.ok(body.indexOf("delete from public.deletion_intake_admissions") < body.indexOf("select count(*) into v_count"),
      "expiry runs before either count");
  });

  it("bounds the aggregate and one source, and refuses without writing", () => {
    const { body } = functionBody("create or replace function public.norfold_admit_deletion_request(");
    assert.match(body, /if v_count >= v_limits\.global_per_window then\s+return 'GLOBAL_LIMIT';/i);
    assert.match(body, /if v_count >= v_limits\.source_per_window then\s+return 'SOURCE_LIMIT';/i);
    const refuse = body.indexOf("return 'GLOBAL_LIMIT'");
    const insert = body.indexOf("insert into public.deletion_intake_admissions");
    assert.ok(refuse >= 0 && insert > refuse, "both refusals precede the insert");
    assert.match(body, /values \('GLOBAL', 'ALL'\);/i);
  });

  it("stores the source only as a salted HMAC, never as an address", () => {
    const { body } = functionBody("create or replace function public.norfold_admit_deletion_request(");
    assert.match(body, /v_key := encode\(extensions\.hmac\(convert_to\(v_source, 'UTF8'\), v_salt, 'sha256'\), 'hex'\);/i);
    assert.match(body, /v_source !~ '\^\[0-9a-fA-F:\.\]\+\$'/i);
    assert.doesNotMatch(body, /v_key := v_source/i);
    assert.doesNotMatch(body, /bucket_key\s*,\s*admitted_at\)\s*values \('SOURCE', v_source/i);
  });

  it("cannot become an account-existence oracle", () => {
    const { body } = functionBody("create or replace function public.norfold_admit_deletion_request(");
    assert.doesNotMatch(body, /from public\.users|from auth\.users|auth\.admin/i);
    assert.doesNotMatch(body, /norfold_file_account_deletion_request/i);
    assert.match(body, /return 'ADMITTED';/i);
  });

  it("exposes the queue age only to a holder of data_delete", () => {
    const { body } = functionBody("create or replace function public.norfold_staff_deletion_intake_status()");
    assert.match(body, /if not public\.norfold_can\('data_delete'\) then\s+raise exception 'not authorised' using errcode = '42501';/i);
    assert.match(body, /where r\.status in \('PENDING', 'IN_PROGRESS'\)/i);
    assert.doesNotMatch(body, /\bemail\b|\breason\b/i, "no address or reason leaves the table");
    assert.match(flat, /grant execute on function public\.norfold_staff_deletion_intake_status\(\) to authenticated;/i);
    assert.match(flat, /revoke all on function public\.norfold_staff_deletion_intake_status\(\) from public, anon;/i);
  });
});

describe("the Edge Function admits before it files", () => {
  const fn = read(FUNCTION);

  it("calls the admission RPC and refuses a non-ADMITTED answer", () => {
    assert.match(fn, /admission = await store\.admit\(deletionRequestSource\(req\)\);/);
    assert.match(fn, /admission\?\.data === "SOURCE_LIMIT" \|\| admission\?\.data === "GLOBAL_LIMIT"/);
    assert.match(fn, /if \(admission\?\.data !== "ADMITTED"\)/);
    const admitAt = fn.indexOf("store.admit(");
    const fileAt = fn.indexOf("store.file(");
    assert.ok(admitAt > 0 && fileAt > admitAt, "the gate runs before the write");
  });

  it("fails closed on a failed or unreadable admission", () => {
    assert.match(fn, /if \(admission\?\.error\) return corsJson\(\{ error: "request unavailable" \}, 503\);/);
    const limitAt = fn.indexOf('admission?.data === "SOURCE_LIMIT"');
    const unreadableAt = fn.indexOf('admission?.data !== "ADMITTED"');
    assert.ok(limitAt > 0 && unreadableAt > limitAt, "only an explicit limit word is a 429");
    assert.match(fn, /return corsJson\(\{ error: "request unavailable" \}, 503\);/);
  });

  it("answers a refusal with 429 and a Retry-After, not another success", () => {
    assert.match(fn, /429,\s*\{ "Retry-After": String\(RETRY_AFTER_SECONDS\) \}/);
    assert.match(fn, /export const RETRY_AFTER_SECONDS = 3600;/);
  });

  it("passes only an IP-shaped first hop, so the aggregate bound is the one that holds", () => {
    assert.match(fn, /x-forwarded-for/);
    assert.match(fn, /\^\[0-9a-fA-F:\.\]\+\$/);
    assert.match(fn, /return candidate\.length > 0 && candidate\.length <= 64/);
  });

  it("has tests for the refusal, the fail-closed read and the source hop", () => {
    const test = read(FUNCTION_TEST);
    assert.match(test, /refuses an over-limit request with 429 and files nothing/);
    assert.match(test, /an unreadable admission status fails closed as 503/);
    assert.match(test, /admits against the first forwarded address and nothing else/);
  });
});

describe("the client tells the truth about a refusal", () => {
  it("reports a 429 as a wait, not as a connection problem", () => {
    const client = read(CLIENT);
    assert.match(client, /context\?\.status === 429/);
    assert.match(client, /new ApiError\("Too many requests right now\. Try again in an hour\.", 429\)/);
    assert.match(client, /new ApiError\("We couldn't send your request\. Check your connection and try again\.", 503\)/);
  });

  it("publishes the same acknowledgement and the limits on the page", () => {
    const screen = read(SCREEN);
    assert.match(screen, /at most 60\s+requests an hour across the service, and 5 an hour from one connection/);
    assert.doesNotMatch(screen, /account (exists|was found|not found)/i,
      "the page never reveals whether an address has an account");
  });
});

describe("the migration is forward-only and wired into CI", () => {
  it("changes no applied table and runs one transaction", () => {
    assert.match(source, /^\s*begin;/im);
    assert.match(source, /commit;\s*$/im);
    assert.doesNotMatch(code, /drop\s+(table|column|function)\s+(if\s+exists\s+)?public\./i);
    assert.doesNotMatch(code, /\btruncate\b/i);
    assert.doesNotMatch(code, /\bexecute\s+format\s*\(/i, "no assembled DDL");
  });

  it("keeps the client's advertised schema stamp on the newest migration", () => {
    const caps = read(CAPABILITIES);
    assert.ok(NEWEST_MIGRATION, "at least one 14-digit migration prefix exists");
    assert.ok(
      caps.includes(`BACKEND_SCHEMA_VERSION = "${NEWEST_MIGRATION}"`),
      `BACKEND_SCHEMA_VERSION is ${NEWEST_MIGRATION}`,
    );
  });

  it("runs its engine probe and this guard in CI", () => {
    const ci = read(CI);
    assert.ok(ci.includes("--probe supabase/tests/verify_20261207160000_deletion_intake_admission.sql"),
      "the behavioral probe is applied");
    assert.ok(ci.includes("node --test supabase/tests/deletion_intake_admission_policy.test.mjs"),
      "this guard runs in the same job");
  });
});
