import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  APP_PACKAGE,
  checkAssetLinks,
  checkStaticWebConfig,
  isWellFormedFingerprint,
  normalizeFingerprint,
  verifyWebAssociation,
} from "./check-web-association.mjs";

// Public certificate fingerprints (not key material): 32-byte hex, colon-separated.
const PIN_A = "34:11:5A:E9:B5:97:68:27:6B:54:D4:0B:B0:33:68:2A:46:EF:0F:39:18:D5:B7:83:26:3E:A1:83:3A:07:62:4C";
const PIN_B = "ab".repeat(32);

function assetLinks(fingerprints, { pkg = APP_PACKAGE, relation = ["delegate_permission/common.handle_all_urls"] } = {}) {
  return [
    {
      relation,
      target: { namespace: "android_app", package_name: pkg, sha256_cert_fingerprints: fingerprints },
    },
  ];
}

function writeRoot(dir, { links, config } = {}) {
  mkdirSync(join(dir, ".well-known"), { recursive: true });
  if (links !== undefined) {
    writeFileSync(join(dir, ".well-known", "assetlinks.json"), JSON.stringify(links));
  }
  if (config !== undefined) {
    writeFileSync(join(dir, "staticwebapp.config.json"), JSON.stringify(config));
  }
  return dir;
}

const goodConfig = { navigationFallback: { exclude: ["/.well-known/*", "/assets/*"] } };

test("fingerprints normalise to lowercase hex and validate as 32-byte SHA-256", () => {
  assert.equal(normalizeFingerprint(PIN_A), PIN_A.toLowerCase().replaceAll(":", ""));
  assert.equal(isWellFormedFingerprint(PIN_A), true);
  assert.equal(isWellFormedFingerprint(PIN_B), true);
  assert.equal(isWellFormedFingerprint("not-a-fingerprint"), false);
  assert.equal(isWellFormedFingerprint(""), false);
  assert.equal(isWellFormedFingerprint(null), false);
  assert.equal(isWellFormedFingerprint("ab".repeat(31)), false);
});

test("checkAssetLinks accepts the canonical association", () => {
  assert.equal(checkAssetLinks(assetLinks([PIN_A])), null);
});

test("checkAssetLinks rejects missing relation, package, or pins", () => {
  // One generic contract message covers relation, package and pin failures.
  const wrongRelation = checkAssetLinks(assetLinks([PIN_A], { relation: ["delegate_permission/common.get_signin_url"] }));
  assert.match(String(wrongRelation), /well-formed certificate pin/);
  const wrongPackage = checkAssetLinks(assetLinks([PIN_A], { pkg: "com.evil.app" }));
  assert.match(
    String(wrongPackage),
    new RegExp(APP_PACKAGE.replaceAll(".", "\\.")),
  );
  assert.match(String(checkAssetLinks(assetLinks([]))), /well-formed certificate pin/);
  assert.match(String(checkAssetLinks(assetLinks(["nope"]))), /well-formed certificate pin/);
  assert.match(String(checkAssetLinks("nope")), /not an array/);
});

test("checkAssetLinks enforces an exact pin when one is supplied", () => {
  assert.equal(checkAssetLinks(assetLinks([PIN_A]), { pin: PIN_A }), null);
  // A colon-free duplicate of the same certificate still matches.
  assert.equal(checkAssetLinks(assetLinks([PIN_A]), { pin: normalizeFingerprint(PIN_A) }), null);
  assert.match(String(checkAssetLinks(assetLinks([PIN_A]), { pin: PIN_B })), /does not match release signing pin/);
  assert.match(String(checkAssetLinks(assetLinks([PIN_A]), { pin: "bogus" })), /malformed/);
  // Multiple pins match when the expected one is among them.
  assert.equal(checkAssetLinks(assetLinks([PIN_A, PIN_B])), null);
  assert.equal(checkAssetLinks(assetLinks([PIN_A, PIN_B]), { pin: PIN_B }), null);
});

