#!/usr/bin/env node
/**
 * D02 preflight: refuse a migration push when a legacy database already holds
 * two open deletion cases bound to one Auth identity.
 *
 * `20261210050000` creates a unique partial index on
 * `account_deletion_requests (purge_account_id)` for open cases. A database
 * that predates the hardening can hold two `IN_PROGRESS` cases with the same
 * `purge_account_id` (an address that moved to a different Auth account
 * between two admissions). The index then cannot be created and the whole
 * migration rolls back, so the failure surfaces late and without the ids.
 *
 * This runs the read-only preflight documented in
 * `docs/runbooks/account-deletion.md` against the target project before
 * `supabase db push` and exits non-zero, naming every bound account and its
 * case ids, when duplicates exist. Nothing is deleted or reconciled here: the
 * runbook's recovery is a human decision.
 *
 * Environment: SUPABASE_ACCESS_TOKEN, PROJECT_REF (or SUPABASE_PROJECT_REF),
 * SUPABASE_DB_PASSWORD. The runner reaches the database through the project's
 * IPv4 pooler, the same route `backend-deploy.yml` already uses for Vault.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Exported so a test can hold the runbook and this tool to the same query. */
export const DUPLICATE_PREFLIGHT_SQL = `select coalesce(
         (select jsonb_agg(
                   jsonb_build_object(
                     'purgeAccountId', g.purge_account_id,
                     'openCases', g.open_cases,
                     'caseIds', g.case_ids)
                   order by g.purge_account_id)
            from (select purge_account_id,
                         count(*) as open_cases,
                         array_agg(id order by requested_at) as case_ids
                    from public.account_deletion_requests
                   where status = 'IN_PROGRESS'
                     and purge_account_id is not null
                   group by purge_account_id
                  having count(*) > 1) g),
         '[]'::jsonb)::text;`;

const TABLE_EXISTS_SQL =
  "select to_regclass('public.account_deletion_requests') is not null;";

/**
 * Parses the one jsonb row the preflight returns. An empty or unreadable row
 * is a refusal, never "no duplicates": a broken read must not let the push
 * through.
 */
export function parsePreflight(stdout) {
  const text = String(stdout ?? "").trim();
  if (text === "") throw Error("the duplicate-case preflight returned no row");
  let groups;
  try {
    groups = JSON.parse(text);
  } catch {
    throw Error(`the duplicate-case preflight returned unreadable output: ${text.slice(0, 120)}`);
  }
  if (!Array.isArray(groups)) {
    throw Error("the duplicate-case preflight did not return a list");
  }
  return groups.map((group) => {
    const purgeAccountId = group?.purgeAccountId;
    const openCases = group?.openCases;
    const caseIds = group?.caseIds;
    if (typeof purgeAccountId !== "string" || purgeAccountId === "") {
      throw Error("the duplicate-case preflight returned a group without an account id");
    }
    if (!Number.isInteger(openCases) || openCases < 2) {
      throw Error(`the duplicate-case preflight returned a bad case count for ${purgeAccountId}`);
    }
    if (!Array.isArray(caseIds) || caseIds.some((id) => typeof id !== "string" || id === "")) {
      throw Error(`the duplicate-case preflight returned no case ids for ${purgeAccountId}`);
    }
    return { purgeAccountId, openCases, caseIds };
  });
}

/** The Management API reports the pooler as an object or a list of pools. */
export function readPooler(payload) {
  const pool = Array.isArray(payload)
    ? payload.find((entry) => entry?.database_type === "PRIMARY") ?? payload[0]
    : payload;
  const host = pool?.db_host;
  const port = pool?.db_port;
  if (typeof host !== "string" || host === "" || port === undefined || port === null) {
    throw Error("could not read the project's pooler host");
  }
  return { host, port: String(port) };
}

export async function fetchPooler(ref, token, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(
    `https://api.supabase.com/v1/projects/${ref}/config/database/pooler`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) throw Error(`pooler configuration read failed with HTTP ${response.status}`);
  return readPooler(await response.json());
}

/**
 * Opens the target database and returns a runner for one read-only query.
 * Injected in tests so no project, pooler or psql binary is needed.
 */
export async function openDatabase(env) {
  const ref = env.PROJECT_REF || env.SUPABASE_PROJECT_REF;
  const token = env.SUPABASE_ACCESS_TOKEN;
  if (!/^[a-z]{20}$/.test(ref ?? "") || !token) throw Error("missing backend configuration");
  const pooler = await fetchPooler(ref, token);
  return (sql) => {
    const result = spawnSync(
      "psql",
      [
        "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1",
        "-h", pooler.host, "-p", pooler.port,
        "-U", `postgres.${ref}`, "-d", "postgres",
        "-c", sql,
      ],
      {
        encoding: "utf8",
        env: { ...env, PGPASSWORD: env.SUPABASE_DB_PASSWORD ?? "" },
        maxBuffer: 4 * 1024 * 1024,
      },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) {
      throw Error(`the duplicate-case preflight query failed (psql exit ${result.status})`);
    }
    return result.stdout;
  };
}

export async function main(env = process.env, { open = openDatabase, log = console.log } = {}) {
  const runSql = await open(env);
  const present = String(runSql(TABLE_EXISTS_SQL)).trim();
  if (present !== "t" && present !== "true") {
    log("account_deletion_requests does not exist yet; nothing to reconcile");
    return 0;
  }
  const groups = parsePreflight(runSql(DUPLICATE_PREFLIGHT_SQL));
  if (groups.length === 0) {
    log("no duplicate open deletion cases; the unique index can be created");
    return 0;
  }
  log("::error::duplicate open deletion cases are bound to one Auth identity");
  for (const group of groups) {
    log(
      `  ${group.purgeAccountId}: ${group.openCases} open cases -> ${group.caseIds.join(", ")}`,
    );
  }
  log(
    "Reconcile per docs/runbooks/account-deletion.md before pushing: finish the purge on " +
      "one case and complete or reject the others. Nothing was changed.",
  );
  return 1;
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
