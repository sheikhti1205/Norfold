/**
 * Account deletion must sweep every Storage namespace that holds user bytes.
 *
 * The chat-file bucket (20261112170000) shipped without a registry entry and
 * nothing noticed: the Deno test in supabase/functions/delete-account asserts
 * the hand-maintained list, and no CI job runs Deno. This guard is Node-only,
 * runs in the existing script-test step, and discovers buckets from the
 * migrations instead of trusting the list it is checking.
 *
 * Run: node --test supabase/tests/delete_account_bucket_coverage.test.mjs
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS = join(ROOT, "supabase", "migrations");
const DELETE_ACCOUNT = join(ROOT, "supabase", "functions", "delete-account", "index.ts");
const SHARED_PURGE = join(ROOT, "supabase", "functions", "_shared", "accountPurge.ts");
const HARDENING = join(
  MIGRATIONS,
  "20261210050000_account_deletion_hardening_forward.sql",
);

/** Bucket ids created by any migration, parsed from storage.buckets inserts. */
function bucketsCreatedByMigrations() {
  const buckets = new Set();
  for (const name of readdirSync(MIGRATIONS).filter((file) => file.endsWith(".sql")).sort()) {
    const sql = readFileSync(join(MIGRATIONS, name), "utf8");
    for (const block of sql.split(/insert\s+into\s+storage\.buckets/i).slice(1)) {
      const statement = block.split(";")[0] ?? "";
      for (const match of statement.matchAll(/'([a-z0-9][a-z0-9-]{2,})'/gi)) buckets.add(match[1]);
    }
  }
  return buckets;
}

