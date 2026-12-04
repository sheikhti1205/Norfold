// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { Updates } from "./Updates";
import type { UpdateSnapshot } from "../services/updates/controller";

const distribution = vi.hoisted(() => ({
  facts: { distribution: "play" as "play" | "direct", selfUpdateEnabled: false },
  openPlayListing: vi.fn(),
}));

const runtime = vi.hoisted(() => ({
  snapshot: null as UpdateSnapshot | null,
  checkForUpdates: vi.fn(),
  refreshInstalledUpdates: vi.fn(),
  setUpdatePopupEnabled: vi.fn(),
  dismissUpdate: vi.fn(),
  markUpdateRead: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "test-reader" }, booting: false, bootError: null }),
}));

// Keep the real role module, but never make a network call from a render test.
vi.mock("../services/roles", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/roles")>();
  return { ...actual, fetchMyRole: async () => ({ capabilities: [] }) };
});

// The Play screen reports the installed build from the baked versionCode.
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
  openPlayListing: distribution.openPlayListing,
}));

vi.mock("../services/updates/runtime", () => ({
  useUpdateSnapshot: () => runtime.snapshot,
  checkForUpdates: runtime.checkForUpdates,
  refreshInstalledUpdates: runtime.refreshInstalledUpdates,
  setUpdatePopupEnabled: runtime.setUpdatePopupEnabled,
  dismissUpdate: runtime.dismissUpdate,
  markUpdateRead: runtime.markUpdateRead,
}));

function snapshot(overrides: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return {
    installed: null,
    eligible: null,
    pending: null,
    popupEnabled: false,
    dismissed: [],
    lastCheck: null,
    history: [],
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

beforeEach(() => {
  runtime.snapshot = snapshot();
  runtime.refreshInstalledUpdates.mockImplementation(async () => runtime.snapshot);
  runtime.checkForUpdates.mockImplementation(async () => runtime.snapshot);
});

afterEach(() => {
  cleanup();
  runtime.snapshot = null;
  runtime.checkForUpdates.mockReset();
  runtime.refreshInstalledUpdates.mockReset();
  distribution.openPlayListing.mockReset();
});

describe("updates screen in a Play build", () => {
  it("shows the installed build and the Play listing instead of an update checker", async () => {
    renderScreen();
    expect(screen.getByRole("heading", { name: "Updates & version history" })).toBeTruthy();
    expect(screen.getByText("Google Play installs updates for this build.")).toBeTruthy();
    expect((await screen.findByTestId("updates-installed")).textContent).toContain("Android build 15001");
    expect(screen.getByText("Installed")).toBeTruthy();
    // Nothing that could poll, download or install an update is offered.
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(screen.queryByText("Version history")).toBeNull();
    expect(screen.queryByText("Show update notices")).toBeNull();
    // Play owns installation. No direct-download or verification row may leak
    // into this branch.
    expect(screen.queryByTestId("update-job")).toBeNull();
  });

  it("opens the Play listing from its only action", async () => {
    renderScreen();
    await screen.findByTestId("updates-play-store");
    fireEvent.click(screen.getByRole("button", { name: /Google Play/ }));
    expect(distribution.openPlayListing).toHaveBeenCalledTimes(1);
  });
});
