#!/usr/bin/env node
/**
 * Android connected-test report check (NF-FRESH-017).
 *
 * AGP finishes a `connected…AndroidTest` task green when no test matched the
 * device, when every test was skipped, or when a flavour produced no report at
 * all. A green task is therefore not evidence that a test ran, and this gate is
 * the difference between "CI ran the instrumentation suite" and "CI ran the
 * Gradle task".
 *
 * It reads the JUnit XML every connected run writes, takes `tests` and `skipped`
 * from the root `<testsuites>` element only, and requires a minimum number of
 * executed tests in each flavour's report plus a minimum number of reports.
 *
 * Usage:
 *   node scripts/android-instrumentation-report.mjs <results-dir> \
 *     [--min-per-report 2] [--min-reports 2]
 *
 * Exit 0 when the floor is met, 1 with a plain explanation otherwise. No
 * network, no build: it reads files that Gradle already wrote.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT_ATTRIBUTE = /<testsuites\b[^>]*>/i;

/** Read one report's root attributes. Returns null when the file is not a
 *  JUnit suites document, so a stray XML file cannot be counted as a pass. */
export function readReport(file) {
  const match = ROOT_ATTRIBUTE.exec(readFileSync(file, "utf8"));
  if (!match) return null;
  const attributes = (name) => {
    const found = new RegExp(`\\b${name}\\s*=\\s*"([0-9]+)"`).exec(match[0]);
    return found ? Number(found[1]) : null;
  };
  const tests = attributes("tests");
  if (tests === null) return null;
  const skipped = attributes("skipped") ?? 0;
  return { tests, skipped, executed: Math.max(tests - skipped, 0) };
}

/** Every `TEST-*.xml` under the results directory, at any depth. */
export function findReports(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && /^TEST-.*\.xml$/.test(entry.name)) found.push(full);
    }
  };
  if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return found;
  walk(dir);
  return found.sort();
}

/**
 * Check the reports against the floor.
 *
 * @param {string} dir results directory (`app/build/outputs/androidTest-results`)
 * @param {{minPerReport?: number, minReports?: number}} [limits]
 */
export function checkReports(dir, limits = {}) {
  const minPerReport = limits.minPerReport ?? 2;
  const minReports = limits.minReports ?? 2;
  const reports = findReports(dir).map((file) => ({
    file: relative(dir, file).replaceAll("\\", "/"),
    ...readReport(file),
  }));

  const problems = [];
  for (const report of reports) {
    if (!report.tests && report.tests !== 0) {
      problems.push(`${report.file}: not a JUnit suites document`);
    } else if (report.executed < minPerReport) {
      problems.push(
        `${report.file}: ${report.executed} executed (${report.tests} tests, ${report.skipped} skipped), floor is ${minPerReport}`,
      );
    }
  }
  if (reports.length < minReports) {
    problems.push(`found ${reports.length} report(s), expected at least ${minReports} (one per flavour)`);
  }

  return {
    ok: problems.length === 0,
    reports: reports.map((report) => ({
      file: report.file,
      tests: report.tests ?? 0,
      skipped: report.skipped ?? 0,
      executed: report.executed ?? 0,
    })),
    problems,
  };
}

function main(argv) {
  const dir = argv[0];
  if (!dir || dir.startsWith("--")) {
    throw new Error("usage: android-instrumentation-report.mjs <results-dir> [--min-per-report n] [--min-reports n]");
  }
  const limits = {};
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--min-per-report") limits.minPerReport = Number(argv[(i += 1)]);
    else if (argv[i] === "--min-reports") limits.minReports = Number(argv[(i += 1)]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  const result = checkReports(dir, limits);
  for (const report of result.reports) {
    console.log(`${report.file}: ${report.executed} executed, ${report.skipped} skipped`);
  }
  if (!result.ok) {
    for (const problem of result.problems) console.error(`::error::${problem}`);
    return 1;
  }
  console.log(
    `instrumentation reports: ${result.reports.length} report(s), ${result.reports.reduce((sum, report) => sum + report.executed, 0)} test(s) executed`,
  );
  return 0;
}

if (process.argv[1] && process.argv[1].endsWith("android-instrumentation-report.mjs")) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
