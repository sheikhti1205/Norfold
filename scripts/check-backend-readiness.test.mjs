import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  CAPABILITIES_PATH,
  clientRpcs,
  createdRpcs,
  exposedRpcs,
  fetchSchema,
  main,
  readClientSource,
  requiredRpcs,
  schemaVersion,
} from "./check-backend-readiness.mjs";

const root = process.cwd();
const read = (path) => readFileSync(join(root, path), "utf8");
const migrations = readdirSync(join(root, "supabase/migrations")).filter((f) => f.endsWith(".sql"));
const webWorkflow = readFileSync(".github/workflows/web.yml", "utf8").replace(/\r\n/g, "\n");

test("the schema version is read from the one canonical source", () => {
  const newest = migrations
    .map((name) => name.match(/^(\d{14})_/)?.[1])
    .filter((prefix) => prefix !== undefined)
    .sort()
    .at(-1);
  assert.equal(schemaVersion(read(CAPABILITIES_PATH)), newest);
  assert.throws(() => schemaVersion("export const X = 1;"), /BACKEND_SCHEMA_VERSION/);
});

test("client RPC collection skips test files and reads both call shapes", () => {
  const names = clientRpcs(
    [
      'sdk.rpc("norfold_one", { p: 1 })',
      "getSupabase().rpc('norfold_two')",
      'supabase.rpc(`norfold_three`)',
      'const ignored = "rpc(\\"norfold_nope\\")";',
    ].join("\n"),
  );
  assert.deepEqual([...names].sort(), ["norfold_one", "norfold_three", "norfold_two"]);
});

test("trigger functions are not required: PostgREST cannot call them", () => {
  const created = createdRpcs(read("supabase/migrations/20261210050000_account_deletion_hardening_forward.sql"));
  assert.ok(created.has("norfold_account_deletion_pending"));
  assert.ok(created.has("norfold_staff_verify_deletion_request"));
  assert.equal(created.has("norfold_guard_storage_account_write"), false);
  assert.equal(created.has("norfold_guard_profile_insert"), false);
});

test("the required set is the overlap of the declared migration and the shipped client", () => {
  const names = clientRpcs(readClientSource(join(root, "apps/mobile/src")));
  assert.ok(names.has("norfold_account_deletion_pending"), "the client still calls the pending reader");
  const { file, rpcs } = requiredRpcs(
    schemaVersion(read(CAPABILITIES_PATH)),
    names,
    migrations,
    (name) => read(join("supabase/migrations", name)),
  );
  // The newest migration creates no RPC the client calls, so the gate must walk
  // down to the newest one that does rather than pass on an empty set.
  assert.equal(file, "20261210050000_account_deletion_hardening_forward.sql");
  assert.ok(rpcs.includes("norfold_account_deletion_pending"), rpcs.join(","));
  assert.ok(rpcs.length > 0);
});

test("an empty requirement is a refusal, not a pass", () => {
  assert.throws(
    () => requiredRpcs("20261210050000", new Set(["not_a_real_rpc"]), migrations, (name) =>
      read(join("supabase/migrations", name)),
    ),
    /nothing to prove/,
  );
  assert.throws(
    () => requiredRpcs("19990101000000", new Set(["norfold_account_deletion_pending"]), migrations, read),
    /no migration at or below/,
  );
});

test("exposed RPCs are read from both OpenAPI shapes", () => {
  assert.deepEqual(
    [...exposedRpcs({ paths: { "/rpc/norfold_a": {}, "/rpc/norfold_b": {}, "/users": {} } })].sort(),
    ["norfold_a", "norfold_b"],
  );
  assert.deepEqual([...exposedRpcs({ definitions: { "public.norfold_c": {} } })], ["norfold_c"]);
});

test("a schema read failure is a refusal", async () => {
  await assert.rejects(
    fetchSchema("https://example.invalid", "key", {
      fetchImpl: async () => new Response(null, { status: 503 }),
    }),
    /HTTP 503/,
  );
});

function runMain({ spec, rpcNames, log }) {
  return main(
    { SUPABASE_URL: "https://example.invalid", SUPABASE_KEY: "server-key" },
    { root, spec, rpcNames, log },
  );
}

const rpcNames = new Set(["norfold_account_deletion_pending"]);

test("the deploy passes when the target has the newest required RPC", async () => {
  const lines = [];
  const code = await runMain({
    rpcNames,
    spec: { paths: { "/rpc/norfold_account_deletion_pending": {} } },
    log: (line) => lines.push(line),
  });
  assert.equal(code, 0);
  assert.match(lines.join("\n"), /backend has all 1 required RPC/);
});

test("a missing RPC stops the publish and is named", async () => {
  const lines = [];
  const code = await runMain({ rpcNames, spec: { paths: { "/rpc/someone_else": {} } }, log: (line) => lines.push(line) });
  assert.equal(code, 1);
  const text = lines.join("\n");
  assert.match(text, /norfold_account_deletion_pending/);
  assert.match(text, /backend-deploy/);
});

test("the web workflow gates the Azure deploy on the readiness check", () => {
  const check = webWorkflow.indexOf("node scripts/check-backend-readiness.mjs");
  const deploy = webWorkflow.indexOf("Azure/static-web-apps-deploy@");
  assert.ok(check >= 0, "the readiness check is wired in");
  assert.ok(deploy > check, "the readiness check precedes the Azure upload");

  const stepStart = webWorkflow.lastIndexOf("\n      - name:", check);
  const step = webWorkflow.slice(stepStart, check);
  // The check must run exactly when the deploy will, not on every build.
  assert.match(step, /if: github\.event_name != 'workflow_run' \|\| steps\.tip\.outputs\.current == 'true'/);
  assert.match(step, /SUPABASE_KEY: \$\{\{ secrets\.SUPABASE_SECRET_KEY \}\}/);
  assert.match(step, /SUPABASE_URL: \$\{\{ vars\.VITE_SUPABASE_URL \}\}/);
});
