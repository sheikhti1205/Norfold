import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  formatHits,
  isBinary,
  loadAllowlist,
  scanFiles,
  scanHistory,
  scanText,
  sha256,
} from "./scan-secrets.mjs";

// Build every fixture at runtime so this test file never contains a literal
// value the scanner would flag.
const sbSecret = ["sb", "secret"].join("_") + "_" + "A".repeat(28);
const awsKey = "AK" + "IA" + "IOSFODNN7EXAMPLE";
const githubToken = "gh" + "p_" + "a".repeat(36);
const slackToken = "xo" + "xb-" + "1234567890abc";
const stripeKey = "sk_" + "live_" + "a".repeat(24);
const npmToken = "np" + "m_" + "a".repeat(36);
const googleKey = "AI" + "za" + "a".repeat(35);
const privateKey = [
  "-----BEGIN " + "RSA " + "PRIVATE KEY-----",
  "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQ",
  "-----END " + "RSA " + "PRIVATE KEY-----",
].join("\n");
const privateKeyHeader = "-----BEGIN " + "RSA " + "PRIVATE KEY-----";
const serviceRoleName = ["SUPABASE", "SERVICE", "ROLE", "KEY"].join("_");

function jwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode(payload)}.${"c".repeat(43)}`;
}

test("detects a Supabase secret key in SQL", () => {
  const hits = scanText(`insert into settings values ('${sbSecret}');`, { path: "seed.sql" });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].detector, "supabase-secret-key");
  assert.equal(hits[0].label, "seed.sql");
});

test("detects a service-role assignment in CJS", () => {
  const hits = scanText(`const key = "${serviceRoleName}=${"a".repeat(30)}";`, {
    label: "worker.cjs",
  });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].detector, "supabase-service-role-assignment");
});

test("ignores a documented placeholder for the service role", () => {
  const hits = scanText(`${serviceRoleName}=your-service-role-key-here`, { path: "README.md" });
  assert.equal(hits.length, 0);
});

test("detects provider tokens in TOML and shell", () => {
  const toml = scanText(`aws_access_key = "${awsKey}"`, { path: "config.toml" });
  assert.equal(toml[0]?.detector, "aws-access-key-id");
  const shell = scanText(`export TOKEN="${githubToken}"`, { path: "deploy.sh" });
  assert.equal(shell[0]?.detector, "github-token");
  const pem = scanText(privateKey, { path: "key.sh" });
  assert.equal(pem[0]?.detector, "private-key-block");
});

test("a PEM header without a body is not key material", () => {
  assert.equal(scanText(privateKeyHeader, { path: "docs.md" }).length, 0);
});

test("detects Slack, Stripe, npm and Google keys", () => {
  assert.equal(scanText(slackToken, { path: "a" })[0]?.detector, "slack-token");
  assert.equal(scanText(stripeKey, { path: "a" })[0]?.detector, "stripe-live-key");
  assert.equal(scanText(npmToken, { path: "a" })[0]?.detector, "npm-token");
  assert.equal(scanText(googleKey, { path: "a" })[0]?.detector, "google-api-key");
});

test("fails a non-anon JWT but allows a publishable anon key", () => {
  const service = scanText(jwt({ role: "service_role", iss: "supabase" }), { path: "a.ts" });
  assert.equal(service.length, 1);
  assert.equal(service[0].detector, "jwt-service-or-user-token");

  const anon = scanText(jwt({ role: "anon", iss: "supabase" }), { path: "a.ts" });
  assert.equal(anon.length, 0);
});

test("redacts the value in formatted output", () => {
  const hits = scanText(`key=${sbSecret}`, { path: "leak.sql" });
  const rendered = formatHits(hits);
  assert.match(rendered, /leak\.sql:/);
  assert.match(rendered, /sha256:/);
  assert.ok(!rendered.includes(sbSecret), "the raw value must never be printed");
});

test("an allowlisted sha256 suppresses exactly that value", () => {
  const allowlist = [{ valueSha256: sha256(sbSecret) }];
  assert.equal(scanText(sbSecret, { allowlist }).length, 0);
  assert.equal(scanText(`${sbSecret}B`, { allowlist }).length, 1);
});

test("a path-scoped allowlist entry does not cover another file", () => {
  const allowlist = [{ valueSha256: sha256(sbSecret), path: "**/fixtures/*.sql" }];
  assert.equal(scanText(sbSecret, { path: "a/fixtures/seed.sql", allowlist }).length, 0);
  assert.equal(scanText(sbSecret, { path: "supabase/seed.sql", allowlist }).length, 1);
});

test("scans a file on disk and skips binary content", () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "scan-secrets-"));
  try {
    fs.writeFileSync(join(dir, "leak.sql"), `values ('${sbSecret}')`);
    fs.writeFileSync(join(dir, "image.png"), Buffer.from([0, 1, 2, 3]));
    const hits = scanFiles(["leak.sql", "image.png"], { root: dir });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].label, "leak.sql");
    assert.equal(isBinary(Buffer.from([0, 1, 2])), true);
    assert.equal(isBinary(Buffer.from("plain text")), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("loadAllowlist rejects a malformed digest", () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "scan-allow-"));
  try {
    const path = join(dir, "allow.json");
    fs.writeFileSync(path, JSON.stringify([{ valueSha256: "not-a-digest" }]));
    assert.throws(() => loadAllowlist(path), /64-hex/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("history scan finds a value that was removed from the working tree", () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), "scan-history-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  try {
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    fs.writeFileSync(join(dir, "seed.sql"), `values ('${sbSecret}');`);
    git("add", "seed.sql");
    git("commit", "-q", "-m", "add a leaked fixture");
    fs.writeFileSync(join(dir, "seed.sql"), "values ('ok');");
    git("add", "seed.sql");
    git("commit", "-q", "-m", "remove the leaked fixture");

    // The working tree is clean...
    assert.equal(scanFiles(["seed.sql"], { root: dir }).length, 0);
    // ...but history still carries the value.
    const hits = scanHistory({ root: dir });
    assert.ok(hits.some((hit) => hit.detector === "supabase-secret-key"));
    assert.ok(hits.some((hit) => hit.label.startsWith("history:")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
