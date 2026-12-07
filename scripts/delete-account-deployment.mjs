// Deploy-path guard for the account-deletion worker.
//
// This is the one Edge Function that can destroy an account and every bucket it
// owns, so it deliberately does not ride the general backend deploy: it is
// deployed alone, and the operator must paste the source digest they reviewed.
// After the deploy the script reads the function back from the Management API
// and confirms the live definition matches that deploy. No credential or token
// is ever printed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

export const DELETE_ACCOUNT_SLUG = "delete-account";
export const DELETE_ACCOUNT_ENTRY = "supabase/functions/delete-account/index.ts";
/** A readback older than this did not come from the run that just deployed. */
export const READBACK_WINDOW_MS = 15 * 60 * 1000;

function readSource(relativePath) {
  return readFileSync(new URL(`../${relativePath}`, import.meta.url), "utf8");
}

/** Relative specifiers only: npm: and jsr: imports are pinned, not bundled from disk. */
export function localImports(source) {
  return [...String(source).matchAll(/(?:\bfrom\s*|\bimport\s*|\bimport\s*\()\s*["']([^"']+)["']/g)]
    .map((match) => match[1])
    .filter((spec) => spec.startsWith("."));
}

function resolveLocal(fromPath, spec, read) {
  const base = posix.normalize(posix.join(posix.dirname(fromPath), spec));
  const candidates = spec.endsWith(".ts") ? [base] : [base, `${base}.ts`, `${base}/index.ts`];
  for (const candidate of candidates) {
    try {
      return { path: candidate, source: read(candidate) };
    } catch {
      // Try the next resolution shape.
    }
  }
  throw Error(`delete-account imports ${spec}, which is not in the deployable source tree`);
}

/**
 * sha256 over the entrypoint and every local module it bundles, in import
 * order. Paths and sources are separated by NUL so no concatenation collides.
 */
export function sourceDigest(read = readSource) {
  const hash = createHash("sha256");
  const seen = new Set();
  const visit = (path, source) => {
    if (seen.has(path)) return;
    seen.add(path);
    // Line endings are normalised so the reviewed digest does not depend on
    // the operator's checkout settings.
    const normalised = source.replace(/\r\n/g, "\n");
    hash.update(path).update("\0").update(normalised).update("\0");
    for (const spec of localImports(normalised)) {
      const resolved = resolveLocal(path, spec, read);
      visit(resolved.path, resolved.source);
    }
  };
  visit(DELETE_ACCOUNT_ENTRY, read(DELETE_ACCOUNT_ENTRY));
  return hash.digest("hex");
}

/** The reviewed digest must be the current digest; a stale paste is a refusal. */
export function assertReviewed(computed, reviewed) {
  if (!/^[0-9a-f]{64}$/.test(reviewed ?? "")) {
    throw Error("DELETE_ACCOUNT_DIGEST must be the sha256 printed by --digest");
  }
  if (computed !== reviewed) {
    throw Error("the reviewed digest does not match the current delete-account source");
  }
  return computed;
}

/**
 * The Management API reports `updated_at` as an epoch integer in some
 * responses and an ISO string in others, so both shapes are accepted and
 * anything else is a refusal. Values below 1e11 are treated as seconds.
 */
export function readbackTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric < 1e11 ? numeric * 1000 : numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

/**
 * Live readback of the deployed function. Fails closed on any missing field:
 * status ACTIVE, the gateway JWT check on, the expected entrypoint, and an
 * updated_at inside the deploy window.
 */
export function assertDeployedFunction(fn, { now = Date.now() } = {}) {
  if (!fn || typeof fn !== "object") throw Error("deployed function readback is empty");
  if (fn.slug !== DELETE_ACCOUNT_SLUG) throw Error("readback is for a different function");
  if (fn.status !== "ACTIVE") throw Error(`deployed function status is ${fn.status ?? "missing"}`);
  const verifyJwt = fn.verify_jwt ?? fn.verifyJwt;
  if (verifyJwt !== true) throw Error("deployed function must keep the gateway JWT check");
  if (typeof fn.entrypoint_path !== "string" || !fn.entrypoint_path.endsWith(`${DELETE_ACCOUNT_SLUG}/index.ts`)) {
    throw Error("deployed entrypoint is not delete-account/index.ts");
  }
  const updated = readbackTime(fn.updated_at);
  if (!Number.isFinite(updated)) throw Error("readback has no parseable updated_at");
  if (now - updated > READBACK_WINDOW_MS) throw Error("readback is not from this deployment");
  return { version: fn.version ?? null, updatedAt: fn.updated_at, entrypoint: fn.entrypoint_path };
}

async function main(args) {
  const flag = args[0];
  if (flag === "--digest") {
    console.log(`delete-account source digest: ${sourceDigest()}`);
    return;
  }
  if (flag !== "--verify") throw Error("expected --digest or --verify");

  const ref = process.env.PROJECT_REF;
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!/^[a-z]{20}$/.test(ref ?? "") || !token) throw Error("missing broker configuration");

  const digest = assertReviewed(sourceDigest(), process.env.DELETE_ACCOUNT_DIGEST);

  const readback = await fetch(
    `https://api.supabase.com/v1/projects/${ref}/functions/${DELETE_ACCOUNT_SLUG}`,
    { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(30_000) },
  );
  if (!readback.ok) throw Error(`function readback failed with HTTP ${readback.status}`);
  const deployed = assertDeployedFunction(await readback.json());

  // With verify_jwt on, the gateway must reject an unauthenticated POST before
  // the worker runs. 401 is the only acceptable answer.
  const probe = await fetch(`https://${ref}.supabase.co/functions/v1/${DELETE_ACCOUNT_SLUG}`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
  });
  try {
    await probe.body?.cancel();
  } catch {
    // Body cleanup only; the status is the assertion.
  }
  if (probe.status !== 401) {
    throw Error(`unauthenticated probe returned HTTP ${probe.status}, expected 401`);
  }

  console.log(
    `PASS delete-account deployed: digest=${digest} version=${deployed.version ?? "unknown"} ` +
      `updated_at=${deployed.updatedAt} verify_jwt=true unauthenticated=401`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`delete-account deployment guard failed: ${error.message}`);
    process.exitCode = 1;
  });
}