test("checkAssetLinks requires every additional pin the pipeline names", () => {
  // The Play app-signing certificate is named alongside the upload pin. Both
  // must be published, because a Play install verifies against the former.
  assert.equal(checkAssetLinks(assetLinks([PIN_A, PIN_B]), { pin: PIN_A, requiredPins: [PIN_B] }), null);
  assert.match(
    String(checkAssetLinks(assetLinks([PIN_A]), { pin: PIN_A, requiredPins: [PIN_B] })),
    /missing a required certificate fingerprint/,
  );
  assert.match(
    String(checkAssetLinks(assetLinks([PIN_A]), { requiredPins: ["bogus"] })),
    /required certificate fingerprint malformed/,
  );
  // An unset extra pin is not this layer's failure: presence of the variable is
  // enforced by web.yml, so the association is not silently accepted here.
  assert.equal(checkAssetLinks(assetLinks([PIN_A]), { requiredPins: ["", undefined, null] }), null);
});

test("verifyWebAssociation rejects a list that omits the Play app-signing pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "norfold-assetlinks-play-"));
  try {
    writeRoot(dir, { links: assetLinks([PIN_A]), config: goodConfig });
    assert.throws(
      () => verifyWebAssociation({ root: dir, pin: PIN_A, requiredPins: [PIN_B] }),
      /missing a required certificate fingerprint/,
    );
    // Publishing both pins is the only passing shape for a Play build.
    writeRoot(dir, { links: assetLinks([PIN_A, PIN_B]), config: goodConfig });
    assert.equal(verifyWebAssociation({ root: dir, pin: PIN_A, requiredPins: [PIN_B] }).pins, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkStaticWebConfig requires the association to be excluded from the HTML fallback", () => {
  assert.equal(checkStaticWebConfig(goodConfig), null);
  assert.match(String(checkStaticWebConfig({})), /fall back to HTML/);
  assert.match(
    String(checkStaticWebConfig({ navigationFallback: { exclude: ["/assets/*"] } })),
    /fall back to HTML/,
  );
});

test("verifyWebAssociation reads the staged association end to end", () => {
  const dir = mkdtempSync(join(tmpdir(), "norfold-assetlinks-"));
  try {
    writeRoot(dir, { links: assetLinks([PIN_A]), config: goodConfig });
    const result = verifyWebAssociation({ root: dir, pin: PIN_A });
    assert.equal(result.package, APP_PACKAGE);
    assert.equal(result.pins, 1);
    // Without requirePin, an omitted pin just checks that one well-formed pin exists.
    assert.equal(verifyWebAssociation({ root: dir, requirePin: false }).pins, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyWebAssociation fails closed on a missing pin, a mismatch, or missing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "norfold-assetlinks-bad-"));
  try {
    writeRoot(dir, { links: assetLinks([PIN_A]), config: goodConfig });
    assert.throws(
      () => verifyWebAssociation({ root: dir, pin: undefined }),
      /release signing fingerprint missing/,
    );
    assert.throws(
      () => verifyWebAssociation({ root: dir, pin: PIN_B }),
      /does not match release signing pin/,
    );

    const missingConfig = mkdtempSync(join(tmpdir(), "norfold-assetlinks-missing-"));
    try {
      writeRoot(missingConfig, { links: assetLinks([PIN_A]) });
      assert.throws(() => verifyWebAssociation({ root: missingConfig, pin: PIN_A }));
    } finally {
      rmSync(missingConfig, { recursive: true, force: true });
    }

    const missingLinks = mkdtempSync(join(tmpdir(), "norfold-assetlinks-nolinks-"));
    try {
      writeRoot(missingLinks, { config: goodConfig });
      assert.throws(() => verifyWebAssociation({ root: missingLinks, pin: PIN_A }));
    } finally {
      rmSync(missingLinks, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