/** Bucket names the delete-account registry claims to sweep. */
function registeredBuckets() {
  const source = readFileSync(DELETE_ACCOUNT, "utf8");
  const start = source.indexOf("export const OWNED_STORAGE_NAMESPACES");
  assert.ok(start >= 0, "delete-account declares OWNED_STORAGE_NAMESPACES");
  const end = source.indexOf("];", start);
  assert.ok(end > start, "the registry list is closed");
  return new Set([...source.slice(start, end).matchAll(/bucket:\s*"([^"]+)"/g)].map((m) => m[1]));
}

/**
 * One namespace per regime, as `bucket :: prefix template`, so the two Edge
 * registries and the SQL fence must agree about MORE than the bucket names:
 * `norfold-images` is keyed two different ways, and the chat-file bucket nests
 * the uid under `files/`.
 */
function registryNamespaces(path) {
  const source = readFileSync(path, "utf8");
  const start = source.indexOf("export const OWNED_STORAGE_NAMESPACES");
  assert.ok(start >= 0, `${path} declares OWNED_STORAGE_NAMESPACES`);
  const end = source.indexOf("];", start);
  assert.ok(end > start, `${path}: the registry list is closed`);
  const body = source.slice(start, end);
  const buckets = [...body.matchAll(/bucket:\s*"([^"]+)"/g)].map((m) => m[1]);
  const prefixes = [...body.matchAll(/prefixFor:\s*\(uid:\s*string\)\s*=>\s*`([^`]+)`/g)].map(
    (m) => m[1].replace(/\$\{uid\}/g, "<uid>"),
  );
  assert.equal(
    prefixes.length,
    buckets.length,
    `${path}: every registry entry names both a bucket and a prefix`,
  );
  return buckets.map((bucket, index) => `${bucket} :: ${prefixes[index]}`).sort();
}

/** `norfold-*` literals inside one SQL function body. */
function sqlBodyLiterals(sql, name) {
  const start = sql.indexOf(`function public.${name}`);
  assert.ok(start >= 0, `the hardening migration declares ${name}`);
  const end = sql.indexOf("$$;", start);
  assert.ok(end > start, `${name}: the body is closed`);
  return (sql.slice(start, end).match(/'norfold-[a-z-]+'/g) ?? []).map((literal) =>
    literal.slice(1, -1)
  );
}

/**
 * Buckets whose bytes are removed by a different owner. Anything else must be
 * in the account sweep: a new bucket without a sweep is how the chat-file
 * bucket escaped account deletion in the first place.
 */
const OTHER_OWNER = new Map([
  ["norfold-chat-media", "the M7P chat-media erasure queue removes these bytes"],
  ["norfold-chat-moderation-evidence", "service-owned moderation copies"],
]);

describe("account deletion covers every migrated Storage bucket", () => {
  it("sweeps the chat-file bucket", () => {
    assert.ok(
      registeredBuckets().has("norfold-chat-files"),
      "norfold-chat-files must be swept by delete-account",
    );
  });

  it("leaves no migrated bucket without a deletion owner", () => {
    const created = bucketsCreatedByMigrations();
    assert.ok(created.size >= 5, `expected the migrated buckets, saw ${[...created].join(", ")}`);
    const registered = registeredBuckets();
    const missing = [...created].filter((bucket) => !registered.has(bucket) && !OTHER_OWNER.has(bucket));
    assert.deepEqual(
      missing,
      [],
      `a migration creates a bucket that no deletion path covers: ${missing.join(", ")}`,
    );
  });

  it("catches a bucket that a migration adds later", () => {
    const created = new Set([...bucketsCreatedByMigrations(), "norfold-unlisted-bucket"]);
    const registered = registeredBuckets();
    const missing = [...created].filter((bucket) => !registered.has(bucket) && !OTHER_OWNER.has(bucket));
    assert.deepEqual(missing, ["norfold-unlisted-bucket"], "an unlisted bucket is drift");
  });
});

describe("the two Edge registries and the SQL fence stay in lock-step", () => {
  const hardening = readFileSync(HARDENING, "utf8");
  const mapping = sqlBodyLiterals(hardening, "norfold_storage_account");
  const fence = sqlBodyLiterals(hardening, "norfold_guard_storage_account_write");

  it("the self-service and staff registries are identical, namespace for namespace", () => {
    assert.deepEqual(
      registryNamespaces(SHARED_PURGE),
      registryNamespaces(DELETE_ACCOUNT),
      "the staff purge and the self-service purge sweep different namespaces",
    );
  });

  it("the owner mapping names exactly the sweep's buckets", () => {
    assert.deepEqual([...new Set(mapping)].sort(), [...registeredBuckets()].sort());
  });

  it("the fail-closed list names exactly the sweep's buckets", () => {
    // The trigger also mentions no other norfold bucket; a missing one is a
    // silent in-flight-upload hole, an extra one would refuse unrelated writes.
    assert.deepEqual([...new Set(fence)].sort(), [...registeredBuckets()].sort());
  });

  it("reads the uid out of the nested chat-file key, not the bucket root", () => {
    assert.match(
      hardening,
      /p_bucket = 'norfold-chat-files' and p_name like 'files\/%\/%'[\s\S]{0,80}split_part\(p_name, '\/', 2\)/,
    );
    const prefixes = registryNamespaces(DELETE_ACCOUNT).filter((entry) =>
      entry.startsWith("norfold-chat-files ::")
    );
    assert.deepEqual(prefixes, ["norfold-chat-files :: files/<uid>/"]);
  });

  it("keys the avatar regime separately from the legacy image regime", () => {
    assert.match(
      hardening,
      /p_bucket = 'norfold-images' and pg_catalog\.split_part\(p_name, '\/', 1\) = 'avatars'[\s\S]{0,80}split_part\(p_name, '\/', 2\)/,
    );
    const prefixes = registryNamespaces(DELETE_ACCOUNT).filter((entry) =>
      entry.startsWith("norfold-images ::")
    );
    assert.deepEqual(prefixes, ["norfold-images :: <uid>/", "norfold-images :: avatars/<uid>/"]);
  });
});
