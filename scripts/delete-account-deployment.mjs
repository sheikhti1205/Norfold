// Deploy-path guard for the account-deletion workers.
//
// These are the Edge Functions that can destroy an account and every bucket it
// owns, so they deliberately do not ride the general backend deploy: each is
// deployed alone, and the operator must paste the source digest they reviewed.
// `--check` asserts that digest against the checked-out source BEFORE the
// deploy. `--deploy` records the live revision before the upload and requires
// the readback to be a strictly newer revision of the same function inside the
// window, so a recent revision from someone else cannot satisfy it. `--verify`
// is a live metadata check with no deploy behind it: it reads the same fields
// but never claims this run replaced anything. No credential or token is ever
// printed.
//
// Two workers share this guard because they share the blast radius:
//   delete-account        takes no account parameter; it deletes only the uid
//                         in the caller's own session.
//   staff-delete-account  takes a verified request id; the database resolves
//                         the account and checks data_delete.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";
import { fileURLToPath } from "node:url";

export const DELETE_ACCOUNT_SLUG = "delete-account";
export const DELETE_ACCOUNT_ENTRY = "supabase/functions/delete-account/index.ts";
export const STAFF_DELETE_ACCOUNT_SLUG = "staff-delete-account";
export const STAFF_DELETE_ACCOUNT_ENTRY = "supabase/functions/staff-delete-account/index.ts";
/** A readback older than this did not come from the run that just deployed. */
export const READBACK_WINDOW_MS = 15 * 60 * 1000;

/** Per-worker deploy facts. The reviewed digest env name is per worker. */
export const FUNCTION_SPECS = Object.freeze({
  [DELETE_ACCOUNT_SLUG]: {
    entry: DELETE_ACCOUNT_ENTRY,
    digestEnv: "DELETE_ACCOUNT_DIGEST",
  },
  [STAFF_DELETE_ACCOUNT_SLUG]: {
    entry: STAFF_DELETE_ACCOUNT_ENTRY,
    digestEnv: "STAFF_DELETE_ACCOUNT_DIGEST",
  },
});

function specFor(slug) {
  const spec = FUNCTION_SPECS[slug];
  if (!spec) throw Error(`unknown deletion worker: ${slug}`);
  return spec;
}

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
  throw Error(`a deletion worker imports ${spec}, which is not in the deployable source tree`);
}

/**
 * sha256 over the entrypoint and every local module it bundles, in import
 * order. Paths and sources are separated by NUL so no concatenation collides.
 */
export function sourceDigest(read = readSource, slug = DELETE_ACCOUNT_SLUG) {
  const { entry } = specFor(slug);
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
  visit(entry, read(entry));
  return hash.digest("hex");
}

