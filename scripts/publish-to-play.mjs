// Publish the signed AAB from a GitHub release to a Play testing track.
//
// Play Console's browser uploader caps a page-side copy at 50 MB, which is below
// the bundle Norfold ships, so the release workflow publishes the AAB here
// instead: the asset is downloaded from the GitHub release that was just
// created, uploaded to the edit-based Android Publisher API, and the track is
// committed. Nothing is uploaded that is not already a published release asset.
//
// The service account needs "Release apps to testing tracks" (and, for the
// tester list, "Manage testing tracks and edit tester lists") on the app. It is
// invited as a Play Console user; app access alone is not enough.
//
// Credentials arrive as the JSON key in PLAY_SERVICE_ACCOUNT_JSON. No credential,
// token or signed assertion is ever printed. `--check` proves the key works and
// reports the live track without uploading anything.
//
//   node scripts/publish-to-play.mjs --aab <path> --version-code <n> [--track alpha]
//   node scripts/publish-to-play.mjs --check
//
// Tests: scripts/publish-to-play.test.mjs
import { createSign } from "node:crypto";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const API = "https://androidpublisher.googleapis.com/androidpublisher/v3/applications";
const UPLOAD_API = "https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications";
const SCOPE = "https://www.googleapis.com/auth/androidpublisher";
/** Play rejects a bundle bigger than this, so refuse before spending the upload. */
export const MAX_BUNDLE_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_PACKAGE = "com.norfold.app";
export const DEFAULT_TRACK = "alpha";
export const MAX_NOTES = 500;

/** Parse `--flag value` and `--flag=value`. Unknown flags are an error. */
export function parseArgs(argv) {
  const known = new Set([
    "aab",
    "version-code",
    "track",
    "package",
    "notes",
    "credentials",
    "check",
  ]);
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) throw Error(`unexpected argument: ${arg}`);
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    const name = eq >= 0 ? body.slice(0, eq) : body;
    if (!known.has(name)) throw Error(`unknown flag: --${name}`);
    if (name === "check") {
      out.check = true;
      continue;
    }
    const value = eq >= 0 ? body.slice(eq + 1) : argv[(index += 1)];
    if (value === undefined || value.startsWith("--")) {
      throw Error(`--${name} needs a value`);
    }
    out[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
  }
  return out;
}

function base64url(input) {
  return Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * A signed JWT assertion for the token exchange. Pure: the clock is an argument
 * so a test can pin it, and the signature covers exactly these bytes.
 */
export function buildAssertion(credentials, nowSeconds, sign = (data, key) => createSign("RSA-SHA256").update(data).sign(key)) {
  if (!credentials?.client_email) throw Error("credentials have no client_email");
  if (!credentials?.private_key) throw Error("credentials have no private_key");
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64url(
    JSON.stringify({
      iss: credentials.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: nowSeconds,
      exp: nowSeconds + 3600,
    }),
  );
  const unsigned = `${header}.${claims}`;
  const signature = sign(unsigned, credentials.private_key);
  if (!signature) throw Error("the JWT signature is empty");
  return `${unsigned}.${base64url(signature)}`;
}

/** The request body for a full rollout on a testing track. */
export function trackUpdateBody(versionCode, notes) {
  const code = String(versionCode);
  if (!/^[1-9][0-9]*$/.test(code)) throw Error(`versionCode ${versionCode} is not a positive integer`);
  const release = {
    name: `Norfold ${code}`,
    versionCodes: [code],
    // A closed testing track publishes to its testers as soon as the edit is
    // committed; there is no staged rollout to advance.
    status: "completed",
  };
  if (notes) release.releaseNotes = [{ language: "en-US", text: clampNotes(notes) }];
  return { track: DEFAULT_TRACK, releases: [release] };
}

/** Play caps release notes at 500 characters per language. */
export function clampNotes(text) {
  const clean = String(text).replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_NOTES) return clean;
  return `${clean.slice(0, MAX_NOTES - 1).trimEnd()}…`;
}

/**
 * Every version code already on the track, newest last. The uploaded bundle must
 * be strictly greater than the highest, or Play refuses the release with a
 * message that hides the real cause.
 */
export function highestVersionCode(track) {
  let highest = 0;
  for (const release of track?.releases ?? []) {
    for (const code of release.versionCodes ?? []) {
      const value = Number(code);
      if (Number.isInteger(value) && value > highest) highest = value;
    }
  }
  return highest;
}

/** Refuse an upload that cannot advance the track, before it is sent. */
export function assertVersionCodeAdvances(track, versionCode) {
  const highest = highestVersionCode(track);
  if (Number(versionCode) <= highest) {
    throw Error(
      `versionCode ${versionCode} is not greater than ${highest}, which the ${track?.track ?? "target"} track already holds`,
    );
  }
  return highest;
}

/** True when this exact bundle is already on the track, so a rerun is a no-op. */
export function trackHolds(track, versionCode) {
  const code = String(versionCode);
  return (track?.releases ?? []).some((release) => (release.versionCodes ?? []).includes(code));
}

