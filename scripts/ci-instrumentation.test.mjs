#!/usr/bin/env node
/**
 * Guards the Android instrumentation gate (NF-FRESH-017).
 *
 * The app ships androidTest sources but no workflow ran them, so an
 * instrumentation or packaging regression could ship green. These tests pin the
 * gate that closes the gap: CI boots an emulator from the Android SDK the job
 * already installs, runs :app:connectedDirectDebugAndroidTest, and fails the
 * job when it fails. They also keep the sources describing this app instead of
 * the Capacitor template they were copied from.
 *
 * Run: `node --test scripts/ci-instrumentation.test.mjs` from the repo root.
 * Hermetic: reads repository files only; no network, no emulator, no build.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CI = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
const ANDROID_TEST_ROOT = join(ROOT, "apps", "mobile", "android", "app", "src", "androidTest", "java");

const APP_ID = "com.norfold.app";
const TASK = ":app:connectedDirectDebugAndroidTest";
const STEP_NAME = "Instrumented smoke test on a managed emulator";

/** One step's own text, from its name to the next step, so the assertions
 *  cannot be satisfied by an unrelated step elsewhere in the workflow. */
function stepBlock(name) {
  const marker = `      - name: ${name}`;
  const start = CI.indexOf(marker);
  assert.notEqual(start, -1, `ci.yml has no step named "${name}"`);
  const after = CI.slice(start + marker.length);
  const end = after.search(/\n {6}- /);
  return end === -1 ? after : after.slice(0, end);
}

function androidTestSources(dir = ANDROID_TEST_ROOT) {
  const found = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...androidTestSources(full));
    else if (entry.endsWith(".java") || entry.endsWith(".kt")) found.push(full);
  }
  return found;
}

test("CI runs the direct-flavour instrumentation task", () => {
  assert.ok(CI.includes(TASK), `ci.yml never runs ${TASK}`);
});

test("the instrumentation step boots its own emulator from a pinned image", () => {
  const step = stepBlock(STEP_NAME);
  assert.ok(step.includes(TASK), "the step must run the instrumentation task itself");
  // KVM first: the runner user is outside the kvm group, and without the udev
  // rule the emulator silently falls back to software emulation.
  assert.match(step, /99-kvm4all\.rules/, "the step must open /dev/kvm for the runner user");
  // A literal system image, not a variable: a floating image would change what
  // the gate proves without changing the commit.
  assert.match(
    step,
    /system-images;android-\d+;google_apis;x86_64/,
    "the step must name a pinned system image",
  );
  assert.match(step, /avdmanager/, "the step must create the AVD it boots");
  // avdmanager resolves its home through XDG_CONFIG_HOME on this image and
  // writes to $HOME/.config/.android, which the emulator never reads. Without an
  // explicit path the AVD is created and then invisible, which looks like a
  // boot hang rather than a path mismatch.
  assert.match(
    step,
    /--path "\$AVD_HOME\/norfold_ci\.avd"/,
    "the AVD must be created where the emulator looks for it",
  );
  // Pinning the directory for both tools is what makes the write and the read
  // agree; --path alone left the emulator looking at the image's default home.
  assert.match(
    step,
    /export ANDROID_AVD_HOME="\$AVD_HOME"/,
    "the emulator's AVD home must be pinned to the directory avdmanager wrote",
  );
  assert.match(
    step,
    /export ANDROID_USER_HOME="\$HOME\/\.android"/,
    "avdmanager's user home must be pinned too",
  );
  assert.match(
    step,
    /-list-avds \| grep -qx norfold_ci/,
    "the step must prove the emulator can see the AVD before booting it",
  );
  assert.match(step, /-avd /, "the step must boot the AVD it created");
  assert.match(step, /sys\.boot_completed/, "the step must wait for a booted device, not just adb");
  // A dead emulator must fail the gate, not park the job until its timeout.
  assert.match(step, /timeout \d+ "\$ADB" wait-for-device/, "the attach wait must be bounded");
  assert.match(step, /kill -0 "\$emulator_pid"/, "a dead emulator must fail the gate");
});

test("both flavours run their instrumentation sources", () => {
  const step = stepBlock(STEP_NAME);
  assert.match(
    step,
    /:app:connectedPlayDebugAndroidTest/,
    "the play build ships the same androidTest sources and must run them too",
  );
  assert.match(step, /:app:connectedDirectDebugAndroidTest/, "the direct build must still run");
});

test("a failing instrumentation run fails the job", () => {
  const step = stepBlock(STEP_NAME);
  assert.doesNotMatch(step, /continue-on-error/, "the gate must not tolerate a failed run");
  const header = step.split(/\n\s+run:/)[0];
  assert.doesNotMatch(header, /^\s+if:/m, "the gate must not be conditional");
  // Gradle's exit status has to leave the step: without these two lines the
  // step could run a failing test and still finish green.
  assert.match(step, /direct_status=\$\?/, "the direct run's status must be captured");
  assert.match(step, /play_status=\$\?/, "the play run's status must be captured");
  // Capturing is not enough; the captured value must reach the variable that is
  // returned. Deleting these two lines leaves status=0 and the gate green.
  assert.match(step, /status=\$direct_status/, "the direct status must reach the exit");
  assert.match(step, /status=\$play_status/, "the play status must reach the exit");
  assert.match(step, /exit "\$status"/, "the step must exit with Gradle's status");
});

test("a green connected run is not accepted without evidence that tests ran", () => {
  const step = stepBlock(STEP_NAME);
  // AGP finishes green when no test matched the device; read the JUnit XML.
  assert.match(step, /find app\/build\/outputs\/androidTest-results -name 'TEST-\*\.xml' -print0/);
  // The report names carry spaces, so the reader must not word-split them.
  assert.match(step, /while IFS= read -r -d '' report; do/);
  assert.match(step, /<testsuites\[\^>\]\*tests="\[0-9\]\+"/);
  // A total across both flavours would let one that ran nothing hide behind the
  // other, and a skipped test would still count. Each report must carry two.
  assert.match(step, /<testsuites\[\^>\]\*skipped="\[0-9\]\+"/);
  assert.match(step, /\[ "\$ran" -lt 2 \]/);
  assert.match(step, /\[ "\$reports" -lt 2 \]/, "both flavour reports must exist");
});

test("every androidTest source describes this app, not the template", () => {
  const sources = androidTestSources();
  assert.ok(sources.length > 0, "the app ships no androidTest sources to run");
  let assertsAppId = false;
  for (const file of sources) {
    const text = readFileSync(file, "utf8");
    const where = relative(ROOT, file).replaceAll("\\", "/");
    const pkg = /^\s*package\s+([\w.]+)\s*;/m.exec(text)?.[1];
    assert.ok(pkg, `${where}: no package declaration`);
    assert.ok(
      pkg === APP_ID || pkg.startsWith(`${APP_ID}.`),
      `${where}: package ${pkg} is not ${APP_ID} or a sub-package`,
    );
    assert.doesNotMatch(text, /com\.getcapacitor\.myapp/, `${where}: still carries the template package`);
    assert.doesNotMatch(text, /"com\.getcapacitor\.app"/, `${where}: still asserts the template application id`);
    if (text.includes(`"${APP_ID}"`)) assertsAppId = true;
  }
  assert.ok(assertsAppId, `no androidTest source asserts the real application id ${APP_ID}`);
});

test("this gate runs in CI's own test list", () => {
  assert.ok(
    CI.includes("scripts/ci-instrumentation.test.mjs"),
    "a policy test that no workflow runs is the same gap it was written to close",
  );
});
