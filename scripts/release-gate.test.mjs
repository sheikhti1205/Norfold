// Guards on the numbered-release workflow's two load-bearing promises:
// a red Edge suite stops the run, and the signed build starts from the commit
// that run tested. The 10 December re-audit found both broken: `!cancelled()`
// let the gate proceed after a failed Edge job, and `prepare` could rebuild on
// a newer `main` that no Edge suite or gate had seen.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import assert from "node:assert/strict";
import test from "node:test";

const require = createRequire(import.meta.url);
const { load } = require("js-yaml");
const workflow = load(readFileSync(".github/workflows/release.yml", "utf8"));

test("a failed or skipped Edge suite stops the release gate", () => {
  const gate = workflow.jobs.gate;
  assert.ok(gate.needs.includes("edge-gate"), "the gate must depend on the Edge suite");
  assert.match(gate.if, /needs\.edge-gate\.result == 'success'/);
  // The build consumes the gate only on success; keep that explicit too.
  assert.match(workflow.jobs.build.if, /needs\.gate\.result == 'success'/);
});

test("prepare starts from the commit this run tested, never a newer main", () => {
  const prepare = workflow.jobs.prepare;
  assert.equal(prepare.env.TESTED_SHA, "${{ needs.decide.outputs.pinned_commit }}");
  const commit = prepare.steps.find((step) => step.id === "commit");
  assert.match(commit.run, /"\$BASE_SHA" != "\$TESTED_SHA"/);
  // Rebuilding on the moved tip is exactly what shipped an untested tree.
  assert.doesNotMatch(commit.run, /git reset --hard "\$NEW_MAIN"/);
  assert.match(commit.run, /git push origin HEAD:main/);
});

test("publish still requires the signed build and the prepared commit", () => {
  const publish = workflow.jobs.publish;
  assert.match(publish.if, /needs\.build\.result == 'success'/);
  assert.match(publish.if, /needs\.prepare\.result == 'success'/);
});