function readCredentials(args) {
  const inline = process.env.PLAY_SERVICE_ACCOUNT_JSON;
  if (inline && inline.trim()) return JSON.parse(inline);
  if (args.credentials) return JSON.parse(readFileSync(args.credentials, "utf8"));
  throw Error("no credentials: set PLAY_SERVICE_ACCOUNT_JSON or pass --credentials <path>");
}

async function accessToken(credentials) {
  const assertion = buildAssertion(credentials, Math.floor(Date.now() / 1000));
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    // Built by hand: URLSearchParams is not in the lint config's Node globals,
    // and this body has two fixed fields.
    body:
      "grant_type=" +
      encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer") +
      "&assertion=" +
      encodeURIComponent(assertion),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Google's error text names the cause (bad key, disabled API, no Play
    // access) and never echoes the key, so it is safe to surface.
    throw Error(`token exchange failed: HTTP ${response.status} ${body.error_description ?? body.error ?? ""}`.trim());
  }
  if (!body.access_token) throw Error("token exchange returned no access_token");
  return body.access_token;
}

function api(token) {
  return async function call(path, init = {}) {
    const response = await fetch(path, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });
    const text = await response.text();
    const body = text ? JSON.parse(text) : {};
    if (!response.ok) {
      const reason = body?.error?.message ?? text.slice(0, 400);
      throw Error(`${init.method ?? "GET"} ${new URL(path).pathname} failed: HTTP ${response.status} ${reason}`);
    }
    return body;
  };
}

async function openEdit(call, pkg) {
  const edit = await call(`${API}/${encodeURIComponent(pkg)}/edits`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!edit.id) throw Error("edits.insert returned no edit id");
  return edit.id;
}

async function readTrack(call, pkg, track) {
  const editId = await openEdit(call, pkg);
  try {
    return await call(`${API}/${encodeURIComponent(pkg)}/edits/${editId}/tracks/${encodeURIComponent(track)}`);
  } finally {
    await call(`${API}/${encodeURIComponent(pkg)}/edits/${editId}`, { method: "DELETE" }).catch(() => {});
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = args.package ?? DEFAULT_PACKAGE;
  const track = args.track ?? DEFAULT_TRACK;
  const credentials = readCredentials(args);
  const token = await accessToken(credentials);
  const call = api(token);

  if (args.check) {
    const live = await readTrack(call, pkg, track);
    const codes = (live.releases ?? []).flatMap((release) => release.versionCodes ?? []);
    console.log(`play: ${pkg} ${track} track holds ${codes.length} release(s): ${codes.join(", ") || "none"}`);
    // Nothing from the credentials object is printed: the key file is the only
    // place those fields exist, and a log line derived from it is clear-text
    // logging even when the field itself is not secret.
    console.log("play: the publishing credential can read the app edit");
    return;
  }

  if (!args.aab) throw Error("--aab is required unless --check is used");
  if (!args.versionCode) throw Error("--version-code is required");
  const bytes = statSync(args.aab);
  if (bytes.size <= 0) throw Error(`${args.aab} is empty`);
  if (bytes.size > MAX_BUNDLE_BYTES) throw Error(`${args.aab} is larger than the ${MAX_BUNDLE_BYTES}-byte limit`);

  const live = await readTrack(call, pkg, track);
  if (trackHolds({ ...live, track }, args.versionCode)) {
    console.log(`play: versionCode ${args.versionCode} is already on the ${track} track; nothing to upload`);
    return;
  }
  const previous = assertVersionCodeAdvances({ ...live, track }, args.versionCode);

  const editId = await openEdit(call, pkg);
  console.log(`play: edit ${editId} opened for ${pkg} (${bytes.size} bytes, versionCode ${args.versionCode})`);

  const uploaded = await call(
    `${UPLOAD_API}/${encodeURIComponent(pkg)}/edits/${editId}/bundles?uploadType=media`,
    {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: readFileSync(args.aab),
    },
  );
  if (String(uploaded.versionCode ?? "") !== String(args.versionCode)) {
    throw Error(
      `the uploaded bundle reports versionCode ${uploaded.versionCode ?? "none"}, not ${args.versionCode}; refusing to commit the edit`,
    );
  }
  console.log(`play: bundle accepted, sha256 ${uploaded.sha256 ?? "not reported"}`);

  const body = trackUpdateBody(args.versionCode, args.notes);
  await call(`${API}/${encodeURIComponent(pkg)}/edits/${editId}/tracks/${encodeURIComponent(track)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, track }),
  });

  await call(`${API}/${encodeURIComponent(pkg)}/edits/${editId}:commit`, { method: "POST" });
  console.log(`play: committed edit ${editId} to the ${track} track (previous highest was ${previous})`);

  const after = await readTrack(call, pkg, track);
  const codes = (after.releases ?? []).flatMap((release) => release.versionCodes ?? []);
  if (!codes.includes(String(args.versionCode))) {
    throw Error(`commit reported success but the ${track} track does not list versionCode ${args.versionCode}`);
  }
  console.log(`play: verified ${track} now holds ${codes.join(", ")}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `\nPlay: published versionCode ${args.versionCode} to the ${track} track; the track now holds ${codes.join(", ")}.\n`,
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    const message = error instanceof SyntaxError ? "credentials are not valid JSON" : error.message;
    console.error(`play: ${message}`);
    process.exit(1);
  });
}
