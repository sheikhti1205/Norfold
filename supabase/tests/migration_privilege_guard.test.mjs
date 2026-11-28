// Hosted-privilege guard for every migration.
//
// Why this exists: 20261128190000_chat_burst_resilience.sql attached a dotted
// (custom) parameter to a function's SET clause. PostgreSQL validates that
// clause at DDL time, and storing a custom parameter needs a superuser, so
// hosted postgres — NOSUPERUSER on Supabase, only supabase_admin is superuser —
// refused the whole migration with
//   ERROR: permission denied to set parameter "..." (SQLSTATE 42501).
// The disposable CI container's postgres IS superuser, so the same bytes
// applied green there. Every static parity and syntax gate passed.
//
// Static half: no migration may store a dotted parameter in a SET clause. It
// needs no database, runs everywhere, and keeps covering files that the live
// replay window (scripts/migration-privilege-replay.mjs, the newest files) no
// longer reaches once they are applied in production.
//
// LIMIT, stated honestly: this is a text guard over parsed statements, not an
// engine proof of privilege. The engine proof is that replay, which executes
// the newest migration bytes with SET LOCAL ROLE to a NOSUPERUSER owner.

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { splitSql } from "../../scripts/sql-behavior.mjs";

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

// A qualified parameter name is a custom (placeholder) setting. PostgreSQL
// refuses to store one in proconfig for a non-superuser, at CREATE/ALTER time,
// which fails the containing migration transaction.
const STORED_CUSTOM_PARAMETER =
  /\bset\s+(?:session\s+|local\s+)?([a-z_][a-z0-9_]*\.[a-z0-9_.]*)\s*(?:=|\bto\b)/gi;

/** Every dotted parameter stored by a SET clause, in file order. */
function storedCustomParameters(sql) {
  const found = [];
  // splitSql keeps dollar bodies verbatim and drops comments, so a comment
  // that mentions the forbidden form cannot fail the guard on its own.
  for (const statement of splitSql(sql)) {
    for (const match of statement.matchAll(STORED_CUSTOM_PARAMETER)) found.push(match[1]);
  }
  return found;
}

const files = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();

describe("no migration stores a custom parameter in a SET clause", () => {
  for (const name of files) {
    it(name, async () => {
      const sql = await readFile(join(MIGRATIONS, name), "utf8");
      assert.deepEqual(
        storedCustomParameters(sql),
        [],
        `${name} stores a dotted SET parameter; hosted postgres is NOSUPERUSER and refuses it at DDL time with 42501 — use a transaction-scoped flag instead`,
      );
    });
  }
});

describe("the scanner catches the exact production defect", () => {
  it("flags the clause that failed chat_burst_resilience on hosted", () => {
    const broken = [
      "create or replace function public.f() returns trigger",
      " language plpgsql security definer set search_path=public,pg_temp",
      " set norfold.chat_batch_wakes='deferred' as $$ begin return null; end $$;",
    ].join("\n");
    assert.deepEqual(storedCustomParameters(broken), ["norfold.chat_batch_wakes"]);
  });

  it("allows a search_path clause and a runtime custom-parameter read", () => {
    const allowed = [
      "create or replace function public.g() returns boolean language sql stable",
      " set search_path=public,pg_temp as $$",
      " select current_setting('norfold.chat_batch_wakes',true) is null $$;",
      "perform set_config('request.jwt.claim.sub','actor',true);",
    ].join("\n");
    assert.deepEqual(storedCustomParameters(allowed), []);
  });
});
