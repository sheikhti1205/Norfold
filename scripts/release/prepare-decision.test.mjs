/**
 * The `prepare` decision, exercised as a function and against a real Git
 * fixture. The 10 December re-audit found this decision only checked as text in
 * the workflow, so a resumed release could build a tree the gates never saw
 * (B07/B08).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { decidePreparation, main } from "./prepare-decision.mjs";

const PENDING = {
  tag: "v0.22.0",
  version: "0.22.0",
  versionCode: 101093,
  commit: "a".repeat(40),
};

function input(overrides = {}) {
  return {
    pending: null,
    version: "0.22.0",
    code: "101093",
    baseSha: "b".repeat(40),
    testedSha: "b".repeat(40),
    commitExists: false,
    ...overrides,
  };
}

test("a fresh release starts on the tree this run gated", () => {
  assert.deepEqual(decidePreparation(input()), { action: "fresh", releaseSha: null });
});

test("a fresh release refuses a main that moved past the tested commit", () => {
  assert.throws(
    () => decidePreparation(input({ baseSha: "c".repeat(40) })),
    /main is at c+ but this run tested b+; refusing to publish an untested tree - re-run the release/,
  );
});

test("a matching pendingRelease resumes at its pin", () => {
  assert.deepEqual(
    decidePreparation(input({ pending: PENDING, testedSha: PENDING.commit, commitExists: true })),
    { action: "resume", releaseSha: PENDING.commit },
  );
});

test("a pendingRelease for another version does not hijack this decision", () => {
  assert.deepEqual(
    decidePreparation(input({ pending: { ...PENDING, version: "0.21.1" } })),
    { action: "fresh", releaseSha: null },
  );
});

test("a record without a commit pin is refused instead of resuming at HEAD", () => {
  assert.throws(
    () => decidePreparation(input({ pending: { ...PENDING, commit: "" } })),
    /records pendingRelease v0\.22\.0 without a commit pin; refusing to resume at HEAD/,
  );
});

test("a pin that is not in the clone is refused", () => {
  assert.throws(
    () => decidePreparation(input({ pending: PENDING, testedSha: PENDING.commit, commitExists: false })),
    /pins v0\.22\.0 at a+, which does not exist in this clone; refusing to fall back to HEAD/,
  );
});

test("a pin the gates did not test is refused", () => {
  assert.throws(
    () => decidePreparation(input({ pending: PENDING, commitExists: true, testedSha: "d".repeat(40) })),
    /is pinned at a+ but this run gated d+; re-run the release so the gates test the pinned tree/,
  );
});

function git(cwd, args) {
  const result = spawnSync(
    "git",
    ["-c", "user.email=test@example.invalid", "-c", "user.name=test", ...args],
    { cwd, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("the command reads the pin from a real repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "norfold-prepare-"));
  const previous = process.cwd();
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["commit", "-q", "--allow-empty", "-m", "init"]);
    const pin = git(dir, ["rev-parse", "HEAD"]);
    mkdirSync(join(dir, "release"), { recursive: true });
    const writeState = (pending) =>
      writeFileSync(join(dir, "release", "state.json"), JSON.stringify({ version: "0.21.1", pendingRelease: pending }));
    // A resume happens after `main` has moved on. Put the pin one commit behind
    // HEAD, so a checkout of HEAD instead of the pin is visible here (B08).
    git(dir, ["commit", "-q", "--allow-empty", "-m", "later work"]);
    const moved = git(dir, ["rev-parse", "HEAD"]);
    assert.notEqual(moved, pin);
    process.chdir(dir);

    writeState({ ...PENDING, commit: pin });
    const decision = main({ VERSION: "0.22.0", CODE: "101093", TESTED_SHA: pin });
    assert.deepEqual(decision, { action: "resume", releaseSha: pin });

    writeState({ ...PENDING, commit: "f".repeat(40) });
    assert.throws(
      () => main({ VERSION: "0.22.0", CODE: "101093", TESTED_SHA: pin }),
      /does not exist in this clone/,
    );

    writeState(null);
    assert.deepEqual(main({ VERSION: "0.22.0", CODE: "101093", TESTED_SHA: moved }), {
      action: "fresh",
      releaseSha: null,
    });
  } finally {
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  }
});
