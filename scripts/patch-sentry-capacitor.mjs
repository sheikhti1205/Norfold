#!/usr/bin/env node
/**
 * Patch @sentry/capacitor's Android Gradle DSL for AGP 9.
 *
 * Sentry 4.6.0 (the current release) still uses the pre-AGP-9 library DSL:
 *   - `compileSdkVersion` is removed; the property is `compileSdk`.
 *   - a library's `targetSdkVersion` is meaningless and its setter is gone.
 *   - the compile-SDK helper reads `:capacitor-android`'s Android extension at
 *     configuration time and calls the removed `compileSdkVersion` property.
 *   - `namespace` and `abortOnError` still use Groovy space-assignment, which
 *     Gradle 10 removes.
 *
 * This runs from the root `postinstall`, so `npm ci` applies it before Gradle
 * ever configures the project. It is idempotent, and it fails closed if the
 * upstream text changes, so a Sentry upgrade can never silently skip the patch.
 * No new dependency and no forked package.
 */
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const PATCH_MARKER = "// patched for AGP 9 by scripts/patch-sentry-capacitor.mjs";

/** @returns {{ changed: boolean, text: string }} */
export function patchBuildGradle(text) {
  if (text.includes(PATCH_MARKER)) return { changed: false, text };

  let out = text;

  const helper = /def getCapacitorCompileSdkVersion\(\)\s*\{[\s\S]*?rootProject\.project\(':capacitor-android'\)\.android\.compileSdkVersion[\s\S]*?\n\}/;
  if (!helper.test(out)) {
    throw new Error("@sentry/capacitor android/build.gradle: compile-SDK helper not found");
  }
  out = out.replace(
    helper,
    "def getCapacitorCompileSdkVersion() {\n" +
      "  // Read the root pin instead of configuring :capacitor-android here: AGP 9\n" +
      "  // removed the compileSdkVersion property this used to read.\n" +
      "  return rootProject.hasProperty('compileSdkVersion') ? rootProject.ext.compileSdkVersion : 36\n" +
      "}",
  );

  const compileSdk = /compileSdkVersion\s+safeExtGet\('compileSdkVersion',\s*defaultSdkVersion\)/;
  if (!compileSdk.test(out)) {
    throw new Error("@sentry/capacitor android/build.gradle: compileSdkVersion assignment not found");
  }
  out = out.replace(compileSdk, "compileSdk = safeExtGet('compileSdkVersion', defaultSdkVersion)");

  const targetSdk = /^[ \t]*targetSdkVersion\s+safeExtGet\('targetSdkVersion',\s*defaultSdkVersion\)[ \t]*\r?\n/m;
  if (!targetSdk.test(out)) {
    throw new Error("@sentry/capacitor android/build.gradle: library targetSdkVersion not found");
  }
  // AGP 9 dropped a library's targetSdkVersion; targetSdk is inferred from
  // compileSdk and has no runtime effect in a library anyway.
  out = out.replace(targetSdk, "");

  // Gradle 10 removes the Groovy space-assignment form. Rewriting the two
  // remaining setters keeps this vendored module out of the deprecation
  // inventory without changing what it configures.
  const namespace = /^([ \t]*)namespace\s+"([^"]+)"[ \t]*$/m;
  if (!namespace.test(out)) {
    throw new Error("@sentry/capacitor android/build.gradle: namespace assignment not found");
  }
  out = out.replace(namespace, (_, indent, value) => `${indent}namespace = "${value}"`);

  const abortOnError = /^([ \t]*)abortOnError\s+(\S+)[ \t]*$/m;
  if (!abortOnError.test(out)) {
    throw new Error("@sentry/capacitor android/build.gradle: abortOnError assignment not found");
  }
  out = out.replace(abortOnError, (_, indent, value) => `${indent}abortOnError = ${value}`);

  return { changed: true, text: `${PATCH_MARKER}\n${out}` };
}

/**
 * Where npm may have installed Sentry, in Node resolution order. Workspace
 * dependencies are not always hoisted (and this lockfile nests them per
 * workspace), so the workspace copy wins and the root copy is the fallback.
 */
export function sentryBuildGradleCandidates(root = resolve(HERE, "..")) {
  return [
    resolve(root, "apps/mobile/node_modules/@sentry/capacitor/android/build.gradle"),
    resolve(root, "node_modules/@sentry/capacitor/android/build.gradle"),
  ];
}

export function patchInstalledCopy(root = resolve(HERE, "..")) {
  const target = sentryBuildGradleCandidates(root).find((candidate) => fs.existsSync(candidate));
  if (!target) {
    return { status: "absent", target: sentryBuildGradleCandidates(root) };
  }
  const original = fs.readFileSync(target, "utf8");
  const { changed, text } = patchBuildGradle(original);
  if (changed) fs.writeFileSync(target, text);
  return { status: changed ? "patched" : "already", target };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = patchInstalledCopy();
    console.log(`patch-sentry-capacitor: ${result.status}`);
  } catch (error) {
    console.error(`patch-sentry-capacitor: ${error.message}`);
    process.exit(1);
  }
}
