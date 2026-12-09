#!/usr/bin/env node
/**
 * Toolchain-pin assertions for CI and release runs.
 *
 * Read-only. Fails when the same tool is pinned in more than one place:
 *   * `.nvmrc` must pin an exact Node patch, and it is the only Node source:
 *     every `actions/setup-node` step must read `.nvmrc`, never a literal
 *   * root `package.json` engines.node must require the same Node major
 *   * every `supabase/setup-cli` step must pin an exact version equal to the
 *     `supabase` devDependency, so the CLI that pushes migrations is the one
 *     the lockfile records
 *   * `denoland/setup-deno` must pin an exact version
 *   * every `sdkmanager --install "ndk;…" "cmake;…"` must name the versions
 *     pinned in apps/mobile/android/variables.gradle, so the NDK/CMake the
 *     runners install is the pair the app actually builds against
 *
 * Usage:
 *   node scripts/check-toolchain-pins.mjs
 *
 * Pure Node builtins. Test suite: scripts/check-toolchain-pins.test.mjs
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const WORKFLOW_DIR = ".github/workflows";
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;

/**
 * Pure assertion core. Returns a list of failure strings (empty = pass).
 *
 * `workflows` is an array of `{ name, text }`. Blocks are matched by their
 * action line and inspected on the lines that follow, which is enough for
 * this repository's flat workflow style.
 */
export function assertToolchainPins({
  nvmrc,
  enginesNode,
  workflows = [],
  supabaseCliVersion,
  nativePins = {},
} = {}) {
  const errors = [];

  const nodePin = typeof nvmrc === "string" ? nvmrc.trim() : "";
  if (!EXACT_VERSION.test(nodePin)) {
    errors.push(`.nvmrc must pin an exact Node patch (x.y.z), got ${JSON.stringify(nodePin)}`);
  }
  const nodeMajor = nodePin.split(".")[0];

  if (typeof enginesNode !== "string" || enginesNode === "") {
    errors.push("package.json engines.node is missing");
  } else if (nodeMajor && !new RegExp(`^(>=|\\^|~)?${nodeMajor}(\\.|$)`).test(enginesNode)) {
    errors.push(`package.json engines.node (${enginesNode}) does not match .nvmrc major ${nodeMajor}`);
  }

  if (!EXACT_VERSION.test(String(supabaseCliVersion ?? ""))) {
    errors.push(`the supabase devDependency must pin an exact version, got ${JSON.stringify(supabaseCliVersion)}`);
  }

  for (const key of ["ndk", "cmake"]) {
    if (!/^\d+(\.\d+)+$/.test(String(nativePins[key] ?? ""))) {
      errors.push(`variables.gradle ${key} pin is missing or not an exact version, got ${JSON.stringify(nativePins[key])}`);
    }
  }

  for (const { name, text } of workflows) {
    const lines = text.split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!/uses:\s*actions\/setup-node@/.test(line)) return;
      const block = lines.slice(index, index + 8).join("\n");
      if (/node-version:/.test(block)) {
        errors.push(`${name}: setup-node pins a literal node-version; use node-version-file: .nvmrc`);
      } else if (!/node-version-file:\s*\.nvmrc/.test(block)) {
        errors.push(`${name}: setup-node does not read .nvmrc`);
      }
    });

    lines.forEach((line, index) => {
      if (/uses:\s*supabase\/setup-cli@/.test(line)) {
        const block = lines.slice(index, index + 5).join("\n");
        const match = /version:\s*('?)([^'"\s]+)\1/.exec(block);
        if (!match) {
          errors.push(`${name}: supabase/setup-cli has no pinned version`);
        } else if (match[2] !== supabaseCliVersion) {
          errors.push(
            `${name}: supabase/setup-cli pins ${match[2]} but the lockfile records ${supabaseCliVersion}`,
          );
        }
      }
      if (/uses:\s*denoland\/setup-deno@/.test(line)) {
        const block = lines.slice(index, index + 5).join("\n");
        const match = /deno-version:\s*('?)v?([^'"\s]+)\1/.exec(block);
        if (!match || !EXACT_VERSION.test(match[2])) {
          errors.push(`${name}: denoland/setup-deno must pin an exact version`);
        }
      }
    });

    // The runner installs the NDK and CMake with sdkmanager, which requires the
    // versions as literals. They may live there, but only when they equal the
    // pins the app is built against.
    for (const [tool, key] of [["ndk", "ndk"], ["cmake", "cmake"]]) {
      for (const match of text.matchAll(new RegExp(`"${tool};([^"]+)"`, "g"))) {
        if (match[1] !== nativePins[key]) {
          errors.push(`${name}: sdkmanager installs ${tool};${match[1]} but variables.gradle pins ${key} ${nativePins[key]}`);
        }
      }
    }
  }

  return errors;
}

function readWorkflows() {
  return readdirSync(resolve(REPO_ROOT, WORKFLOW_DIR))
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => ({
      name: `${WORKFLOW_DIR}/${name}`,
      text: readFileSync(resolve(REPO_ROOT, WORKFLOW_DIR, name), "utf8"),
    }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const nvmrc = readFileSync(resolve(REPO_ROOT, ".nvmrc"), "utf8");
    const rootPackage = JSON.parse(readFileSync(resolve(REPO_ROOT, "package.json"), "utf8"));
    const variables = readFileSync(resolve(REPO_ROOT, "apps/mobile/android/variables.gradle"), "utf8");
    const pinOf = (key) => new RegExp(`^\\s*${key}\\s*=\\s*'([^']+)'`, "m").exec(variables)?.[1] ?? "";
    const errors = assertToolchainPins({
      nvmrc,
      enginesNode: rootPackage.engines?.node,
      supabaseCliVersion: rootPackage.devDependencies?.supabase,
      nativePins: { ndk: pinOf("ndkPinnedVersion"), cmake: pinOf("cmakePinnedVersion") },
      workflows: readWorkflows(),
    });
    if (errors.length > 0) {
      for (const error of errors) console.error(`check-toolchain-pins: FAIL: ${error}`);
      process.exit(1);
    }
    console.log(
      `check-toolchain-pins: PASS (node=${nvmrc.trim()} supabase=${rootPackage.devDependencies?.supabase})`,
    );
  } catch (error) {
    console.error(
      error.message.startsWith("check-toolchain-pins:")
        ? error.message
        : `check-toolchain-pins: ${error.message}`,
    );
    process.exit(1);
  }
}
