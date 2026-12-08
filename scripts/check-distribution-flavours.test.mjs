import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { load } from "js-yaml";

const APP = "apps/mobile/android/app";
const read = (path) => readFileSync(path, "utf8");

const UPDATE_SOURCES = [
  "AppUpdateEngine.kt",
  "AppUpdateJobs.kt",
  "AppUpdatePlugin.kt",
  "AppUpdatePolicy.kt",
  "AppUpdateReceiver.kt",
  "AppUpdateTransfer.kt",
];

test("the Play manifest cannot request install packages or name the update receiver", () => {
  const main = read(`${APP}/src/main/AndroidManifest.xml`);
  const direct = read(`${APP}/src/direct/AndroidManifest.xml`);
  // Absence, not a tools:node="remove" override: the declaration is simply not
  // in the source set the Play variant merges.
  assert.doesNotMatch(main, /REQUEST_INSTALL_PACKAGES/);
  assert.doesNotMatch(main, /AppUpdateReceiver/);
  assert.equal(existsSync(`${APP}/src/play/AndroidManifest.xml`), false);
  assert.match(direct, /android\.permission\.REQUEST_INSTALL_PACKAGES/);
  assert.match(direct, /\.update\.AppUpdateReceiver/);
});

test("the installer engine is compiled only into the direct flavour", () => {
  assert.equal(existsSync(`${APP}/src/main/java/com/norfold/app/update`), false);
  assert.equal(existsSync(`${APP}/src/play/java/com/norfold/app/update`), false);
  for (const name of UPDATE_SOURCES) {
    assert.ok(existsSync(`${APP}/src/direct/java/com/norfold/app/update/${name}`), name);
  }
  // Unit tests for the engine live in the direct-only test source set, so the
  // Play variant never has to compile against absent classes.
  assert.equal(existsSync(`${APP}/src/test/java/com/norfold/app/update`), false);
  assert.ok(existsSync(`${APP}/src/testDirect/java/com/norfold/app/update/AppUpdatePolicyTest.kt`));
});

test("MainActivity reaches the updater only through the flavour registrar", () => {
  const main = read(`${APP}/src/main/java/com/norfold/app/MainActivity.java`);
  assert.doesNotMatch(main, /AppUpdatePlugin/);
  assert.match(main, /UpdateRegistrar\.register\(this\)/);
  assert.match(main, /registerPlugin\(DistributionPlugin\.class\)/);
  assert.match(read(`${APP}/src/direct/java/com/norfold/app/UpdateRegistrar.java`), /AppUpdatePlugin\.class/);
  assert.doesNotMatch(read(`${APP}/src/play/java/com/norfold/app/UpdateRegistrar.java`), /registerPlugin/);
});

test("one distribution dimension bakes the self-update fact into both flavours", () => {
  const gradle = read(`${APP}/build.gradle`);
  assert.match(gradle, /flavorDimensions\.add\("distribution"\)/);
  assert.match(gradle, /direct \{[\s\S]*?SELF_UPDATE_ENABLED", "true"/);
  assert.match(gradle, /play \{[\s\S]*?SELF_UPDATE_ENABLED", "false"/);
  assert.match(gradle, /DISTRIBUTION", '"direct"'/);
  assert.match(gradle, /DISTRIBUTION", '"play"'/);
  // One application id, declared once: both flavours ship the Play identity.
  assert.equal((gradle.match(/applicationId\s+"com\.norfold\.app"/g) ?? []).length, 1);
});

test("the native distribution plugin reports the build constant to the web layer", () => {
  const plugin = read(`${APP}/src/main/java/com/norfold/app/DistributionPlugin.kt`);
  assert.match(plugin, /@CapacitorPlugin\(name = "NorfoldDistribution"\)/);
  assert.match(plugin, /BuildConfig\.SELF_UPDATE_ENABLED/);
  assert.match(plugin, /BuildConfig\.DISTRIBUTION/);
});

test("the web layer branches on the baked fact and never polls in a Play build", () => {
  const runtime = read("apps/mobile/src/services/updates/runtime.ts");
  assert.match(runtime, /readDistribution\(\)/);
  assert.match(runtime, /distribution === "play"\) return updateController\(\)\.getSnapshot\(\)/);
  const screen = read("apps/mobile/src/screens/Updates.tsx");
  assert.match(screen, /if \(play\)/);
  assert.match(screen, /openPlayListing/);
  const prompt = read("apps/mobile/src/components/UpdatePrompt.tsx");
  assert.match(prompt, /distribution\?\.distribution === "play"\) return null/);
});

test("CI builds the direct APK set and the Play AAB", () => {
  const android = load(read(".github/workflows/android-builds.yml"));
  const runs = Object.values(android.jobs)
    .flatMap((job) => (job.steps ?? []).map((step) => step.run ?? ""))
    .join("\n");
  assert.match(runs, /assembleDirectRelease/);
  assert.match(runs, /bundlePlayRelease/);
  assert.match(runs, /outputs\/apk\/direct\/release/);
  assert.match(runs, /outputs\/bundle\/playRelease\/app-play-release\.aab/);
  assert.doesNotMatch(runs, /assembleRelease|bundleRelease/);

  const ci = load(read(".github/workflows/ci.yml"));
  const ciRuns = Object.values(ci.jobs)
    .flatMap((job) => (job.steps ?? []).map((step) => step.run ?? ""))
    .join("\n");
  assert.match(ciRuns, /testDirectDebugUnitTest/);
  assert.match(ciRuns, /testPlayDebugUnitTest/);
  assert.match(ciRuns, /assembleDirectDebug/);
  assert.match(ciRuns, /assemblePlayDebug/);
});

test("the release pipeline ships the direct APK set and the Play AAB", () => {
  const release = load(read(".github/workflows/release.yml"));
  const runs = Object.values(release.jobs)
    .flatMap((job) => (job.steps ?? []).map((step) => step.run ?? ""))
    .join("\n");
  assert.match(runs, /assembleDirectRelease[\s\S]*NORFOLD_PLAY_BUILD=true[\s\S]*cap:sync[\s\S]*bundlePlayRelease/);
  assert.match(runs, /verify-android-updater\.py --play/);
  assert.match(runs, /outputs\/apk\/direct\/release/);
  assert.match(runs, /outputs\/bundle\/playRelease\/app-play-release\.aab/);
  assert.match(runs, /app-direct-universal-release\.apk/);
});

test("local tooling targets the installable direct flavour", () => {
  const pkg = JSON.parse(read("apps/mobile/package.json"));
  for (const name of ["apk", "apk:signeddev", "apk:release"]) {
    assert.match(pkg.scripts[name], /assembleDirect/);
  }
  assert.match(read("scripts/scan-apk.mjs"), /apk\/direct\/debug\/app-direct-debug\.apk/);
  assert.match(read("scripts/verify-apk-signer.mjs"), /outputs\/apk\/direct/);
});
