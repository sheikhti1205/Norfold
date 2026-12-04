// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Updates } from "./Updates";
import type { AppUpdateState } from "../services/updates/native";
import type { UpdateSnapshot } from "../services/updates/controller";
import type { AndroidRelease } from "../services/updates/types";

const distribution = vi.hoisted(() => ({
  facts: { distribution: "direct" as "play" | "direct", selfUpdateEnabled: true },
}));

const runtime = vi.hoisted(() => ({
  snapshot: null as UpdateSnapshot | null,
  checkForUpdates: vi.fn(),
  refreshInstalledUpdates: vi.fn(),
  setUpdatePopupEnabled: vi.fn(),
  dismissUpdate: vi.fn(),
  markUpdateRead: vi.fn(),
}));

const native = vi.hoisted(() => ({
  state: { kind: "idle", revision: 0 } as AppUpdateState,
  download: vi.fn(),
  install: vi.fn(),
  cancel: vi.fn(),
  openPermission: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "test-reader" }, booting: false, bootError: null }),
}));

// Keep the real role module, but never make a network call from a render test.
vi.mock("../services/roles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/roles")>();
  return { ...actual, fetchMyRole: async () => ({ role: null, isAdmin: false, capabilities: [] }) };
});

vi.mock("../services/buildInfo", () => ({
  readBuildInfo: async () => ({ versionCode: 15001 }),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => "android",
  },
}));

vi.mock("../services/updates/distribution", () => ({
  useDistribution: () => distribution.facts,
  openPlayListing: vi.fn(),
}));

vi.mock("../services/updates/runtime", () => ({
  useUpdateSnapshot: () => runtime.snapshot,
  checkForUpdates: runtime.checkForUpdates,
  refreshInstalledUpdates: runtime.refreshInstalledUpdates,
  setUpdatePopupEnabled: runtime.setUpdatePopupEnabled,
  dismissUpdate: runtime.dismissUpdate,
  markUpdateRead: runtime.markUpdateRead,
}));

vi.mock("../services/updates/nativeRuntime", () => ({
  useNativeUpdateState: () => native.state,
  nativeUpdates: {
    download: native.download,
    install: native.install,
    cancel: native.cancel,
    openPermission: native.openPermission,
  },
}));

const installed = {
  packageName: "com.norfold.app",
  versionCode: 14_001,
  signingChannel: "beta",
  abi: "arm64-v8a",
  sdk: 35,
} as const;

function release(overrides: Partial<AndroidRelease> = {}): AndroidRelease {
  return {
    id: "v0.15.0-beta.1",
    platform: "android",
    versionName: "0.15.0-beta.1",
    versionCode: 15001,
    gitSha: "a".repeat(40),
    tag: "v0.15.0-beta.1",
    publishedAt: "2026-11-04T00:00:00Z",
    summary: "Faster search and clearer failure messages.",
    accepted: true,
    artifacts: [
      {
        url: "https://github.com/sheikhti1205/Norfold/releases/download/v0.15.0-beta.1/norfold-arm64.apk",
        bytes: 35_300_000,
        sha256: "1".repeat(64),
        packageName: "com.norfold.app",
        signingChannel: "beta",
        signerSha256: "ab".repeat(32),
        abis: ["arm64-v8a"],
        minSdk: 24,
        targetSdk: 36,
      },
    ],
    ...overrides,
  };
}

function snapshot(overrides: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    installed,
    eligible: release(),
    pending: null,
    popupEnabled: false,
    dismissed: [],
    lastCheck: { attemptedAt: 2_000, status: "ok", checkedAt: 1_000 },
    history: [release()],
    idle: true,
    checking: false,
    ...overrides,
  };
}

function renderScreen() {
  return render(
    <MemoryRouter initialEntries={["/settings/updates"]}>
      <Updates />
    </MemoryRouter>,
  );
}

function thisBuild() {
  return screen.getByRole("region", { name: "This build" });
}

beforeEach(() => {
  native.state = { kind: "idle", revision: 0 };
  runtime.snapshot = snapshot();
  runtime.refreshInstalledUpdates.mockImplementation(async () => runtime.snapshot);
  runtime.checkForUpdates.mockImplementation(async () => runtime.snapshot);
});

afterEach(() => {
  cleanup();
  runtime.snapshot = null;
  runtime.checkForUpdates.mockReset();
  runtime.refreshInstalledUpdates.mockReset();
  runtime.setUpdatePopupEnabled.mockReset();
  runtime.dismissUpdate.mockReset();
  runtime.markUpdateRead.mockReset();
  native.download.mockReset();
  native.install.mockReset();
  native.cancel.mockReset();
  native.openPermission.mockReset();
});

