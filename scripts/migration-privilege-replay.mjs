/**
 * Hosted-privilege DDL replay: the newest migrations must apply as a
 * NOSUPERUSER owner.
 *
 * Hosted Supabase's `postgres` is not a superuser (only `supabase_admin` is);
 * the disposable CI container's postgres IS superuser. That gap let
 * 20261128190000_chat_burst_resilience.sql pass every CI gate and fail the
 * production apply with
 *   ERROR: permission denied to set parameter "..." (SQLSTATE 42501)
 * because a function's SET clause is validated at DDL time and storing a
 * dotted (custom) parameter needs a superuser.
 *
 * So the same bytes run again, inside one transaction that is rolled back, with
 * SET LOCAL ROLE to a NOSUPERUSER login role that owns the objects the
 * migration replaces. DDL-time privilege checks then run under hosted
 * conditions. No live project is involved.
 *
 * Node builtins + psql only, like scripts/sql-behavior.mjs, and the same
 * loopback-only disposable database. Platform stub, never hosted acceptance
 * evidence.
 *
 * Run: PGHOST=127.0.0.1 PGDATABASE=norfold_sql_test PGUSER=postgres \
 *      node scripts/migration-privilege-replay.mjs [--latest N | --files a.sql,b.sql]
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertLocalDatabase, runPsql, splitSql } from "./sql-behavior.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(ROOT, "supabase/migrations");
const ROLE = "norfolkg_migration_owner";

/** Statements of one migration without its own begin/commit wrapper, so the
 *  replay runs in the single transaction this script controls and rolls back. */
export function replayStatements(sql) {
  return splitSql(sql).filter(
    (statement) => !/^(?:begin|start\s+transaction|commit|end)(?:\s+work|\s+transaction)?$/i.test(statement),
  );
}

/** Every `public.<name>` the migration creates or replaces, for the ownership
 *  hand-off that mirrors "the migration role owns the object". */
export function replacedFunctions(sql) {
  const names = new Set();
  for (const statement of splitSql(sql)) {
    const header = statement.replace(/\s+/g, " ");
    const match = /^create (?:or replace )?function public\.([a-z_][a-z0-9_]*)\s*\(/i.exec(header);
    if (match) names.add(match[1]);
  }
  return [...names].sort();
}

function script(statements, names) {
  const owned = names.map((name) => `'${name}'`).join(",") || "null";
  return `begin;
-- A role that mirrors hosted postgres: it can log in and owns the objects, but
-- it is not a superuser and cannot bypass row security.
create role ${ROLE} login nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
grant usage, create on schema public to ${ROLE};
-- Hosted postgres reads and writes storage: on production (rolsuper = false) it
-- may CREATE/DROP POLICY, DROP TRIGGER, CREATE TRIGGER and UPDATE on both
-- storage tables. The migrations this gate replays read storage.buckets and
-- storage.objects directly — the bucket-move guard, its early exit and the
-- closing assertion — so a mirror that cannot even USAGE the schema reports a
-- harness gap as a migration defect. Read-only is the minimum that models that:
-- USAGE plus SELECT, nothing else. Write and ownership rights stay withheld on
-- purpose, so a replay that would actually move a bucket, drop or create a
-- policy, or replace a function it does not own is still refused, exactly as
-- hosted postgres would refuse a role in that position. ALL TABLES expands at
-- execution time and covers only tables that already exist: the harness creates
-- storage.buckets and storage.objects before the chain runs, and no migration
-- creates a storage table.
do $replay$ begin
 if pg_catalog.to_regclass('storage.buckets') is not null
    and pg_catalog.to_regclass('storage.objects') is not null then
  execute 'grant usage on schema storage to ${ROLE}';
  execute 'grant select on all tables in schema storage to ${ROLE}';
 end if;
 -- Hosted postgres resolves auth.uid()/auth.role() and every migration may
 -- reference them, so the mirror needs schema USAGE too. The function's
 -- default EXECUTE goes to PUBLIC. Table privileges on auth are deliberately
 -- still withheld: a migration that reads auth.users fails here, which is the
 -- safe direction for a false refusal.
 if pg_catalog.to_regclass('auth.users') is not null then
  execute 'grant usage on schema auth to ${ROLE}';
 end if;
end $replay$;
-- Ownership, not privilege, is what CREATE OR REPLACE, ALTER TABLE ... ENABLE
-- ROW LEVEL SECURITY, REVOKE and COMMENT require, so the role takes the objects
-- this migration replaces (rolled back below).
--
-- Tables are handed over too. Hosted postgres owns every table in the public
-- schema, so a migration that creates a table and then enables RLS, revokes the
-- default anon/authenticated grants or comments on it is accepted in
-- production. Without this hand-off the replay role did not own the table an
-- earlier apply had already created, and the same bytes were refused with 42501
-- — a harness gap, not a production risk. Sequences and views are deliberately
-- not covered.
do $replay$ declare r record; begin
 for r in select p.proname as name, pg_catalog.pg_get_function_identity_arguments(p.oid) as args
  from pg_catalog.pg_proc p
  where p.pronamespace='public'::pg_catalog.regnamespace and p.prokind='f'
   and p.proname=any(array[${owned}]::text[])
 loop
  execute pg_catalog.format('alter function public.%I(%s) owner to %I', r.name, r.args, '${ROLE}');
 end loop;
 for r in select c.relname as name
  from pg_catalog.pg_class c
  where c.relnamespace='public'::pg_catalog.regnamespace and c.relkind in ('r','p')
 loop
  execute pg_catalog.format('alter table public.%I owner to %I', r.name, '${ROLE}');
 end loop;
end $replay$;
set local role ${ROLE};
-- Prove the effective user really is the non-superuser role: this replay is
-- worthless as a hosted-privilege guard if the session is still superuser.
do $replay$ begin
 if (select rolsuper from pg_catalog.pg_roles where rolname=current_user) then
  raise exception 'replay role is superuser; hosted postgres is not';
 end if;
end $replay$;
${statements.join(";\n")};
rollback;
`;
}

/** Replay one migration file as the non-superuser role; throws on any error. */
export function replay(file, sql) {
  assertLocalDatabase(process.env);
  const statements = replayStatements(sql);
  if (!statements.length) throw new Error(`${file} holds no replayable statement`);
  try {
    runPsql(script(statements, replacedFunctions(sql)));
  } catch (error) {
    throw new Error(`Migration ${file} does not apply as NOSUPERUSER ${ROLE}: ${error.message}`);
  }
}

export function main(args) {
  assertLocalDatabase(process.env);
  const available = readdirSync(MIGRATIONS).filter((name) => name.endsWith(".sql")).sort();
  let files = available.slice(-2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--latest" && args[i + 1]) {
      const count = Number(args[++i]);
      if (!Number.isInteger(count) || count < 1) throw new Error("--latest needs a count of 1 or more");
      files = available.slice(-count);
    } else if (args[i] === "--files" && args[i + 1]) {
      files = args[++i].split(",").map((name) => name.trim()).filter(Boolean);
    } else {
      throw new Error("Usage: migration-privilege-replay.mjs [--latest N | --files a.sql,b.sql]");
    }
  }
  if (!files.length) throw new Error("No migration selected");
  // Oldest first, so a failure names the earliest file that cannot apply.
  for (const file of files.sort()) {
    if (!available.includes(file)) throw new Error(`Unknown migration ${file}`);
    replay(file, readFileSync(join(MIGRATIONS, file), "utf8"));
    console.log(`PASS ${file} applies as NOSUPERUSER ${ROLE}`);
  }
  console.log(`non-superuser replay: PASS (${files.length} migration file(s))`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
