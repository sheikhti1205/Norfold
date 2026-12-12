/**
 * Static guard for the UGC policy-acceptance gate (NF-FRESH-003).
 *
 * No database, no network: the migration text and the client label are parsed
 * and the properties that keep the gate honest are asserted. Engine proof for
 * the trigger and the RPCs lives in
 * supabase/tests/verify_20261207130000_policy_acceptance.sql; this is the guard
 * that runs everywhere.
 *
 * It asserts SHAPE, not prose: comments are stripped before matching, so a
 * migration that merely mentions acceptance cannot pass.
 *
 * Run: node --test supabase/tests/policy_acceptance_policy.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path) => readFileSync(join(ROOT, path), "utf8").replace(/\r\n/g, "\n");

const MIGRATION = "supabase/migrations/20261207130000_policy_acceptance.sql";
const MIGRATIONS = "supabase/migrations";
const CLIENT = "apps/mobile/src/services/policyAcceptance.ts";
const CI = ".github/workflows/ci.yml";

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

/**
 * The revision lives in whichever migration last defines the function. A later
 * bump is a new forward migration, so read the newest definition instead of
 * pinning the file that first created the gate.
 */
function latestPolicyVersion() {
  const files = readdirSync(join(ROOT, MIGRATIONS))
    .filter((name) => /^\d+_.*\.sql$/.test(name))
    .sort()
    .reverse();
  for (const name of files) {
    const text = stripComments(read(join(MIGRATIONS, name)));
    const start = text.indexOf("create or replace function public.norfold_policy_version()");
    if (start < 0) continue;
    const asAt = text.indexOf("as $$", start);
    if (asAt < 0) continue;
    const bodyEnd = text.indexOf("$$;", asAt);
    if (bodyEnd < 0) continue;
    return text.slice(asAt + "as $$".length, bodyEnd).match(/select '([^']+)'::text/)?.[1];
  }
  return undefined;
}

describe("the acceptance record is minimal and account-scoped", () => {
  it("stores one version and one time per account, cascading with the profile", () => {
    const table = code.slice(
      code.indexOf("create table if not exists public.policy_acceptances"),
      code.indexOf("alter table public.policy_acceptances enable row level security"),
    );
    assert.match(table, /user_id text primary key references public\.users\(id\) on delete cascade/i);
    assert.match(table, /policy_version text not null/i);
    assert.match(table, /accepted_at timestamptz not null default now\(\)/i);
    assert.doesNotMatch(table, /\bemail\b|\bphone\b|\bname\b|\breason\b/i, "no extra personal data is copied in");
  });

  it("is read-own only and never written by a client role", () => {
    assert.match(flat, /alter table public\.policy_acceptances enable row level security;/i);
    assert.match(
      flat,
      /create policy policy_acceptances_select_own on public\.policy_acceptances for select to authenticated using \(user_id = \(select auth\.uid\(\)\)::text\);/i,
    );
    assert.match(flat, /revoke all on table public\.policy_acceptances from public, anon, authenticated;/i);
    assert.match(flat, /grant select on table public\.policy_acceptances to authenticated;/i);
    assert.doesNotMatch(flat, /grant (insert|update|delete) on table public\.policy_acceptances/i,
      "no client role may write the record directly");
    assert.doesNotMatch(code, /for insert to authenticated[\s\S]{0,120}policy_acceptances/i);
  });
});

describe("the server decides the revision", () => {
  it("keeps one version constant and labels it the same in the app", () => {
    const version = latestPolicyVersion();
    assert.ok(version, "the newest definition returns a literal revision");

    const client = read(CLIENT);
    const label = client.match(/export const POLICY_VERSION = "([^"]+)";/)?.[1];
    assert.equal(label, version, "the app label matches the server revision");
  });

  it("accepts only the server revision, never a caller argument", () => {
    const { header, body } = functionBody("create or replace function public.norfold_accept_client_policies()");
    assert.match(header, /security definer/i);
    assert.match(header, /set search_path = public, pg_temp/i);
    assert.doesNotMatch(header, /p_version|p_policy/i, "no caller-supplied version parameter");
    assert.match(body, /v_version text := public\.norfold_policy_version\(\)/i);
    assert.match(body, /insert into public\.policy_acceptances(?: as a)?\(user_id, policy_version, accepted_at\)/i);
    assert.match(body, /where (?:public\.policy_acceptances|a)\.policy_version is distinct from excluded\.policy_version/i,
      "a repeat acceptance of the same revision does not rewrite the stamp");
    assert.match(flat, /revoke all on function public\.norfold_accept_client_policies\(\) from public, anon, authenticated;/i);
    assert.match(flat, /grant execute on function public\.norfold_accept_client_policies\(\) to authenticated;/i);
  });

  it("reports the required revision even when nothing is stored", () => {
    const { body } = functionBody("create or replace function public.norfold_policy_status_client()");
    assert.match(body, /select public\.norfold_policy_version\(\),/i);
    assert.match(body, /left join public\.policy_acceptances a/i);
    assert.match(flat, /grant execute on function public\.norfold_policy_status_client\(\) to authenticated;/i);
    assert.doesNotMatch(flat, /grant execute on function public\.norfold_policy_version\(\)/i,
      "the constant is internal");
  });
});

