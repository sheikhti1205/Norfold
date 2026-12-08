#!/usr/bin/env node
/**
 * Fail if a secret-looking value is tracked, supplied as an explicit file
 * argument, or (with --history) present in any commit reachable from any ref.
 *
 * Coverage is every text file, not a filename allowlist: SQL, CJS, TOML, shell,
 * workflow, native and fixture formats are all read. Values are never printed;
 * a hit reports the file, line, detector name and a sha256 prefix so a reviewer
 * can match it against the allowlist without the scanner becoming a leak.
 *
 * Usage:
 *   node scripts/scan-secrets.mjs                 # tracked working tree
 *   node scripts/scan-secrets.mjs --history       # tracked tree + all history
 *   node scripts/scan-secrets.mjs a.sql b.cjs     # explicit files only
 *
 * Allowlist: scripts/secret-scan-allowlist.json. Entries are
 *   { "valueSha256": "<64 hex>", "reason": "...", "path": "<optional glob>" }
 * A missing path suppresses the value everywhere; a present path suppresses it
 * only in matching files, so a synthetic fixture cannot hide a live credential
 * that happens to share a header. Add an entry only for a public-by-design
 * value or a reviewed synthetic fixture; never for a live credential.
 *
 * Exit: 0 clean, 1 hits, 2 usage/IO error. Pure Node builtins.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..");
const ALLOWLIST_PATH = resolve(HERE, "secret-scan-allowlist.json");

const SKIP = /(^|\/)(node_modules|\.git|dist|build|coverage|\.gradle|\.next|\.turbo|\.cache)\//;
const MAX_BYTES = 2 * 1024 * 1024;

// Build the token prefixes by joining so this file never contains a value the
// scanner would itself flag.
const SB_SECRET = ["sb", "secret"].join("_") + "_";
const SERVICE_ROLE = ["SUPABASE", "SERVICE", "ROLE", "KEY"].join("_");
const PEM_LABEL = "(?:[A-Z0-9]+ )?";

/** @typedef {{ name: string, pattern: RegExp, validate?: (match: string) => boolean }} Detector */

/** @type {Detector[]} */
export const DETECTORS = [
  {
    name: "supabase-secret-key",
    pattern: new RegExp(`${SB_SECRET}[A-Za-z0-9_-]{20,}`, "g"),
  },
  {
    name: "supabase-service-role-assignment",
    pattern: new RegExp(`${SERVICE_ROLE}\\s*[:=]\\s*["']?([A-Za-z0-9._-]{20,})`, "g"),
    // Configuration placeholders and CI references are not credentials.
    validate: (match) =>
      !/(?:your|example|placeholder|changeme|xxxx|\$\{\{|<)/i.test(match) &&
      !/^[-_]+$/.test(match),
  },
  {
    name: "jwt-service-or-user-token",
    // Three base64url segments. The payload is decoded and only non-anon
    // tokens fail, so a publishable anon key stays legal.
    pattern: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
    validate: (match) => {
      const parts = match.split(".");
      if (parts.length !== 3) return true;
      try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        if (payload && typeof payload.role === "string") return payload.role !== "anon";
        return false;
      } catch {
        return false;
      }
    },
  },
  {
    name: "private-key-block",
    // A header on its own is not key material; require a body. This keeps
    // documentation and synthetic headers legal while a real PEM fails.
    pattern: new RegExp(
      `-----BEGIN ${PEM_LABEL}PRIVATE KEY-----[\\s\\S]{20,}?-----END ${PEM_LABEL}PRIVATE KEY-----`,
      "g",
    ),
  },
  {
    name: "aws-access-key-id",
    pattern: /\bAKIA[0-9A-Z]{16,}\b/g,
  },
  {
    name: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    name: "slack-token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    name: "stripe-live-key",
    pattern: /\bsk_live_[0-9A-Za-z]{20,}\b/g,
  },
  {
    name: "npm-token",
    pattern: /\bnpm_[A-Za-z0-9]{36,}\b/g,
  },
  {
    name: "google-api-key",
    // Client keys are public-by-design only when restricted and allowlisted;
    // an unlisted one fails so a server key cannot ride along unnoticed.
    pattern: /\bAIza[0-9A-Za-z_-]{35,}\b/g,
  },
];

/** Line/column for a match offset. */
function locate(text, index) {
  const before = text.slice(0, index);
  const line = before.split("\n").length;
  const column = index - before.lastIndexOf("\n");
  return { line, column };
}

export function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

/** Escape one non-recursive glob chunk, where `*` means one path segment. */
function escapeGlobChunk(chunk) {
  return chunk
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, "[^/]*");
}

/** Convert a path glob (only `*` and `**`) to a RegExp. */
function globToRegExp(glob) {
  if (glob === "*" || glob === "**") return /^.*$/;
  // Split on `**` first so a recursive wildcard spanning path separators never
  // collides with the per-segment `*` expansion, and no sentinel character is
  // needed (a control character in a RegExp fails lint's no-control-regex).
  const escaped = glob.split("**").map(escapeGlobChunk).join(".*");
  return new RegExp(`^${escaped}$`);
}

export function isAllowed(hit, allowlist) {
  for (const entry of allowlist) {
    if (entry.valueSha256 !== hit.digest) continue;
    if (!entry.path || globToRegExp(entry.path).test(hit.path)) return true;
  }
  return false;
}

