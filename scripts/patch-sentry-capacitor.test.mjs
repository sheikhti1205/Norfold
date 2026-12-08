import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";

import { PATCH_MARKER, patchBuildGradle, sentryBuildGradleCandidates } from "./patch-sentry-capacitor.mjs";

// The shape Sentry 4.6.0 ships, trimmed to the lines the patch touches.
const FIXTURE = `def safeExtGet(prop, fallback) {
  rootProject.ext.has(prop) ? rootProject.ext.get(prop) : fallback
}

def getCapacitorCompileSdkVersion() {
  return  Integer.parseInt(
    rootProject.project(':capacitor-android').android.compileSdkVersion
      .replaceAll(/\\D+/, ''))
}

def defaultSdkVersion = getCapacitorCompileSdkVersion()
def defaultMinAndroidVersion = 24

apply plugin: 'com.android.library'

android {
  namespace "io.sentry.capacitor"
  compileSdkVersion safeExtGet('compileSdkVersion', defaultSdkVersion)
  defaultConfig {
    minSdkVersion safeExtGet('minSdkVersion', defaultMinAndroidVersion)
    targetSdkVersion safeExtGet('targetSdkVersion', defaultSdkVersion)
    versionCode 1
  }
  lintOptions {
    abortOnError false
  }
}
`;

test("replaces the removed compileSdkVersion property and assignment", () => {
  const { changed, text } = patchBuildGradle(FIXTURE);
  assert.equal(changed, true);
  assert.ok(text.startsWith(PATCH_MARKER));
  assert.match(text, /compileSdk = safeExtGet\('compileSdkVersion', defaultSdkVersion\)/);
  assert.doesNotMatch(text, /android\.compileSdkVersion/);
  assert.doesNotMatch(text, /^\s*compileSdkVersion\s+safeExtGet/m);
});

test("drops a library's targetSdkVersion and keeps minSdkVersion", () => {
  const { text } = patchBuildGradle(FIXTURE);
  assert.doesNotMatch(text, /targetSdkVersion/);
  assert.match(text, /minSdkVersion safeExtGet\('minSdkVersion', defaultMinAndroidVersion\)/);
  // lintOptions survived AGP 9 and must not be touched.
  assert.match(text, /lintOptions \{/);
});

test("rewrites namespace and abortOnError to assignment syntax", () => {
  const { text } = patchBuildGradle(FIXTURE);
  assert.match(text, /^ {2}namespace = "io\.sentry\.capacitor"$/m);
  assert.match(text, /^ {4}abortOnError = false$/m);
  assert.doesNotMatch(text, /namespace\s+"/);
  assert.doesNotMatch(text, /abortOnError\s+false/);
});

test("is idempotent", () => {
  const first = patchBuildGradle(FIXTURE);
  const second = patchBuildGradle(first.text);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
});

test("fails closed when the upstream helper changes", () => {
  assert.throws(
    () => patchBuildGradle(FIXTURE.replace("getCapacitorCompileSdkVersion", "renamedHelper")),
    /compile-SDK helper not found/,
  );
});

test("checks the workspace copy before the root copy", () => {
  const root = resolve("tmp-repo-root");
  const candidates = sentryBuildGradleCandidates(root);
  // Node resolves a workspace dependency from apps/mobile first, so that copy
  // is the one Gradle builds; the root copy is only a hoisting fallback.
  assert.deepEqual(candidates, [
    resolve(root, "apps/mobile/node_modules/@sentry/capacitor/android/build.gradle"),
    resolve(root, "node_modules/@sentry/capacitor/android/build.gradle"),
  ]);
});
