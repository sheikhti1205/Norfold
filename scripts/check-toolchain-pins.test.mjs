import assert from "node:assert/strict";
import { test } from "node:test";

import { assertToolchainPins } from "./check-toolchain-pins.mjs";

const goodWorkflow = {
  name: ".github/workflows/ci.yml",
  text: [
    "jobs:",
    "  build:",
    "    steps:",
    "      - uses: actions/setup-node@v5",
    "        with:",
    "          node-version-file: .nvmrc",
    "          cache: npm",
    "      - uses: supabase/setup-cli@v3",
    "        with:",
    "          version: 2.117.0",
    "      - uses: denoland/setup-deno@v2",
    "        with:",
    "          deno-version: v2.9.8",
    '      - run: yes | sdkmanager --install "ndk;29.0.13113456" "cmake;3.31.6"',
  ].join("\n"),
};

const base = {
  nvmrc: "24.23.0\n",
  enginesNode: ">=24.0.0",
  supabaseCliVersion: "2.117.0",
  nativePins: { ndk: "29.0.13113456", cmake: "3.31.6" },
  workflows: [goodWorkflow],
};

test("passes when every tool has one exact source", () => {
  assert.deepEqual(assertToolchainPins(base), []);
});

test("rejects a floating .nvmrc", () => {
  const errors = assertToolchainPins({ ...base, nvmrc: "24\n" });
  assert.match(errors.join("\n"), /exact Node patch/);
});

test("rejects engines.node that disagrees with .nvmrc", () => {
  const errors = assertToolchainPins({ ...base, enginesNode: ">=22" });
  assert.match(errors.join("\n"), /does not match \.nvmrc major 24/);
});

test("rejects a literal node-version in a workflow", () => {
  const workflow = {
    name: "ci.yml",
    text: "      - uses: actions/setup-node@v5\n        with:\n          node-version: 22\n",
  };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /use node-version-file: \.nvmrc/);
});

test("rejects setup-node without a version source", () => {
  const workflow = { name: "ci.yml", text: "      - uses: actions/setup-node@v5\n" };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /does not read \.nvmrc/);
});

test("rejects a floating Supabase CLI", () => {
  const workflow = {
    name: "backend-deploy.yml",
    text: "      - uses: supabase/setup-cli@v3\n        with:\n          version: latest\n",
  };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /pins latest but the lockfile records 2\.117\.0/);
});

test("rejects a Supabase CLI that differs from the lockfile", () => {
  const workflow = {
    name: "backend-deploy.yml",
    text: "      - uses: supabase/setup-cli@v3\n        with:\n          version: 2.100.0\n",
  };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /pins 2\.100\.0 but the lockfile records 2\.117\.0/);
});

test("rejects an unpinned Deno", () => {
  const workflow = {
    name: "edge-tests.yml",
    text: "      - uses: denoland/setup-deno@v2\n        with:\n          deno-version: v2.x\n",
  };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /setup-deno must pin an exact version/);
});

test("rejects an sdkmanager NDK that differs from variables.gradle", () => {
  const workflow = {
    name: "ci.yml",
    text: '      - run: sdkmanager --install "ndk;28.0.13004108" "cmake;3.31.6"\n',
  };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /sdkmanager installs ndk;28\.0\.13004108 but variables\.gradle pins ndk 29\.0\.13113456/);
});

test("rejects an sdkmanager CMake that differs from variables.gradle", () => {
  const workflow = {
    name: "release.yml",
    text: '      - run: sdkmanager --install "ndk;29.0.13113456" "cmake;3.22.1"\n',
  };
  const errors = assertToolchainPins({ ...base, workflows: [workflow] });
  assert.match(errors.join("\n"), /sdkmanager installs cmake;3\.22\.1 but variables\.gradle pins cmake 3\.31\.6/);
});

test("rejects a missing variables.gradle native pin", () => {
  const errors = assertToolchainPins({ ...base, nativePins: { ndk: "29.0.13113456" } });
  assert.match(errors.join("\n"), /variables\.gradle cmake pin is missing/);
});
