// Guards on the numbered-release workflow's two load-bearing promises:
// a red Edge suite stops the run, and the signed build starts from the commit
// that run tested. The 10 December re-audit found both broken: `!cancelled()`
// let the gate proceed after a failed Edge job, and `prepare` could rebuild on
// a newer `main` that no Edge suite or gate had seen.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";

const text = readFileSync(".github/workflows/release.yml", "utf8").replace(/\r\n/g, "\n");

/** The `if:` condition of one top-level job, matched at its own indentation. */
function jobIf(job) {
  const start = text.indexOf(`\n  ${job}:\n`);
  assert.ok(start >= 0, `${job} job exists`);
  const match = /\n[ ]{4}if: (.+)\n/.exec(text.slice(start));
  assert.ok(match, `${job} has an if condition`);
  return match[1];
}

/** One job's whole block, up to the next top-level job. */
function jobBlock(job, nextJob) {
  const start = text.indexOf(`\n  ${job}:\n`);
  const end = text.indexOf(`\n  ${nextJob}:\n`);
  assert.ok(start >= 0 && end > start, `${job} precedes ${nextJob}`);
  return text.slice(start, end);
}

test("a failed or skipped Edge suite stops the release gate", () => {
  assert.match(jobBlock("gate", "prepare"), /needs: \[decide, edge-gate\]/);
  assert.match(jobIf("gate"), /needs\.edge-gate\.result == 'success'/);
  // The build consumes the gate only on success; keep that explicit too.
  assert.match(jobIf("build"), /needs\.gate\.result == 'success'/);
});

test("prepare starts from the commit this run tested, never a newer main", () => {
  const prepare = jobBlock("prepare", "build");
  assert.match(prepare, /TESTED_SHA: \$\{\{ needs\.decide\.outputs\.gate_ref \}\}/);
  assert.match(prepare, /if \[ "\$BASE_SHA" != "\$TESTED_SHA" \]; then/);
  // A resume verifies the pin it will publish, not whatever main is now.
  assert.match(prepare, /git checkout --detach "\$RELEASE_SHA"/);
  // Rebuilding on the moved tip is exactly what shipped an untested tree.
  assert.doesNotMatch(prepare, /git reset --hard "\$NEW_MAIN"/);
  assert.match(prepare, /git push origin HEAD:main/);
});

test("the gates and the build all use the one ref the decision resolved", () => {
  // B08: the gates checked out the event commit while `prepare` and `build`
  // resumed the saved pin, so a resumed release could gate one tree and build
  // another.
  const decide = jobBlock("decide", "edge-gate");
  assert.match(decide, /gate_ref: \$\{\{ steps\.gate_ref\.outputs\.ref \}\}/);
  assert.match(decide, /pending\.commit/);
  assert.match(
    jobBlock("edge-gate", "gate"),
    /release_ref: \$\{\{ needs\.decide\.outputs\.gate_ref \}\}/,
  );
  assert.match(
    jobBlock("gate", "prepare"),
    /ref: \$\{\{ needs\.decide\.outputs\.gate_ref \}\}/,
  );
  assert.match(
    jobBlock("build", "publish"),
    /ref: \$\{\{ needs\.prepare\.outputs\.release_sha \|\| needs\.decide\.outputs\.gate_ref \}\}/,
  );
  // A resume refuses when the record and this run's gate disagree, and that
  // decision lives in the tested module rather than inline shell.
  assert.match(
    jobBlock("prepare", "build"),
    /DECISION=\$\(node scripts\/release\/prepare-decision\.mjs\)/,
  );
  // The reusable Edge suite honours the ref it is given; push and PR runs use
  // their own commit.
  const edge = readFileSync(".github/workflows/edge-tests.yml", "utf8").replace(/\r\n/g, "\n");
  assert.match(edge, /ref: \$\{\{ inputs\.release_ref \|\| github\.sha \}\}/);
});

test("publish still requires the signed build and the prepared commit", () => {
  const condition = jobIf("publish");
  assert.match(condition, /needs\.build\.result == 'success'/);
  assert.match(condition, /needs\.prepare\.result == 'success'/);
});
