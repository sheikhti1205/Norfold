import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { load } from "js-yaml";

test("CI defaults to read-only contents with no unnecessary job token grants", () => {
  const workflow = load(readFileSync(".github/workflows/ci.yml", "utf8"));
  assert.deepEqual(workflow.permissions, { contents: "read" });
  for (const [name, job] of Object.entries(workflow.jobs)) {
    const permissions = job.permissions ?? workflow.permissions;
    assert.equal(typeof permissions, "object", `${name} must not use read-all or write-all`);
    for (const [scope, access] of Object.entries(permissions)) {
      assert.ok(access === "none" || (scope === "contents" && access === "read"),
        `${name} does not need ${scope}: ${access}`);
    }
  }
});

// Native Web Locks (including pending-query and abort semantics) arrived in
// Node 24.5. Do not replace the real messaging lock tests with a mutex mock.
//
// The version lives in exactly one place, .nvmrc, so this guard checks the
// single source of truth instead of a literal in each workflow.
const nvmrc = readFileSync(".nvmrc", "utf8").trim();
const [nvmrcMajor, nvmrcMinor, nvmrcPatch] = nvmrc.split(".").map(Number);
assert.ok(
  Number.isInteger(nvmrcMajor) && Number.isInteger(nvmrcMinor) && Number.isInteger(nvmrcPatch),
  `.nvmrc must pin an exact x.y.z Node patch, got ${JSON.stringify(nvmrc)}`,
);
assert.ok(
  nvmrcMajor > 24 || (nvmrcMajor === 24 && nvmrcMinor >= 5),
  `.nvmrc pins Node ${nvmrc}, but the full suite needs 24.5+ for navigator.locks`,
);

for (const [file, job] of [["ci.yml", "check"], ["release.yml", "gate"]]) {
  test(`${file} full mobile test job uses the pinned Node with native Web Locks`, () => {
    const workflow = readFileSync(`.github/workflows/${file}`, "utf8");
    const jobs = workflow.split(/(?=^ {2}[a-zA-Z0-9_-]+:\s*$)/m);
    const lane = jobs.find((part) => part.startsWith(`  ${job}:`));
    assert.ok(lane, `missing ${job} job`);
    const mobilePackage = JSON.parse(readFileSync("apps/mobile/package.json", "utf8")).name;
    assert.ok(lane.includes(`npm test -w ${mobilePackage}`),
      "the full suite must target the current mobile workspace");
    assert.ok(/node-version-file: \.nvmrc/.test(lane),
      "the full suite must read the single Node pin in .nvmrc, never a literal");
    assert.ok(!/node-version:/.test(lane),
      "a literal node-version would drift from .nvmrc");
  });
}

test("CI executes the runtime regression", () => {
  assert.ok(/run: node --test[^\n]*scripts\/ci-test-runtime\.test\.mjs/.test(
    readFileSync(".github/workflows/ci.yml", "utf8")));
});

for (const file of ["mediaAdapters", "purgeHistory", "session.media"]) {
  test(`${file} scratch databases use the platform temp directory`, () => {
    const source = readFileSync(`apps/mobile/src/services/messaging/${file}.test.ts`, "utf8");
    assert.ok(!source.includes('mkdtempSync("/tmp/opencode/'),
      "a fresh CI runner has no assistant-private temp parent");
    assert.match(source, /import \{ tmpdir \} from "node:os"/);
    assert.match(source, /mkdtempSync\(join\(tmpdir\(\), "[a-z-]+"\)\)/);
  });
}
