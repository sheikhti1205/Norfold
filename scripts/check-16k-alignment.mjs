#!/usr/bin/env node
/**
 * Release-blocking 16 KiB page-size gate.
 *
 * Audits every 64-bit .so inside the given APK/AAB artifacts (see
 * scripts/elf-page-size.mjs for the rules) and exits non-zero when any library
 * is 4 KiB-aligned, mislabelled, or unreadable. ZIP entry alignment for APKs
 * stays with scripts/scan-apk.mjs (`zipalign -c -P 16`), which runs on every
 * release split; this gate adds the ELF program-header proof that a packaged
 * split alone cannot show.
 *
 * Usage: scripts/check-16k-alignment.mjs --artifact <apk|aab> [--artifact ...]
 * Requires `unzip` (present on the CI runner and in Git Bash).
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { auditNativeEntries } from "./elf-page-size.mjs";

function entriesOf(artifact) {
  return execFileSync("unzip", ["-Z1", artifact], {
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  })
    .toString("utf8")
    .split(/\r?\n/)
    .filter(Boolean);
}

function readEntry(artifact, entry) {
  return execFileSync("unzip", ["-p", artifact, entry], {
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

const artifacts = [];
const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  if (args[index] !== "--artifact") {
    console.error(`check-16k-alignment: unknown argument ${args[index]}`);
    process.exit(2);
  }
  const value = args[index + 1];
  if (!value) {
    console.error("check-16k-alignment: --artifact needs a file");
    process.exit(2);
  }
  artifacts.push(value);
  index += 1;
}
if (artifacts.length === 0) {
  console.error("check-16k-alignment: no --artifact given; the gate refuses to pass unexamined");
  process.exit(2);
}

let failed = false;
let total = 0;
for (const artifact of artifacts) {
  const label = path.basename(artifact);
  if (!fs.existsSync(artifact)) {
    console.error(`check-16k-alignment: FAIL ${label}: file not found`);
    failed = true;
    continue;
  }

  let entries;
  try {
    entries = entriesOf(artifact);
  } catch (error) {
    console.error(`check-16k-alignment: FAIL ${label}: cannot list ZIP entries (${error.message})`);
    failed = true;
    continue;
  }

  const { checked, errors } = auditNativeEntries(entries, (entry) => readEntry(artifact, entry));
  if (errors.length) {
    for (const error of errors) console.error(`check-16k-alignment: FAIL ${label}: ${error}`);
    failed = true;
    continue;
  }
  if (checked.length === 0) {
    console.error(`check-16k-alignment: FAIL ${label}: no 64-bit native libraries were examined`);
    failed = true;
    continue;
  }
  total += checked.length;
  console.log(
    `check-16k-alignment: ${label} OK (${checked.length} 64-bit libraries: ${checked.join(", ")})`,
  );
}

if (failed) {
  console.error("check-16k-alignment: FAIL: a packaged 64-bit library is not 16 KiB page compatible");
  process.exit(1);
}
console.log(`check-16k-alignment: PASS (${total} libraries across ${artifacts.length} artifact(s))`);
