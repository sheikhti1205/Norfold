// Tests for scripts/publish-to-play.mjs. The network is never touched: the
// clock and the signer are injected, so the assertion bytes are reproducible.
//
// Run: `node --test scripts/publish-to-play.test.mjs` from the repo root.
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_NOTES,
  assertVersionCodeAdvances,
  buildAssertion,
  clampNotes,
  highestVersionCode,
  parseArgs,
  trackHolds,
  trackUpdateBody,
} from "./publish-to-play.mjs";

const CREDENTIALS = {
  client_email: "play-publisher@example.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nfake\n-----END PRIVATE KEY-----\n",
};

function decode(segment) {
  return JSON.parse(Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
}

describe("parseArgs", () => {
  it("accepts both value forms", () => {
    assert.deepEqual(parseArgs(["--aab", "a.aab", "--version-code=101099"]), {
      aab: "a.aab",
      versionCode: "101099",
    });
  });

  it("treats --check as a flag, not a value", () => {
    assert.deepEqual(parseArgs(["--check"]), { check: true });
  });

  it("refuses an unknown flag instead of ignoring it", () => {
    assert.throws(() => parseArgs(["--trak", "alpha"]), /unknown flag: --trak/);
  });

  it("refuses a flag whose value is missing", () => {
    assert.throws(() => parseArgs(["--aab", "--track", "alpha"]), /--aab needs a value/);
  });

  it("refuses a positional argument", () => {
    assert.throws(() => parseArgs(["alpha"]), /unexpected argument/);
  });
});

describe("buildAssertion", () => {
  it("names the key, the scope and a one-hour window", () => {
    const jwt = buildAssertion(CREDENTIALS, 1_700_000_000, () => Buffer.from("sig"));
    const [header, claims] = jwt.split(".");
    assert.deepEqual(decode(header), { alg: "RS256", typ: "JWT" });
    assert.deepEqual(decode(claims), {
      iss: CREDENTIALS.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    });
  });

  it("signs exactly the header and claims it emits", () => {
    let signed = "";
    const jwt = buildAssertion(CREDENTIALS, 1_700_000_000, (data) => {
      signed = data;
      return Buffer.from("sig");
    });
    assert.equal(`${jwt.split(".").slice(0, 2).join(".")}`, signed);
  });

  it("refuses half a key", () => {
    assert.throws(() => buildAssertion({ client_email: "x" }, 0, () => Buffer.from("s")), /private_key/);
    assert.throws(() => buildAssertion({ private_key: "x" }, 0, () => Buffer.from("s")), /client_email/);
  });

  it("refuses an empty signature", () => {
    assert.throws(() => buildAssertion(CREDENTIALS, 0, () => undefined), /signature is empty/);
  });
});

describe("trackUpdateBody", () => {
  it("publishes one completed release for the uploaded code", () => {
    const body = trackUpdateBody(101099);
    assert.deepEqual(body, {
      track: "alpha",
      releases: [{ name: "Norfold 101099", versionCodes: ["101099"], status: "completed" }],
    });
  });

  it("adds the notes only when there are some", () => {
    assert.equal(trackUpdateBody(101099, "").releases[0].releaseNotes, undefined);
    assert.deepEqual(trackUpdateBody(101099, "  Fixed  the map ").releases[0].releaseNotes, [
      { language: "en-US", text: "Fixed the map" },
    ]);
  });

  it("refuses a code that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5, "abc"]) {
      assert.throws(() => trackUpdateBody(bad), /positive integer/);
    }
  });
});

describe("release notes", () => {
  it("clamps to the Play limit with an ellipsis", () => {
    const long = "a".repeat(MAX_NOTES + 40);
    const out = clampNotes(long);
    assert.equal(out.length, MAX_NOTES);
    assert.ok(out.endsWith("…"));
  });

  it("leaves a short note alone", () => {
    assert.equal(clampNotes(" one  line "), "one line");
  });
});

describe("version code ordering", () => {
  const track = {
    track: "alpha",
    releases: [
      { versionCodes: ["101087", "101089"] },
      { versionCodes: ["101093"] },
      { versionCodes: ["101092"] },
    ],
  };

  it("finds the highest code, not the last one listed", () => {
    assert.equal(highestVersionCode(track), 101093);
  });

  it("treats an empty track as zero", () => {
    assert.equal(highestVersionCode({ releases: [] }), 0);
    assert.equal(highestVersionCode({}), 0);
  });

  it("accepts a code above the highest", () => {
    assert.equal(assertVersionCodeAdvances(track, 101094), 101093);
  });

  it("refuses a reused or lower code and names the track", () => {
    assert.throws(() => assertVersionCodeAdvances(track, 101093), /not greater than 101093/);
    assert.throws(() => assertVersionCodeAdvances(track, 101000), /alpha track already holds/);
  });
});

describe("reruns", () => {
  const track = { track: "alpha", releases: [{ versionCodes: ["101093"] }] };

  it("recognises a bundle that is already on the track", () => {
    assert.equal(trackHolds(track, 101093), true);
    assert.equal(trackHolds(track, "101093"), true);
    assert.equal(trackHolds(track, 101094), false);
    assert.equal(trackHolds({}, 101093), false);
  });
});