describe("the gate covers publication, not reading or leaving", () => {
  it("gates only an end-user session and only the actor's own row", () => {
    const { header, body } = functionBody("create or replace function public.norfold_require_policy_acceptance()");
    assert.match(header, /security definer/i);
    assert.match(header, /set search_path = public, pg_temp/i);
    assert.match(body, /if v_uid is null or auth\.role\(\) is distinct from 'authenticated' then/i,
      "service and verification sessions are not clients");
    assert.match(body, /to_jsonb\(new\) ->> 'user_id'/i, "a report or comment is gated on its author");
    assert.match(body, /to_jsonb\(new\) ->> 'sender_id'/i, "a message is gated on its sender");
    assert.match(body, /if v_author is distinct from v_uid/i, "a moderator's write is not publication");
    assert.match(body, /raise exception 'POLICY_ACCEPTANCE_REQUIRED'/i);
    assert.match(flat, /revoke all on function public\.norfold_require_policy_acceptance\(\) from public, anon, authenticated;/i);
  });

  it("is attached to the publication writes and leaves privacy updates open", () => {
    assert.match(
      flat,
      /create trigger norfold_policy_acceptance_item_posts before insert or update on public\.item_posts for each row execute function public\.norfold_require_policy_acceptance\(\);/i,
      "reports are gated on insert and edit",
    );
    assert.match(
      flat,
      /create trigger norfold_policy_acceptance_comments before insert or update on public\.comments for each row execute function public\.norfold_require_policy_acceptance\(\);/i,
      "comments are gated",
    );
    assert.match(
      flat,
      /create trigger norfold_policy_acceptance_chat_messages before insert on public\.chat_messages for each row execute function public\.norfold_require_policy_acceptance\(\);/i,
      "messages are gated on insert only",
    );
    assert.doesNotMatch(flat, /norfold_policy_acceptance_chat_messages before insert or update/i,
      "unsend and receipts must stay available without acceptance");
    assert.doesNotMatch(flat, /create trigger [a-z_]+ (before|after) [a-z ,]+ on (public\.)?users /i,
      "creating an account is never gated");
  });

  it("carries the same atom on the bytes of the four published buckets", () => {
    for (const policy of [
      "norfold_images_insert_own",
      "norfold_images_avatar_insert_own",
      "norfold_report_media_insert_own",
      "norfold_chat_files_insert_own",
    ]) {
      const at = flat.indexOf(`create policy ${policy} on storage.objects `);
      assert.ok(at > 0, `${policy} is re-created`);
      const end = flat.indexOf("$p$", at);
      assert.ok(end > at, `${policy} body closes`);
      assert.match(flat.slice(at, end), /public\.norfold_policy_accepted\(\)/i, `${policy} carries the gate`);
    }
    // A non-owner replay of an applied migration cannot CREATE POLICY on
    // storage.objects; the block must be a no-op once the atom is present.
    assert.match(
      flat,
      /if not exists \( select 1 from pg_catalog\.pg_policies[\s\S]{0,400}norfold_policy_accepted/i,
      "the re-creation is guarded by the presence of the atom",
    );
    const { body } = functionBody("create or replace function public.norfold_can_upload_comment_object(p_key text)");
    assert.match(body, /if not public\.norfold_policy_accepted\(\) then/i);
    assert.match(body, /for share/i, "the reservation lock is preserved");
  });

  it("keeps reporting, reading and deletion open", () => {
    assert.doesNotMatch(flat, /on public\.content_reports/i);
    assert.doesNotMatch(flat, /on public\.feedback/i);
    assert.doesNotMatch(flat, /norfold_report_sharing|norfold_delete_account|norfold_submit_report/i);
  });
});

describe("the last deployed trigger definition is the safe one", () => {
  // `supabase db push` records a version, so editing an applied migration never
  // reaches the database. The gate must be redefined by a later migration, and
  // that later body is the one production runs.
  function lastDefinition() {
    let last = null;
    const header = "create or replace function public.norfold_require_policy_acceptance()";
    for (const file of readdirSync(join(ROOT, MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort()) {
      const sql = stripComments(read(`${MIGRATIONS}/${file}`));
      for (let at = sql.indexOf(header); at >= 0; at = sql.indexOf(header, at + header.length)) {
        const asAt = sql.indexOf("as $$", at);
        assert.ok(asAt > at, `${file} declares the trigger body`);
        const bodyEnd = sql.indexOf("$$;", asAt + "as $$".length);
        last = { file, body: sql.slice(asAt + "as $$".length, bodyEnd) };
      }
    }
    return last;
  }

  it("redefines the trigger in a migration newer than the applied one, with the corrected body", () => {
    const last = lastDefinition();
    assert.ok(last, "the trigger is defined somewhere in the chain");
    assert.ok(last.file > "20261207130000_policy_acceptance.sql",
      "the corrected body ships under a new version number, or production keeps the old one");
    assert.equal(
      last.body.replace(/\s+/g, " ").trim(),
      functionBody("create or replace function public.norfold_require_policy_acceptance()")
        .body.replace(/\s+/g, " ").trim(),
      "the newest body matches the corrected migration",
    );
    assert.doesNotMatch(last.body, /new\.(?:user_id|sender_id)\b/i,
      "a named author column breaks every table whose row type lacks it");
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

  it("runs its engine probe and this guard in CI", () => {
    const ci = read(CI);
    assert.ok(ci.includes("--probe supabase/tests/verify_20261207130000_policy_acceptance.sql"),
      "the behavioral probe is applied");
    assert.ok(ci.includes("node --test supabase/tests/policy_acceptance_policy.test.mjs"),
      "this guard runs in the same job");
  });
});
