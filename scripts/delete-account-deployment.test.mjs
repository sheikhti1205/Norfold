import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DELETE_ACCOUNT_ENTRY,
  READBACK_WINDOW_MS,
  STAFF_DELETE_ACCOUNT_ENTRY,
  STAFF_DELETE_ACCOUNT_SLUG,
  assertDeployedFunction,
  assertReviewed,
  localImports,
  sourceDigest,
} from "./delete-account-deployment.mjs";

const ENTRY_SOURCE = 'import { a } from "./helper.ts";\nimport { x } from "npm:pkg@1.0.0";\nexport const y = a;\n';

function fakeRead(files) {
  return (path) => {
    if (!(path in files)) throw Error(`no such file: ${path}`);
    return files[path];
  };
}

function deployed(overrides = {}) {
  return {
    slug: "delete-account",
    status: "ACTIVE",
    verify_jwt: true,
    entrypoint_path: "file:///home/deno/functions/delete-account/index.ts",
    updated_at: new Date(Date.now() - 60_000).toISOString(),
    version: 7,
    ...overrides,
  };
}

test("only relative specifiers are treated as bundled files", () => {
  assert.deepEqual(localImports(ENTRY_SOURCE), ["./helper.ts"]);
  assert.deepEqual(localImports('import type { T } from "npm:@supabase/supabase-js@2";'), []);
});

test("the digest covers the entrypoint and its local modules", () => {
  const files = { [DELETE_ACCOUNT_ENTRY]: ENTRY_SOURCE, "supabase/functions/delete-account/helper.ts": "export const a = 1;\n" };
  const digest = sourceDigest(fakeRead(files));
  assert.match(digest, /^[0-9a-f]{64}$/);

  const changedHelper = { ...files, "supabase/functions/delete-account/helper.ts": "export const a = 2;\n" };
  assert.notEqual(sourceDigest(fakeRead(changedHelper)), digest);
});

test("a relative import outside the tree is refused", () => {
  assert.throws(
    () => sourceDigest(fakeRead({ [DELETE_ACCOUNT_ENTRY]: 'import "./missing.ts";\n' })),
    /not in the deployable source tree/,
  );
});

test("a stale or malformed reviewed digest is refused", () => {
  assert.throws(() => assertReviewed("a".repeat(64), ""), /printed by --digest/);
  assert.throws(() => assertReviewed("a".repeat(64), "not-a-digest"), /printed by --digest/);
  assert.throws(() => assertReviewed("a".repeat(64), "b".repeat(64)), /does not match/);
  assert.equal(assertReviewed("a".repeat(64), "a".repeat(64)), "a".repeat(64));
});

test("the readback accepts the epoch integer shapes the API returns", () => {
  const now = Date.now();
  assert.doesNotThrow(() => assertDeployedFunction(deployed({ updated_at: now - 60_000 }), { now }));
  assert.doesNotThrow(() => assertDeployedFunction(deployed({ updated_at: Math.floor((now - 60_000) / 1000) }), { now }));
  assert.throws(
    () => assertDeployedFunction(deployed({ updated_at: Math.floor((now - READBACK_WINDOW_MS - 60_000) / 1000) }), { now }),
    /not from this deployment/,
  );
  assert.throws(() => assertDeployedFunction(deployed({ updated_at: null })), /no parseable updated_at/);
});

test("the readback accepts only an active JWT-verified deploy from this run", () => {
  assert.doesNotThrow(() => assertDeployedFunction(deployed()));
  assert.doesNotThrow(() => assertDeployedFunction(deployed({ verify_jwt: undefined, verifyJwt: true })));

  for (const [field, value] of [
    ["slug", "delete-account-old"],
    ["status", "PAUSED"],
    ["verify_jwt", false],
    ["verify_jwt", undefined],
    ["entrypoint_path", "file:///home/deno/functions/other/index.ts"],
    ["updated_at", new Date(Date.now() - READBACK_WINDOW_MS - 60_000).toISOString()],
    ["updated_at", "not-a-date"],
  ]) {
    assert.throws(() => assertDeployedFunction(deployed({ [field]: value })), undefined, `${field}=${value}`);
  }
  assert.throws(() => assertDeployedFunction(null));
});

test("the staff worker carries its own digest over the shared purge module", () => {
  const files = {
    [STAFF_DELETE_ACCOUNT_ENTRY]:
      'import { sweepUserStorage } from "../_shared/accountPurge.ts";\nimport { withSupabase } from "npm:@supabase/server@1.6.0";\nexport const x = sweepUserStorage;\n',
    "supabase/functions/_shared/accountPurge.ts": "export const sweepUserStorage = 1;\n",
  };
  const digest = sourceDigest((path) => {
    if (!(path in files)) throw Error(`no such file: ${path}`);
    return files[path];
  }, STAFF_DELETE_ACCOUNT_SLUG);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.notEqual(
    sourceDigest((path) => files[path], STAFF_DELETE_ACCOUNT_SLUG),
    sourceDigest((path) => ({ ...files, "supabase/functions/_shared/accountPurge.ts": "export const sweepUserStorage = 2;\n" })[path], STAFF_DELETE_ACCOUNT_SLUG),
  );
  assert.throws(() => sourceDigest((path) => files[path], "not-a-worker"), /unknown deletion worker/);
});

test("the staff readback checks the staff slug and entrypoint", () => {
  const now = Date.now();
  const staff = {
    slug: STAFF_DELETE_ACCOUNT_SLUG,
    status: "ACTIVE",
    verify_jwt: true,
    entrypoint_path: "file:///home/deno/functions/staff-delete-account/index.ts",
    updated_at: new Date(now - 60_000).toISOString(),
    version: 1,
  };
  assert.doesNotThrow(() => assertDeployedFunction(staff, { now, slug: STAFF_DELETE_ACCOUNT_SLUG }));
  assert.throws(() => assertDeployedFunction(staff, { now }), /different function/);
  assert.throws(
    () => assertDeployedFunction({ ...staff, slug: "delete-account" }, { now, slug: STAFF_DELETE_ACCOUNT_SLUG }),
    /different function/,
  );
});
