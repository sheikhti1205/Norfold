import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

/** Width and height from the first JPEG SOF marker (baseline, progressive or lossless). */
function jpegSize(bytes) {
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1];
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    const isStartOfFrame =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isStartOfFrame) {
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  throw new Error("no JPEG start-of-frame marker found");
}

test("public screenshots have verified JPEG identities and explicit composite scope", () => {
  const path = "docs/screenshots/manifest.json";
  assert.ok(existsSync(path), "public screenshot provenance is missing");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(
    manifest.scope,
    "marketing composites for the closed testing store listing, made with synthetic demo accounts and stock demo photos; not raw device captures",
  );
  assert.equal(manifest.source, "Google Play Console store listing, default en-US, closed testing");
  assert.match(manifest.downloadedAt, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(manifest.images.length, 6);
  for (const image of manifest.images) {
    assert.match(image.file, /^[a-z-]+\.jpg$/);
    const bytes = readFileSync(`docs/screenshots/${image.file}`);
    assert.equal(bytes.subarray(0, 3).toString("hex"), "ffd8ff");
    const size = jpegSize(bytes);
    assert.equal(size.width, image.width, `${image.file} width`);
    assert.equal(size.height, image.height, `${image.file} height`);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), image.sha256);
  }
});

test("README labels the composites and provides descriptive image alternatives", () => {
  const readme = readFileSync("README.md", "utf8");
  assert.ok(readme.includes("Google Play listing graphics for the closed testing track"));
  assert.ok(readme.includes("marketing composites"));
  for (const file of [
    "home-feed",
    "report-detail",
    "quick-access",
    "settings",
    "chats-list",
    "conversation",
  ]) {
    assert.match(readme, new RegExp(`src="docs/screenshots/${file}\\.jpg"[^>]+alt="[^"]{20,}"`));
  }
});

test("CI runs the public screenshot integrity regression", () => {
  assert.ok(/run: node --test[^\n]*scripts\/public-screenshots\.test\.mjs/.test(
    readFileSync(".github/workflows/ci.yml", "utf8")));
});
