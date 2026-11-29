import { it } from "node:test";
import assert from "node:assert/strict";
import { compileProbes, splitSql, assertLocalDatabase } from "./sql-behavior.mjs";

it("splits only executable semicolons, preserving quoted text and function bodies", () => {
  assert.deepEqual(splitSql(`-- apostrophe ' ;
    select 'a;''b', "a;""b"; /* outer ; /* nested ; */ */
    do $body$ begin perform ';'; end $body$;
    select E'back\\';slash';`), [
    `select 'a;''b', "a;""b"`, `do $body$ begin perform ';'; end $body$`, `select E'back\\';slash'`,
  ]);
});

it("keeps token boundaries when removing comments", () => {
  assert.deepEqual(splitSql("select/* hi */1; select-- hi\n2;"), ["select 1", "select \n2"]);
});

it("rejects malformed quoting and psql meta commands rather than executing a partial file", () => {
  for (const source of ["select 'oops", 'select "oops', "do $$oops", "/*oops", "\\include file", "select 1; \\quit"]) {
    assert.throws(() => splitSql(source));
  }
});

it("executes SELECT/WITH probes exactly once with gset, never semicolon then gset", () => {
  const script = compileProbes("begin; select 'B1' as probe where true; with x as (select 1) select * from x; rollback;");
  assert.match(script, /select 'B1' as probe where true\n\\gset fb_probe_/);
  assert.match(script, /with x as \(select 1\) select \* from x\n\\gset fb_probe_/);
  assert.doesNotMatch(script, /;\s*\\gset/);
  assert.equal((script.match(/begin;/g) ?? []).length, 1);
  assert.equal((script.match(/rollback;/g) ?? []).length, 1);
});

it("refuses an empty assertion file", () => {
  assert.throws(() => compileProbes("-- nothing here"), /no.*probe/i);
  assert.throws(() => compileProbes("begin; rollback;"), /no.*probe/i);
});

it("prints a marked probe's returned row with its probe number", () => {
  const script = compileProbes("select 1 as answer, 'x' as label --#print\n;");
  assert.match(script, /select to_jsonb\(fb_probe_report\)::text as fb_probe_row from \(/);
  assert.match(script, /\) fb_probe_report\n\\gset fb_report_\n\\echo PRINT probe 1 :fb_report_fb_probe_row/);
  // The original statement is still executed once, before the gset.
  assert.match(script, /select 1 as answer, 'x' as label\n\) fb_probe_report/);
  assert.doesNotMatch(script, /PRINT probe 1\n/);
});

it("attaches a marker written after the terminating semicolon", () => {
  const script = compileProbes("select 1 as x; --#print");
  assert.match(script, /\\gset fb_report_/);
  assert.match(script, /\\echo PRINT probe 1 :fb_report_fb_probe_row/);
});

it("never rewrites or prints an unmarked probe", () => {
  const script = compileProbes("select 1 as x;");
  assert.equal(script,
    "set standard_conforming_strings = on;\nselect 1 as x\n\\gset fb_probe_\n\\echo PASS probe 1\n");
  assert.doesNotMatch(script, /fb_probe_row|fb_report_|PRINT probe|to_jsonb/);
});

it("ignores a #print inside a string literal", () => {
  const script = compileProbes("select '#print' as s;");
  assert.match(script, /\\gset fb_probe_/);
  assert.doesNotMatch(script, /fb_report_|PRINT probe/);
});

it("leaves non-SELECT statements untouched and unprinted", () => {
  const script = compileProbes("begin; insert into t values(1); select 1 as x; rollback;");
  assert.match(script, /\nbegin;\ninsert into t values\(1\);\n/);
  assert.match(script, /\nrollback;\n$/);
  assert.doesNotMatch(script, /to_jsonb\(fb_probe_report\)/);
  assert.match(script, /\\echo PASS probe 1/);
});

it("will only connect to explicitly named loopback disposable databases", () => {
  assert.doesNotThrow(() => assertLocalDatabase({ PGHOST: "127.0.0.1", PGDATABASE: "findback_sql_test" }));
  for (const env of [
    {}, { PGHOST: "db.example.invalid", PGDATABASE: "findback_sql_test" },
    { PGHOST: "localhost", PGDATABASE: "postgres" },
    { PGHOST: "localhost", PGDATABASE: "findback_sql_test", PGHOSTADDR: "198.51.100.1" },
    { PGHOST: "localhost", PGDATABASE: "findback_sql_test", PGSERVICE: "hosted" },
  ]) assert.throws(() => assertLocalDatabase(env), /disposable/i);
});
