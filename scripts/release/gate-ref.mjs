/**
 * The one ref the release gates test.
 *
 * The 10 December re-audit (B08) found the gate checked out the workflow event
 * commit while `prepare` resumed the recorded pin, so a resumed release could
 * gate one tree and build another. The selector used to be inline shell in
 * `release.yml`, where a test could only match its text. It lives here now so
 * the Git fixture can call the same function the workflow calls and prove the
 * selected ref is the older pin.
 *
 * A pending record for this exact version and code pins the tree. Any other
 * record, or no record, gates the event commit. A pin that is not a full SHA is
 * refused rather than silently replaced by the event commit.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function selectGateRef({ state, version, code, eventSha }) {
  if (!/^[0-9a-f]{40}$/.test(eventSha ?? "")) {
    throw new Error("no event commit was recorded");
  }
  const pending = state?.pendingRelease ?? null;
  let ref = eventSha;
  let source = "the workflow event commit";
  if (
    pending &&
    String(pending.version) === String(version) &&
    String(pending.versionCode) === String(code)
  ) {
    if (!/^[0-9a-f]{40}$/.test(pending.commit ?? "")) {
      throw new Error(
        `${pending.tag ?? "pendingRelease"} has no commit pin; refusing to gate the event commit`,
      );
    }
    ref = pending.commit;
    source = `pendingRelease.commit for ${pending.tag}`;
  }
  return { ref, source };
}

/**
 * Reads the checked-out `release/state.json` and the workflow environment, then
 * writes `ref` and `source` to `GITHUB_OUTPUT`. A refusal is a non-zero exit
 * before any gate runs.
 */
export function main(env = process.env) {
  const state = JSON.parse(readFileSync("release/state.json", "utf8"));
  const selection = selectGateRef({
    state,
    version: env.VERSION ?? "",
    code: env.CODE ?? "",
    eventSha: env.EVENT_SHA ?? "",
  });
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `ref=${selection.ref}\nsource=${selection.source}\n`);
  }
  console.log(`the gates will check out ${selection.ref} (${selection.source})`);
  return selection;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exitCode = 1;
  }
}
