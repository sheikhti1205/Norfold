// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { UpdatePrompt } from "./UpdatePrompt";
import type { UpdateSnapshot } from "../services/updates/controller";
import type { AndroidRelease } from "../services/updates/types";

const state = vi.hoisted(() => ({ snapshot: null as UpdateSnapshot | null }));

vi.mock("../services/updates/runtime", () => ({
  useUpdateSnapshot: () => state.snapshot,
  claimUpdatePrompt: () => state.snapshot?.pending ?? null,
  dismissUpdate: vi.fn(),
  setUpdateIdle: vi.fn(),
  checkForUpdates: vi.fn(),
  refreshInstalledUpdates: vi.fn(async () => state.snapshot),
}));

// A Play build is still an Android build: the platform guard must let it reach
// the distribution guard that suppresses the prompt.
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => "android",
  },
}));

vi.mock("../services/updates/distribution", () => ({
  useDistribution: () => ({ distribution: "play", selfUpdateEnabled: false }),
}));

const release: AndroidRelease = {
  id: "v0.15.0-beta.1",
  platform: "android",
  versionName: "0.15.0-beta.1",
  versionCode: 15001,
  gitSha: "a".repeat(40),
  tag: "v0.15.0-beta.1",
  publishedAt: "2026-11-04T00:00:00Z",
  summary: "Faster search and clearer failure messages.",
  accepted: true,
  artifacts: [],
};

state.snapshot = {
  installed: null,
  eligible: release,
  pending: release,
  popupEnabled: true,
  dismissed: [],
  lastCheck: null,
  history: [],
  idle: true,
  checking: false,
};

describe("update prompt in a Play build", () => {
  it("never offers an update, even when the controller reports a pending release", () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<UpdatePrompt />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/is ready/)).toBeNull();
  });
});
