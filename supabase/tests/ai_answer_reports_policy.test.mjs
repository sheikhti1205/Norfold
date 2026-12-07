/**
 * Static guard for the AI answer report path (NF-FRESH-004).
 *
 * No database, no network: the migration text is parsed and the properties
 * that keep the safeguard honest are asserted. Engine proof for the RPCs lives
 * in supabase/tests/verify_20261207150000_ai_answer_reports.sql; this is the
 * guard that runs everywhere.
 *
 * It asserts SHAPE, not prose: comments are stripped before matching.
 *
 * Run: node --test supabase/tests/ai_answer_reports_policy.test.mjs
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

const MIGRATION = "supabase/migrations/20261207150000_ai_answer_reports.sql";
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

describe("the receipt is content-minimal and client-inaccessible", () => {
  it("stores a digest, an optional bounded excerpt and no conversation", () => {
    const table = code.slice(
      code.indexOf("create table if not exists public.ai_answer_reports"),
      code.indexOf("alter table public.ai_answer_reports enable row level security"),
    );
    assert.match(table, /answer_digest\s+text not null check \(answer_digest ~ '\^\[0-9a-f\]\{64\}\$'\)/i);
    assert.match(table, /answer_excerpt\s+text null check \(answer_excerpt is null or char_length\(answer_excerpt\) between 1 and 1000\)/i);
    assert.match(table, /reporter_user_id\s+text null references public\.users\(id\) on delete set null/i);
    assert.doesNotMatch(table, /\b(api_key|token|prompt|conversation|message_body|chat_history)\b/i,
      "no field can carry a key, a prompt or a conversation");
  });

  it("is RLS-only: no client role reads or writes the table", () => {
    assert.match(flat, /alter table public\.ai_answer_reports enable row level security;/i);
    assert.match(flat, /revoke all on table public\.ai_answer_reports from public, anon, authenticated;/i);
    assert.doesNotMatch(flat, /grant (select|insert|update|delete) on table public\.ai_answer_reports/i);
    assert.doesNotMatch(code, /create policy [a-z_]+ on public\.ai_answer_reports/i,
      "every path is a definer RPC, not a policy");
  });

  it("keeps one receipt per account per answer", () => {
    assert.match(
      flat,
      /create unique index if not exists ai_answer_reports_dedupe_key on public\.ai_answer_reports \(reporter_user_id, answer_digest\);/i,
    );
  });
});

describe("the writer is server-authoritative", () => {
  it("is a definer RPC with a pinned search_path, authenticated only", () => {
    const { header } = functionBody("create or replace function public.norfold_report_ai_answer(");
    assert.match(header, /security definer/i);
    assert.match(header, /set search_path = public, pg_temp/i);
    assert.match(
      flat,
      /revoke all on function public\.norfold_report_ai_answer\(text, text, text, text, text, text\) from public, anon;/i,
    );
    assert.match(
      flat,
      /grant execute on function public\.norfold_report_ai_answer\(text, text, text, text, text, text\) to authenticated;/i,
    );
  });

  it("computes the digest itself and accepts only the server's reasons", () => {
    const { body } = functionBody("create or replace function public.norfold_report_ai_answer(");
    assert.match(body, /v_digest := encode\(sha256\(convert_to\(p_answer, 'UTF8'\)\), 'hex'\);/i);
    assert.match(body, /p_reason <> all\(public\.norfold_report_reasons\(\)\)/i);
    assert.match(body, /if v_uid is null then\s+raise exception 'Not authenticated' using errcode = '28000';/i);
  });

  it("stores the answer text only as the reported answer's own prefix", () => {
    const { body } = functionBody("create or replace function public.norfold_report_ai_answer(");
    assert.match(body, /if v_excerpt is not null and char_length\(v_excerpt\) > 1000 then/i);
    assert.match(body, /left\(p_answer, char_length\(v_excerpt\)\) <> v_excerpt/i);
    assert.match(body, /insert into public\.ai_answer_reports\(/i);
  });

  it("has its own daily limit, so it cannot starve another report queue", () => {
    const { body } = functionBody("create or replace function public.norfold_report_ai_answer(");
    assert.match(body, /v_limit constant integer := 20;/i);
    assert.match(body, /from public\.ai_answer_reports r\s+where r\.reporter_user_id = v_uid/i);
    assert.match(body, /raise exception 'REPORT_LIMIT_REACHED' using errcode = 'P0001';/i);
    assert.doesNotMatch(body, /from public\.content_reports/i, "the content-report throttle is untouched");
  });

  it("reads a retry back as the same receipt instead of writing a second row", () => {
    const { body } = functionBody("create or replace function public.norfold_report_ai_answer(");
    assert.match(body, /if v_existing is not null then\s+return v_existing;/i);
    assert.match(body, /perform pg_advisory_xact_lock\(hashtextextended\('norfold_ai_report:' \|\| v_uid, 0\)\);/i);
  });
});

describe("reads are narrowed", () => {
  it("gives the reporter only their own receipts, with no note", () => {
    const { body } = functionBody("create or replace function public.norfold_my_ai_reports()");
    assert.match(body, /where r\.reporter_user_id = auth\.uid\(\)::text/i);
    assert.doesNotMatch(body, /reviewer_note|reviewed_by|answer_excerpt/i,
      "a reporter never sees the moderated note or the answer copy");
    assert.match(flat, /grant execute on function public\.norfold_my_ai_reports\(\) to authenticated;/i);
  });

  it("requires reports_review to read or close the queue", () => {
    for (const header of [
      "create or replace function public.norfold_staff_ai_reports(",
      "create or replace function public.norfold_staff_review_ai_report(",
    ]) {
      const { body } = functionBody(header);
      assert.match(body, /if not public\.norfold_can\('reports_review'\) then/i);
    }
    const { body } = functionBody("create or replace function public.norfold_staff_review_ai_report(");
    assert.match(body, /where r\.id = p_id and r\.status = 'OPEN';/i, "a closed report is not rewritten");
    assert.match(body, /p_status not in \('REVIEWED', 'DISMISSED'\)/i);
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
    assert.ok(ci.includes("--probe supabase/tests/verify_20261207150000_ai_answer_reports.sql"),
      "the behavioral probe is applied");
    assert.ok(ci.includes("node --test supabase/tests/ai_answer_reports_policy.test.mjs"),
      "this guard runs in the same job");
  });
});