/** The reviewed digest must be the current digest; a stale paste is a refusal. */
export function assertReviewed(computed, reviewed) {
  if (!/^[0-9a-f]{64}$/.test(reviewed ?? "")) {
    throw Error("the reviewed digest must be the sha256 printed by --digest");
  }
  if (computed !== reviewed) {
    throw Error("the reviewed digest does not match the current worker source");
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
export function assertDeployedFunction(fn, { now = Date.now(), slug = DELETE_ACCOUNT_SLUG } = {}) {
  if (!fn || typeof fn !== "object") throw Error("deployed function readback is empty");
  if (fn.slug !== slug) throw Error("readback is for a different function");
  if (fn.status !== "ACTIVE") throw Error(`deployed function status is ${fn.status ?? "missing"}`);
  const verifyJwt = fn.verify_jwt ?? fn.verifyJwt;
  if (verifyJwt !== true) throw Error("deployed function must keep the gateway JWT check");
  if (typeof fn.entrypoint_path !== "string" || !fn.entrypoint_path.endsWith(`${slug}/index.ts`)) {
    throw Error(`deployed entrypoint is not ${slug}/index.ts`);
  }
  const updated = readbackTime(fn.updated_at);
  if (!Number.isFinite(updated)) throw Error("readback has no parseable updated_at");
  if (now - updated > READBACK_WINDOW_MS) throw Error("readback is not from this deployment");
  return { version: fn.version ?? null, updatedAt: fn.updated_at, entrypoint: fn.entrypoint_path };
}

/**
 * The Management API increments `version` on every replacement of a function.
 * A readback is bound to this deploy only when its revision is a positive
 * integer and strictly newer than the one read before the upload. Only a 404
 * (no function yet) gives no baseline; a function that exists but reports no
 * revision is refused before the upload.
 */
export function assertRevisionAdvanced(before, after) {
  if (!Number.isInteger(after) || after <= 0) {
    throw Error("readback has no revision number, so it cannot be bound to this deploy");
  }
  if (before !== null && before !== undefined) {
    if (!Number.isInteger(before) || before <= 0) {
      throw Error("the pre-deploy revision number was unreadable");
    }
    if (after <= before) {
      throw Error(
        `readback revision ${after} is not newer than the pre-deploy revision ${before}`,
      );
    }
  }
  return after;
}

/**
 * One Management API read of the live function. A 404 is reported as "not
 * deployed yet" so the caller can treat the first deploy as having no
 * baseline; every other failure is a refusal, never an assumed state.
 */
export async function fetchFunctionReadback(ref, token, slug) {
  const response = await fetch(`https://api.supabase.com/v1/projects/${ref}/functions/${slug}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) return { found: false, fn: null };
  if (!response.ok) throw Error(`function readback failed with HTTP ${response.status}`);
  return { found: true, fn: await response.json() };
}

/** Runs one deploy command. Injected in tests so no CLI or project is needed. */
export function runCommand(command, args, { env = process.env } = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", env });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw Error(`${command} ${args.slice(0, 2).join(" ")} failed with exit ${result.status}`);
  }
}

/**
 * The deploy sequence for one worker, in order: reviewed digest, the live
 * revision before the upload, link, deploy, then the bound readback. A stale
 * digest throws before any network call or command, so no command can replace
 * the live worker. The baseline read and the deploy are serialized by the
 * workflow's deploy concurrency group, so the only revision between them is
 * this run's own. Exported so the guard test exercises the exact commands the
 * workflow runs, through a fake runner, instead of matching the workflow's
 * YAML text.
 */
export async function deployWorker(
  slug,
  {
    env = process.env,
    run = runCommand,
    verify = verifyDeployment,
    readFunction = fetchFunctionReadback,
  } = {},
) {
  const spec = specFor(slug);
  const ref = env.PROJECT_REF;
  const token = env.SUPABASE_ACCESS_TOKEN;
  if (!/^[a-z]{20}$/.test(ref ?? "") || !token) throw Error("missing broker configuration");
  const digest = assertReviewed(sourceDigest(readSource, slug), env[spec.digestEnv]);
  const before = await readFunction(ref, token, slug);
  // A 404 is the only case with no baseline. A function that exists but does
  // not report a positive revision cannot be bound to this deploy: treating it
  // as a first deploy would accept any positive revision afterwards, and 0 or a
  // negative value would pass here only to fail during readback.
  if (before.found && !(Number.isSafeInteger(before.fn?.version) && before.fn.version > 0)) {
    throw Error("the live function reports no usable revision, so this deploy cannot be bound to it");
  }
  const baseline = { version: before.found ? before.fn.version : null };
  run("supabase", ["link", "--project-ref", ref], { env });
  run("supabase", ["functions", "deploy", slug, "--project-ref", ref, "--yes"], { env });
  return verify(slug, { ref, token, digest, baseline });
}

/**
 * Readback after a deploy: identity, JWT mode, entrypoint, the 401 probe and,
 * when a baseline is supplied, a revision strictly newer than that baseline.
 * Without a baseline this is a live metadata check: the fields and the probe
 * are real, but nothing proves this process replaced the worker.
 */
export async function verifyDeployment(
  slug,
  { ref, token, digest, now = Date.now(), baseline, readFunction = fetchFunctionReadback },
) {
  if (!/^[a-z]{20}$/.test(ref ?? "") || !token) throw Error("missing broker configuration");
  const reviewed = assertReviewed(sourceDigest(readSource, slug), digest);

  const live = await readFunction(ref, token, slug);
  if (!live.found) throw Error("deployed function readback is empty");
  const deployed = assertDeployedFunction(live.fn, { slug, now });
  const bound = baseline !== undefined && baseline !== null;
  if (bound) assertRevisionAdvanced(baseline.version ?? null, deployed.version);
  const revision = deployed.version ?? null;

  // With verify_jwt on, the gateway must reject an unauthenticated POST before
  // the worker runs. 401 is the only acceptable answer.
  const probe = await fetch(`https://${ref}.supabase.co/functions/v1/${slug}`, {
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
  return {
    digest: reviewed,
    version: revision,
    updatedAt: deployed.updatedAt,
    revisionBound: bound,
    baselineVersion: bound ? (baseline.version ?? null) : null,
  };
}

async function main(args) {
  const flag = args[0];
  const slug = args[1] ?? DELETE_ACCOUNT_SLUG;
  const spec = specFor(slug);
  if (flag === "--digest") {
    console.log(`${slug} source digest: ${sourceDigest(readSource, slug)}`);
    return;
  }
  if (flag === "--check") {
    // Pre-deploy gate: the pasted digest must match the checked-out source
    // before the worker is replaced. No network call and no credential: the
    // check is a local hash comparison, so running it first cannot mutate
    // anything.
    const digest = assertReviewed(sourceDigest(readSource, slug), process.env[spec.digestEnv]);
    console.log(`${slug}: reviewed digest matches the source tree (${digest})`);
    return;
  }
  if (flag === "--deploy") {
    const deployed = await deployWorker(slug);
    const revision = `${deployed.baselineVersion ?? "none"} -> ${deployed.version}`;
    console.log(
      `PASS ${slug} deployed by this run: digest=${deployed.digest} revision=${revision} ` +
        `updated_at=${deployed.updatedAt} verify_jwt=true unauthenticated=401`,
    );
    return;
  }
  if (flag !== "--verify") throw Error("expected --digest, --check, --deploy or --verify");

  const ref = process.env.PROJECT_REF;
  const token = process.env.SUPABASE_ACCESS_TOKEN;
  if (!/^[a-z]{20}$/.test(ref ?? "") || !token) throw Error("missing broker configuration");
  const deployed = await verifyDeployment(slug, {
    ref,
    token,
    digest: process.env[spec.digestEnv],
  });

  // No baseline: this run did not deploy, so the words "deployed" and "this
  // run" would be false. The checks are real; the deployment record is not.
  console.log(
    `PASS ${slug} live metadata check (no deploy performed by this command): ` +
      `digest=${deployed.digest} version=${deployed.version ?? "unknown"} ` +
      `updated_at=${deployed.updatedAt} verify_jwt=true unauthenticated=401`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`deletion worker deployment guard failed: ${error.message}`);
    process.exitCode = 1;
  });
}
