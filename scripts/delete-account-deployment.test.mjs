import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DELETE_ACCOUNT_ENTRY,
  FUNCTION_SPECS,
  READBACK_WINDOW_MS,
  STAFF_DELETE_ACCOUNT_ENTRY,
  STAFF_DELETE_ACCOUNT_SLUG,
  assertDeployedFunction,
  assertRevisionAdvanced,
  assertReviewed,
  deployWorker,
  fetchFunctionReadback,
  localImports,
  sourceDigest,
} from "./delete-account-deployment.mjs";

const deployText = readFileSync(".github/workflows/backend-deploy.yml", "utf8").replace(/\r\n/g, "\n");

/** One workflow step's text, from its `- name:` to the next step. */
function stepText(name) {
  const start = deployText.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `${name} step exists`);
  const next = deployText.indexOf("\n      - ", start + 1);
  return deployText.slice(start, next === -1 ? undefined : next);
}

/** Every `run:` script body in the workflow, so interpolation can be refused. */
function runBodies() {
  const bodies = [];
  const lines = deployText.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const opener = /^(\s*)run:\s*\|$/.exec(lines[i]);
    if (!opener) continue;
    const indent = opener[1].length;
    const body = [];
    for (i += 1; i < lines.length; i += 1) {
      const line = lines[i];
      const lead = line.length - line.trimStart().length;
      if (line.trim() !== "" && lead <= indent) {
        i -= 1;
        break;
      }
      body.push(line);
    }
    bodies.push(body.join("\n"));
  }
  return bodies;
}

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

// The 10 December re-audit found the digest compared only after the deploy, so
// a stale paste replaced the live worker and then turned the job red. The
// workflow now delegates the whole sequence to one guarded command.
test("each worker step delegates the ordered commands to the guarded script", () => {
  for (const [name, slug] of [
    ["Deploy delete-account", "delete-account"],
    ["Deploy staff-delete-account", "staff-delete-account"],
  ]) {
    const step = stepText(name);
    assert.match(
      step,
      new RegExp(`node scripts/delete-account-deployment\\.mjs --deploy ${slug}`),
      `${name}: the guarded deploy command is missing`,
    );
    assert.doesNotMatch(step, new RegExp(`supabase functions deploy ${slug}`), `${name}: raw deploy remains`);
    assert.doesNotMatch(step, /--check/, `${name}: the check belongs inside --deploy`);
  }
});

test("the deploy commands run as baseline, link, deploy, bound readback — in that order", async () => {
  for (const slug of Object.keys(FUNCTION_SPECS)) {
    const env = {
      PROJECT_REF: "a".repeat(20),
      SUPABASE_ACCESS_TOKEN: "synthetic-token",
      [FUNCTION_SPECS[slug].digestEnv]: sourceDigest(undefined, slug),
    };
    const calls = [];
    const result = await deployWorker(slug, {
      env,
      readFunction: async (_ref, _token, readSlug) => {
        calls.push(["read", readSlug]);
        return { found: true, fn: { version: 4 } };
      },
      run: (command, args) => calls.push([command, args]),
      verify: async (verifiedSlug, options) => {
        calls.push(["verify", verifiedSlug]);
        assert.equal(options.digest, env[FUNCTION_SPECS[slug].digestEnv]);
        assert.deepEqual(options.baseline, { version: 4 });
        return { digest: options.digest, version: 5, updatedAt: "now" };
      },
    });
    assert.deepEqual(calls, [
      ["read", slug],
      ["supabase", ["link", "--project-ref", env.PROJECT_REF]],
      ["supabase", ["functions", "deploy", slug, "--project-ref", env.PROJECT_REF, "--yes"]],
      ["verify", slug],
    ]);
    assert.equal(result.version, 5);
  }
});

test("an existing function with no readable revision is refused before the upload", async () => {
  // The re-audit found that a successful metadata read without `version` became
  // the same null baseline as a 404, so any later revision passed as bound.
  const calls = [];
  await assert.rejects(
    deployWorker("delete-account", {
      env: {
        PROJECT_REF: "a".repeat(20),
        SUPABASE_ACCESS_TOKEN: "synthetic-token",
        DELETE_ACCOUNT_DIGEST: sourceDigest(undefined, "delete-account"),
      },
      readFunction: async () => ({ found: true, fn: { status: "ACTIVE" } }),
      run: () => calls.push("ran"),
      verify: () => calls.push("verified"),
    }),
    /reports no usable revision/,
  );
  assert.deepEqual(calls, []);
});

