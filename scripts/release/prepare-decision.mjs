/**
 * The decision `prepare` makes before it writes anything: resume the recorded
 * `pendingRelease`, or start a fresh release commit on the tip this run gated.
 *
 * It lives here as one function so a test can exercise every branch, including
 * the two that shipped unclassified work when they were only matched as text
 * in the workflow (10 December re-audit, B07). The shell in `release.yml` still
 * performs the git writes; this module only answers "resume at X" or "fresh",
 * or refuses with the sentence an operator needs.
 *
 * Refusals are hard stops: a record without a commit, a commit missing from the
 * clone, a pin the gates did not test, and a `main` that moved past the tested
 * commit all mean a tree nobody reviewed would be published.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** One entry from release/state.json, or null. */
export function decidePreparation({ pending, version, code, baseSha, testedSha, commitExists }) {
  const matches =
    Boolean(pending) &&
    `${pending.tag}|${pending.version}|${pending.versionCode}` === `v${version}|${version}|${code}`;

  if (matches) {
    if (!pending.commit) {
      throw new Error(
        `release/state.json records pendingRelease ${pending.tag} without a commit pin; refusing to resume at HEAD`,
      );
    }
    if (!commitExists) {
      throw new Error(
        `release/state.json pins ${pending.tag} at ${pending.commit}, which does not exist in this clone; refusing to fall back to HEAD`,
      );
    }
    // B08: the gates resolve their ref from the same record, so a divergence
    // means the record changed under this run.
    if (pending.commit !== testedSha) {
      throw new Error(
        `pendingRelease ${pending.tag} is pinned at ${pending.commit} but this run gated ${testedSha || "nothing"}; re-run the release so the gates test the pinned tree`,
      );
    }
    return { action: "resume", releaseSha: pending.commit };
  }

  if (baseSha !== testedSha) {
    throw new Error(
      `main is at ${baseSha} but this run tested ${testedSha || "nothing"}; refusing to publish an untested tree - re-run the release`,
    );
  }
  return { action: "fresh", releaseSha: null };
}

function git(args) {
  const result = spawnSync("git", args, { encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, stdout: (result.stdout ?? "").trim() };
}

/**
 * Reads the workflow's environment and the checked-out `release/state.json`,
 * asks `decidePreparation`, and prints `action=` (plus `release_sha=` when it
 * resumes). A refusal becomes a `::error::` annotation and a non-zero exit, so
 * the step stops before any write.
 */
export function main(env = process.env) {
  const state = JSON.parse(readFileSync("release/state.json", "utf8"));
  const pending = state.pendingRelease ?? null;
  const head = git(["rev-parse", "HEAD"]);
  if (head.status !== 0) throw new Error("could not read HEAD");
  const commitExists =
    pending && pending.commit ? git(["cat-file", "-e", `${pending.commit}^{commit}`]).status === 0 : false;

  const decision = decidePreparation({
    pending,
    version: env.VERSION ?? "",
    code: env.CODE ?? "",
    baseSha: head.stdout,
    testedSha: env.TESTED_SHA ?? "",
    commitExists,
  });

  console.log(`action=${decision.action}`);
  if (decision.releaseSha) console.log(`release_sha=${decision.releaseSha}`);
  console.log(
    decision.action === "resume"
      ? `resuming pendingRelease at ${decision.releaseSha}`
      : `starting a fresh release commit on the tested tree ${head.stdout}`,
  );
  return decision;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