describe("direct build update operation", () => {
  it("states the real download size beside the download action", () => {
    renderScreen();
    const row = within(thisBuild()).getByRole("button", { name: "Download 0.15.0-beta.1" });
    // Real artifact bytes, not an estimate: 35,300,000 bytes → 35.3 MB.
    expect(row.textContent).toContain("35.3 MB");
    expect(screen.queryByTestId("update-job")).toBeNull();
  });

  it("starts the explicit download from the same row", () => {
    renderScreen();
    fireEvent.click(within(thisBuild()).getByRole("button", { name: "Download 0.15.0-beta.1" }));
    expect(native.download).toHaveBeenCalledWith(release(), installed);
  });

  it("replaces the Download row with the operation in the same group and row anatomy", () => {
    native.state = { kind: "downloading", releaseId: "v0.15.0-beta.1", received: 8_825_000, total: 35_300_000, revision: 1 };
    renderScreen();
    const group = thisBuild();
    const rows = group.querySelectorAll(".fb-settings-row");
    // Installed, Check now, then the operation: the same three-row rhythm.
    expect(rows).toHaveLength(3);
    const job = within(group).getByTestId("update-job");
    expect(rows[2]).toBe(job);
    expect(job.classList.contains("fb-update-job")).toBe(true);
    expect(job.querySelectorAll(".fb-setting-icon")).toHaveLength(1);
    expect(job.querySelectorAll(".fb-settings-row-copy")).toHaveLength(1);
    expect(within(group).getByText("8.8 MB of 35.3 MB · 25%")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download 0.15.0-beta.1" })).toBeNull();
  });

  it("keeps installation as a separate, explicit step after verification", () => {
    native.state = { kind: "ready", releaseId: "v0.15.0-beta.1", revision: 1 };
    renderScreen();
    expect(within(thisBuild()).getByText(/Download checked\./)).toBeTruthy();
    expect(within(thisBuild()).getByText("35.3 MB downloaded")).toBeTruthy();
    fireEvent.click(within(thisBuild()).getByRole("button", { name: "Install update" }));
    expect(native.install).toHaveBeenCalledOnce();
  });

  it("retries the same eligible release after a retryable failure", () => {
    native.state = { kind: "failed", releaseId: "v0.15.0-beta.1", code: "network", retryable: true, revision: 1 };
    renderScreen();
    fireEvent.click(within(thisBuild()).getByRole("button", { name: "Try again" }));
    expect(native.download).toHaveBeenCalledWith(release(), installed);
  });

  it("shows the current eligible download instead of a settled job for an older release", () => {
    // An installed receipt for the previous version must not pin the row after
    // a newer release is published.
    native.state = { kind: "installed", releaseId: "v0.14.0-beta.1", revision: 1 };
    renderScreen();
    expect(screen.queryByTestId("update-job")).toBeNull();
    expect(within(thisBuild()).getByRole("button", { name: "Download 0.15.0-beta.1" })).toBeTruthy();
  });

  it("does not mask a new eligible release behind a non-retryable failure for an older one", () => {
    native.state = { kind: "failed", releaseId: "v0.14.0-beta.1", code: "signature", retryable: false, revision: 1 };
    renderScreen();
    expect(screen.queryByTestId("update-job")).toBeNull();
    expect(within(thisBuild()).getByRole("button", { name: "Download 0.15.0-beta.1" })).toBeTruthy();
  });

  it("does not mask a new eligible release behind a cancelled job for an older one", () => {
    native.state = { kind: "cancelled", releaseId: "v0.14.0-beta.1", revision: 1 };
    renderScreen();
    expect(screen.queryByTestId("update-job")).toBeNull();
    expect(within(thisBuild()).getByRole("button", { name: "Download 0.15.0-beta.1" })).toBeTruthy();
  });

  it("keeps a settled job that is about the release still on offer", () => {
    native.state = { kind: "failed", releaseId: "v0.15.0-beta.1", code: "signature", retryable: false, revision: 1 };
    renderScreen();
    expect(within(thisBuild()).getByTestId("update-job")).toBeTruthy();
    expect(within(thisBuild()).queryByRole("button", { name: "Download 0.15.0-beta.1" })).toBeNull();
  });

  it("keeps a live download even when a newer release is published mid-transfer", () => {
    native.state = { kind: "downloading", releaseId: "v0.14.0-beta.1", received: 1_000_000, total: 20_000_000, revision: 1 };
    renderScreen();
    expect(within(thisBuild()).getByTestId("update-job")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download 0.15.0-beta.1" })).toBeNull();
  });

  it("does not grow a second progress group below the release notes", () => {
    native.state = { kind: "downloading", releaseId: "v0.15.0-beta.1", received: 5, total: 20, revision: 1 };
    renderScreen();
    expect(screen.queryByRole("region", { name: "Update progress" })).toBeNull();
    expect(screen.getAllByTestId("update-job")).toHaveLength(1);
  });
});