/**
 * Scan one text body. Pure: returns hits, never prints.
 *
 * @param {string} text
 * @param {{ path?: string, commit?: string, allowlist?: object[] }} [options]
 */
export function scanText(text, { path = "<text>", commit, allowlist = [] } = {}) {
  const hits = [];
  for (const detector of DETECTORS) {
    // Reset lastIndex because the detector object is reused across files.
    detector.pattern.lastIndex = 0;
    let match;
    while ((match = detector.pattern.exec(text)) !== null) {
      const value = match[1] ?? match[0];
      if (detector.validate && !detector.validate(match[0])) continue;
      const digest = sha256(value);
      const hit = {
        path,
        commit,
        label: commit ? `history:${commit.slice(0, 12)}:${path}` : path,
        ...locate(text, match.index),
        detector: detector.name,
        digest,
      };
      if (!isAllowed(hit, allowlist)) hits.push(hit);
    }
  }
  // De-duplicate the same digest reported twice on one line by overlapping
  // detectors, keeping the first detector name.
  const seen = new Set();
  return hits.filter((hit) => {
    const key = `${hit.label}:${hit.line}:${hit.digest}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** True when the buffer looks binary (NUL byte in the first 8 KiB). */
export function isBinary(buffer) {
  const probe = buffer.subarray(0, 8192);
  return probe.includes(0);
}

export function loadAllowlist(path = ALLOWLIST_PATH) {
  if (!fs.existsSync(path)) return [];
  const parsed = JSON.parse(fs.readFileSync(path, "utf8"));
  if (!Array.isArray(parsed)) throw new Error(`${path} must contain a JSON array`);
  return parsed.map((entry) => {
    if (!entry || typeof entry.valueSha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.valueSha256)) {
      throw new Error(`${path}: every entry needs a 64-hex valueSha256`);
    }
    if (entry.path !== undefined && typeof entry.path !== "string") {
      throw new Error(`${path}: path must be a string when present`);
    }
    return entry;
  });
}

/** Scan files on disk. */
export function scanFiles(files, { allowlist = [], root = process.cwd() } = {}) {
  const hits = [];
  for (const file of files) {
    if (SKIP.test(file)) continue;
    const absolute = resolve(root, file);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_BYTES) continue;
    const buffer = fs.readFileSync(absolute);
    if (isBinary(buffer)) continue;
    hits.push(...scanText(buffer.toString("utf8"), { path: file, allowlist }));
  }
  return hits;
}

/**
 * Scan every line added in history, grouped by hunk so a multi-line PEM is
 * visible as one value. Deleted values are what a working-tree scan cannot
 * see, so this is the coverage the audit asked for.
 *
 * @returns {object[]}
 */
export function scanHistory({ allowlist = [], root = REPO_ROOT, limit = Infinity } = {}) {
  let log;
  try {
    log = execFileSync(
      "git",
      ["log", "--all", "--no-color", "--no-ext-diff", "--unified=0", "--format=commit %H", "-p"],
      { cwd: root, encoding: "utf8", maxBuffer: 512 * 1024 * 1024 },
    );
  } catch (error) {
    throw new Error(`git log failed: ${error.message}`);
  }

  const hits = [];
  let commit = "unknown";
  let file = "unknown";
  let hunkStart = 1;
  let added = [];
  const flush = () => {
    if (added.length === 0) return;
    const text = added.join("\n");
    const found = scanText(text, { path: file, commit, allowlist });
    for (const hit of found) {
      hits.push({ ...hit, line: hit.line + hunkStart - 1 });
    }
    added = [];
  };

  for (const line of log.split("\n")) {
    if (line.startsWith("commit ")) {
      flush();
      commit = line.slice(7).trim();
      file = "unknown";
      continue;
    }
    if (line.startsWith("+++ b/")) {
      flush();
      file = line.slice(6).trim();
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      flush();
      hunkStart = Number(hunk[1]);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++")) {
      if (!SKIP.test(file)) added.push(line.slice(1));
      continue;
    }
    // Any other line ends the contiguous added block.
    flush();
  }
  flush();
  return hits.slice(0, limit);
}

export function formatHits(hits, { limit = 200 } = {}) {
  return hits
    .slice(0, limit)
    .map(
      (hit) =>
        `${hit.label}:${hit.line}:${hit.column} ${hit.detector} sha256:${hit.digest.slice(0, 12)}`,
    )
    .join("\n");
}

function trackedFiles(root) {
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const args = process.argv.slice(2);
    const history = args.includes("--history");
    const explicit = args.filter((argument) => !argument.startsWith("--"));
    const allowlist = loadAllowlist();
    const files = explicit.length ? explicit : trackedFiles(REPO_ROOT);
    const hits = scanFiles(files, { allowlist, root: REPO_ROOT });
    if (history) hits.push(...scanHistory({ allowlist }));
    if (hits.length > 0) {
      console.error(`scan-secrets: ${hits.length} hit(s), values redacted`);
      console.error(formatHits(hits));
      process.exit(1);
    }
    console.log(
      `scan-secrets: clean (${files.length} file(s)${history ? " + all history" : ""})`,
    );
  } catch (error) {
    console.error(`scan-secrets: ${error.message}`);
    process.exit(2);
  }
}
