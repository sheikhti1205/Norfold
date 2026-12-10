#!/usr/bin/env node
/**
 * C01 deploy preflight: refuse to publish the web build when the target
 * backend does not have the newest RPC that build calls.
 *
 * Web publishes on a green `main` push, while migrations are a manual
 * `backend-deploy` dispatch. A client can therefore reach production before
 * the backend it depends on exists. `BACKEND_SCHEMA_VERSION` in
 * `apps/mobile/src/services/appCapabilities.ts` names the migration the build
 * was made against, but nothing enforced it. This step does: it takes the
 * functions that migration creates, keeps the ones the shipped client actually
 * calls, and requires every one of them in the target project's PostgREST
 * schema. A missing RPC stops the deploy with its name.
 *
 * Read-only: one `GET /rest/v1/` schema read with the server key.
 * Environment: SUPABASE_URL (or VITE_SUPABASE_URL) and SUPABASE_KEY (or
 * SUPABASE_SECRET_KEY).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const CAPABILITIES_PATH = "apps/mobile/src/services/appCapabilities.ts";
const MIGRATIONS_DIR = "supabase/migrations";

/** The declared schema version, or a refusal if it is absent or unreadable. */
export function schemaVersion(source) {
  const match = String(source).match(/BACKEND_SCHEMA_VERSION\s*=\s*"([^"]+)"/);
  if (!match) throw Error("appCapabilities.ts declares no BACKEND_SCHEMA_VERSION");
  return match[1];
}

/**
 * RPC names the shipped client calls. Both `rpc("name"` shapes are covered;
 * a template-literal or computed name is not, and the migration side filters
 * by what it creates, so an unread name can only make the check narrower than
 * the build, never wider.
 */
export function clientRpcs(source) {
  const names = new Set();
  for (const match of String(source).matchAll(/\.rpc\(\s*["'`]([a-z0-9_]+)["'`]/g)) {
    names.add(match[1]);
  }
  return names;
}

/**
 * Functions the migration creates, excluding trigger functions (they are never
 * callable through PostgREST) and internal helpers the client does not call.
 */
export function createdRpcs(sql) {
  const names = new Set();
  const pattern = /create\s+(?:or\s+replace\s+)?function\s+public\.([a-z0-9_]+)\s*\(([\s\S]*?)\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/gi;
  for (const match of String(sql).matchAll(pattern)) {
    if (/returns\s+trigger\b/i.test(match[2])) continue;
    names.add(match[1]);
  }
  return names;
}

/**
 * Walks migrations from the declared version downwards and returns the first
 * one whose created RPCs the client still calls. A version with no resolvable
 * RPC is a refusal: the gate must never pass for lack of something to check.
 */
export function requiredRpcs(version, rpcNames, files, read) {
  const candidates = files
    .filter((file) => file.split("_")[0] <= version)
    .sort()
    .reverse();
  if (candidates.length === 0) {
    throw Error(`no migration at or below ${version} exists`);
  }
  for (const file of candidates) {
    const created = [...createdRpcs(read(file))].filter((name) => rpcNames.has(name));
    if (created.length > 0) return { file, rpcs: created.sort() };
  }
  throw Error(
    `no RPC created at or below ${version} is called by the client, so the deploy gate has nothing to prove`,
  );
}

/** RPC names the target project exposes, from OpenAPI 3 paths or v2 definitions. */
export function exposedRpcs(spec) {
  const names = new Set();
  for (const path of Object.keys(spec?.paths ?? {})) {
    const match = path.match(/^\/rpc\/([a-z0-9_]+)$/);
    if (match) names.add(match[1]);
  }
  for (const key of Object.keys(spec?.definitions ?? {})) {
    const match = key.match(/^public\.([a-z0-9_]+)$/);
    if (match) names.add(match[1]);
  }
  return names;
}

export async function fetchSchema(url, key, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${url.replace(/\/$/, "")}/rest/v1/`, {
    headers: { apikey: key, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw Error(`backend schema read failed with HTTP ${response.status}`);
  return response.json();
}

/** Recursively collects client source text under one directory. */
export function readClientSource(dir) {
  let text = "";
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile() || !/\.(?:ts|tsx)$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) {
      continue;
    }
    text += readFileSync(join(entry.parentPath ?? entry.path, entry.name), "utf8");
  }
  return text;
}

export async function main(env = process.env, deps = {}) {
  const root = deps.root ?? process.cwd();
  const log = deps.log ?? console.log;
  const read = deps.read ?? ((path) => readFileSync(join(root, path), "utf8"));
  const listMigrations =
    deps.listMigrations ?? (() => readdirSync(join(root, MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")));

  const version = schemaVersion(read(CAPABILITIES_PATH));
  const rpcNames = deps.rpcNames ?? clientRpcs(readClientSource(join(root, "apps/mobile/src")));
  const { file, rpcs } = requiredRpcs(
    version,
    rpcNames,
    listMigrations(),
    (name) => read(join(MIGRATIONS_DIR, name)),
  );

  const url = env.SUPABASE_URL || env.VITE_SUPABASE_URL;
  const key = env.SUPABASE_KEY || env.SUPABASE_SECRET_KEY;
  if (!url || !key) throw Error("missing SUPABASE_URL and SUPABASE_KEY for the readiness check");

  const spec = deps.spec ?? (await fetchSchema(url, key));
  const exposed = deps.exposed ?? exposedRpcs(spec);
  const missing = rpcs.filter((name) => !exposed.has(name));
  if (missing.length > 0) {
    log(
      `::error::the target backend is missing ${missing.length} RPC(s) this build calls from ${file}:`,
    );
    for (const name of missing) log(`  ${name}`);
    log("Dispatch backend-deploy for the migrations first; this web build was not published.");
    return 1;
  }
  log(`backend has all ${rpcs.length} required RPC(s) from ${file} (${version})`);
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`::error::${error.message}`);
      process.exitCode = 1;
    },
  );
}