test("a zero, negative or fractional revision is refused before the upload", async () => {
  // The first fix accepted any integer, so 0 and -3 reached `link` and `deploy`
  // and failed only in readback. Validate the baseline where it is read.
  for (const version of [0, -3, 4.5, "7"]) {
    const calls = [];
    await assert.rejects(
      deployWorker("delete-account", {
        env: {
          PROJECT_REF: "a".repeat(20),
          SUPABASE_ACCESS_TOKEN: "synthetic-token",
          DELETE_ACCOUNT_DIGEST: sourceDigest(undefined, "delete-account"),
        },
        readFunction: async () => ({ found: true, fn: { status: "ACTIVE", version } }),
        run: () => calls.push("ran"),
        verify: () => calls.push("verified"),
      }),
      /reports no usable revision/,
    );
    assert.deepEqual(calls, [], `version ${JSON.stringify(version)} must not deploy`);
  }
});

test("only a 404 readback means no function exists", async () => {
  // The deploy path receives `{ found, fn }`; this pins the HTTP mapping that
  // produces it, so a 500 can never become "not deployed yet".
  const original = globalThis.fetch;
  try {
    let requested;
    globalThis.fetch = async (url) => {
      requested = String(url);
      return new Response(null, { status: 404 });
    };
    assert.deepEqual(await fetchFunctionReadback("a".repeat(20), "token", "delete-account"), {
      found: false,
      fn: null,
    });
    assert.match(requested, /\/projects\/a{20}\/functions\/delete-account$/);

    globalThis.fetch = async () => new Response(null, { status: 500 });
    await assert.rejects(
      fetchFunctionReadback("a".repeat(20), "token", "delete-account"),
      /HTTP 500/,
    );

    globalThis.fetch = async () =>
      new Response(JSON.stringify({ version: 7, status: "ACTIVE" }), { status: 200 });
    assert.deepEqual(await fetchFunctionReadback("a".repeat(20), "token", "delete-account"), {
      found: true,
      fn: { version: 7, status: "ACTIVE" },
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("a recorded 404 still allows a first deploy with no baseline", async () => {
  const calls = [];
  await deployWorker("delete-account", {
    env: {
      PROJECT_REF: "a".repeat(20),
      SUPABASE_ACCESS_TOKEN: "synthetic-token",
      DELETE_ACCOUNT_DIGEST: sourceDigest(undefined, "delete-account"),
    },
    readFunction: async () => ({ found: false, fn: null }),
    run: (command, args) => calls.push([command, args]),
    verify: async (_slug, options) => {
      assert.deepEqual(options.baseline, { version: null });
      return { version: 1 };
    },
  });
  assert.deepEqual(calls, [
    ["supabase", ["link", "--project-ref", "a".repeat(20)]],
    ["supabase", ["functions", "deploy", "delete-account", "--project-ref", "a".repeat(20), "--yes"]],
  ]);
});

test("a readback revision that is not newer than the pre-deploy one is refused", () => {
  // The 10 December re-audit: a revision from someone else inside the window
  // could satisfy the old readback. The post revision must be strictly newer.
  assert.equal(assertRevisionAdvanced(4, 5), 5);
  assert.equal(assertRevisionAdvanced(null, 1), 1);
  assert.equal(assertRevisionAdvanced(undefined, 9), 9);
  assert.throws(() => assertRevisionAdvanced(4, 4), /not newer than the pre-deploy revision 4/);
  assert.throws(() => assertRevisionAdvanced(5, 4), /not newer than the pre-deploy revision 5/);
  assert.throws(() => assertRevisionAdvanced(4, null), /no revision number/);
  assert.throws(() => assertRevisionAdvanced(4, 4.5), /no revision number/);
  assert.throws(() => assertRevisionAdvanced("4", 5), /pre-deploy revision number was unreadable/);
});

test("a stale reviewed digest stops before any deploy command or readback", async () => {
  const calls = [];
  await assert.rejects(
    deployWorker("delete-account", {
      env: {
        PROJECT_REF: "a".repeat(20),
        SUPABASE_ACCESS_TOKEN: "synthetic-token",
        DELETE_ACCOUNT_DIGEST: "b".repeat(64),
      },
      run: () => calls.push("ran"),
      verify: () => calls.push("verified"),
    }),
    /does not match/,
  );
  assert.deepEqual(calls, []);
});

test("a missing project or token stops before the digest is even read", async () => {
  const calls = [];
  await assert.rejects(
    deployWorker("delete-account", {
      env: { DELETE_ACCOUNT_DIGEST: "a".repeat(64) },
      run: () => calls.push("ran"),
    }),
    /missing broker configuration/,
  );
  assert.deepEqual(calls, []);
});

test("dispatch digests reach the shell as environment data, never as script text", () => {
  for (const body of runBodies()) {
    assert.doesNotMatch(
      body,
      /\$\{\{\s*inputs\.(delete_account_digest|staff_delete_account_digest)\s*\}\}/,
      "a dispatch digest is interpolated into a run script",
    );
  }
  assert.match(deployText, /DELETE_ACCOUNT_DIGEST: \$\{\{ inputs\.delete_account_digest \}\}/);
  assert.match(deployText, /STAFF_DELETE_ACCOUNT_DIGEST: \$\{\{ inputs\.staff_delete_account_digest \}\}/);
  assert.match(deployText, /\^\[0-9a-f\]\{64\}\$/);
});
