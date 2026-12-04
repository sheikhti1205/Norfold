// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { checkFailureCopy, CHECK_FEEDBACK_MIN_MS, Updates } from "./Updates";
import { UpdateChanges } from "../components/UpdateChanges";
import { APP_VERSION } from "../services/appCapabilities";
import { RELEASE_NOTES } from "../services/updates/releaseNotes";
import { destinationFor } from "../services/destinations";

// SettingsPage renders the shared TopUtilities, whose unread-badge owner is
// auth-scoped. This suite exercises update state, not sign-in state.
vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "test-reader" }, booting: false, bootError: null }),
}));

import type { UpdateSnapshot } from "../services/updates/controller";
import type { AndroidRelease } from "../services/updates/types";

const runtime = vi.hoisted(() => ({
  snapshot: null as UpdateSnapshot | null,
  native: false,
  checkForUpdates: vi.fn(),
  refreshInstalledUpdates: vi.fn(),
  setUpdatePopupEnabled: vi.fn(),
  dismissUpdate: vi.fn(),
  markUpdateRead: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => runtime.native,
    getPlatform: () => (runtime.native ? "android" : "web"),
  },
}));

vi.mock("../services/updates/runtime", () => ({
  useUpdateSnapshot: () => runtime.snapshot,
  checkForUpdates: runtime.checkForUpdates,
  refreshInstalledUpdates: runtime.refreshInstalledUpdates,
  setUpdatePopupEnabled: runtime.setUpdatePopupEnabled,
  dismissUpdate: runtime.dismissUpdate,
  markUpdateRead: runtime.markUpdateRead,
}));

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
    artifacts: [],
    ...overrides,
  };
}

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
  runtime.refreshInstalledUpdates.mockImplementation(async () => runtime.snapshot);
  runtime.checkForUpdates.mockImplementation(async () => runtime.snapshot);
});

afterEach(() => {
  cleanup();
  runtime.snapshot = null;
  runtime.native = false;
  runtime.checkForUpdates.mockReset();
  runtime.refreshInstalledUpdates.mockReset();
  runtime.setUpdatePopupEnabled.mockReset();
  runtime.dismissUpdate.mockReset();
  runtime.markUpdateRead.mockReset();
});

describe("updates screen", () => {
  it("explains unavailable changes without inventing build or account facts", () => {
    const feature = { id: "one", releaseId: "one", summary: "A change", destinationId: "search", platforms: ["web" as const], acceptedBuildShas: ["a".repeat(40)], acceptanceReceipt: "receipt", prerequisites: [] };
    const context = { platform: "web" as const, buildGitSha: "a".repeat(40), signedIn: true, capabilities: [], satisfiedPrerequisites: [] };
    const view = render(<MemoryRouter><UpdateChanges features={[feature]} context={{ ...context, buildGitSha: "" }} /></MemoryRouter>);
    expect(screen.getByText("We couldn't determine if this is available to you.")).toBeTruthy();
    view.rerender(<MemoryRouter><UpdateChanges features={[feature]} context={{ ...context, signedIn: false }} /></MemoryRouter>);
    expect(screen.getByText("Sign in to use this.")).toBeTruthy();
    view.rerender(<MemoryRouter><UpdateChanges features={[feature]} context={{ ...context, buildGitSha: "b".repeat(40) }} /></MemoryRouter>);
    expect(screen.getByText("Not available in this build.")).toBeTruthy();
    view.rerender(<MemoryRouter><UpdateChanges features={[{ ...feature, prerequisites: ["unknown"] }]} context={context} /></MemoryRouter>);
    expect(screen.getByText("We couldn't determine if this is available to you.")).toBeTruthy();
  });
  it("does not call an unverifiable native installation up to date after a successful check", () => {
    runtime.native = true;
    runtime.snapshot = snapshot({ lastCheck: { attemptedAt: 2_000, status: "ok", checkedAt: 1_000 } });
    renderScreen();
    expect(screen.queryByText("Up to date")).toBeNull();
    expect(screen.getByText("Version unavailable")).toBeTruthy();
  });
  it("shows a web build its bundled history and never checks for an update", () => {
    // Web has no installable update and never loads the remote catalogue, so
    // the history is the notes bundled with the build, not `snapshot.history`.
    runtime.snapshot = snapshot({
      lastCheck: { attemptedAt: 2_000, status: "ok", checkedAt: 1_000 },
      history: [release()],
    });
    renderScreen();
    expect(screen.getByTestId("updates-installed").textContent).toBe("This build");
    expect(screen.getByRole("heading", { name: "Updates & version history" })).toBeTruthy();
    const items = screen.getAllByTestId("updates-history-item");
    expect(items).toHaveLength(RELEASE_NOTES.length);
    expect(items[0]!.textContent).toContain(RELEASE_NOTES[0]!.versionName);
    // A deployed build has nothing to check, download or install, and no
    // toggle for update notices: the page is a history, not a mechanism.
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(screen.queryByText("Show update notices")).toBeNull();
    // Web stays history-only: no transfer/verification row appears even if a
    // native job snapshot were present.
    expect(screen.queryByTestId("update-job")).toBeNull();
    expect(runtime.checkForUpdates).not.toHaveBeenCalled();
    expect(runtime.refreshInstalledUpdates).not.toHaveBeenCalled();
  });

  it("shows the installed build on a device that can prove it", () => {
    runtime.native = true;
    runtime.snapshot = snapshot({
      installed: {
        packageName: "com.norfold.app",
        versionCode: 14001,
        signingChannel: "beta",
        abi: "arm64-v8a",
        sdk: 35,
      },
      lastCheck: { attemptedAt: 2_000, status: "ok", checkedAt: 1_000 },
    });
    renderScreen();
    expect(screen.getByTestId("updates-installed").textContent).toContain("build 14001");
    expect(screen.getByText("No compatible update")).toBeTruthy();
  });

  it("does not pretend a build it cannot verify is current", () => {
    runtime.native = true;
    runtime.snapshot = snapshot();
    renderScreen();
    expect(screen.getByTestId("updates-installed").textContent).toBe(
      "This build can't confirm its own version",
    );
    expect(screen.getByText("Not checked yet")).toBeTruthy();
  });

  it("reports a failed check as a failure, with a retry path", () => {
    runtime.native = true;
    runtime.snapshot = snapshot({
      lastCheck: { attemptedAt: 5_000, status: "error", code: "offline", checkedAt: 4_000 },
    });
    renderScreen();
    expect(screen.getByText("Couldn't check")).toBeTruthy();
    expect(screen.getByText(/No connection\./)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check now" })).toBeTruthy();
  });

  it("shows an eligible release and a history that distinguishes its states", () => {
    runtime.native = true;
    runtime.snapshot = snapshot({
      installed: {
        packageName: "com.norfold.app",
        versionCode: 15001,
        signingChannel: "beta",
        abi: "arm64-v8a",
        sdk: 35,
      },
      eligible: release(),
      lastCheck: { attemptedAt: 2_000, status: "ok", checkedAt: 1_000 },
      history: [
        release(),
        release({
          id: "v0.10.0-beta.1",
          versionName: "0.10.0-beta.1",
          versionCode: 10_050,
          tag: "v0.10.0-beta.1",
          artifacts: [],
        }),
        release({
          id: "v0.9.0-beta.1",
          versionName: "0.9.0-beta.1",
          versionCode: 10_047,
          tag: "v0.9.0-beta.1",
          artifacts: [
            {
              url: "https://github.com/sheikhti1205/Norfold/releases/download/v0.9.0-beta.1/x.apk",
              bytes: 1,
              sha256: "1".repeat(64),
              packageName: "com.norfold.app",
              signingChannel: "beta",
              signerSha256: "ab".repeat(32),
              abis: ["arm64-v8a"],
              minSdk: 24,
              targetSdk: 36,
            },
          ],
        }),
      ],
    });
    renderScreen();
    expect(screen.getByTestId("updates-featured").textContent).toContain("0.15.0-beta.1");
    expect(screen.getByText("Download 0.15.0-beta.1")).toBeTruthy();
    const items = screen.getAllByTestId("updates-history-item");
    expect(items).toHaveLength(3);
    expect(items[0]!.textContent).toContain("Installed");
    // An assetless tag says so instead of offering bytes that do not exist.
    expect(items[1]!.textContent).toContain("No files published");
    expect(items[1]!.textContent).toContain("Announcement");
    // A normal older release carries no state pill: it is neither installed,
    // eligible, empty nor unaccepted.
    expect(items[2]!.querySelector(".fb-status-pill")).toBeNull();
  });

  it("tells the story of the running build instead of a commit subject", () => {
    runtime.native = true;
    runtime.snapshot = snapshot({
      lastCheck: { attemptedAt: 2_000, status: "ok", checkedAt: 1_000 },
      history: [release()],
    });
    const note = RELEASE_NOTES.find((entry) => entry.versionName === APP_VERSION);
    expect(note).toBeTruthy();
    renderScreen();
    const featured = screen.getByTestId("updates-featured");
    expect(featured.textContent).toContain(APP_VERSION);
    expect(featured.textContent).toContain("What changed");
    // The featured story is the written note for the build that is running,
    // not a note from another version and not the catalogue summary.
    expect(featured.textContent).toContain(note!.about);
    expect(featured.textContent).toContain(note!.changes[0]!);
    const other = RELEASE_NOTES.find((entry) => entry.versionName !== APP_VERSION)!;
    expect(featured.textContent).not.toContain(other.about);
    // A maintenance release adds nothing a reader can use, so its note has no
    // feature section; a feature release must list every written feature.
    if (note!.features.length > 0) {
      expect(featured.textContent).toContain("New features");
      for (const feature of note!.features) {
        expect(featured.textContent).toContain(feature.summary);
      }
    } else {
      expect(featured.textContent).not.toContain("New features");
    }
    // The catalogue summary is a CI commit subject, not reader copy.
    expect(screen.queryByText("Faster search and clearer failure messages.")).toBeNull();
  });

  it("links a new feature only when its destination exists for this platform", () => {
    // A running note need not name a destination. The newest written note that
    // does must still turn it into a link when the reader opens that version.
    const note = RELEASE_NOTES.find(
      (entry) => entry.versionName !== APP_VERSION && entry.features.some((feature) => feature.destinationId),
    )!;
    runtime.snapshot = snapshot();
    renderScreen();
    const historyItem = screen.getAllByTestId("updates-history-item").find(
      (item) => item.querySelector(".fb-update-version-name")?.textContent === note.versionName,
    )!;
    expect(historyItem).toBeTruthy();
    fireEvent.click(historyItem.querySelector("summary")!);
    const feature = note.features.find((entry) => entry.destinationId)!;
    const destination = destinationFor(feature.destinationId!)!;
    // The sentence is reader copy; the destination becomes a link titled with
    // its own name.
    expect(historyItem.textContent).toContain(feature.summary);
    // The featured section may name the same destination, so the link must be
    // read from the row the reader opened.
    const link = within(historyItem).getByRole("link", { name: destination.title });
    expect(link.getAttribute("href")).toBe(destination.route);
  });

  it("opens an earlier version to its written notes", () => {
    runtime.snapshot = snapshot();
    renderScreen();
    const item = screen.getAllByTestId("updates-history-item").find(
      (row) => row.querySelector(".fb-update-version-name")?.textContent === "0.15.0-beta.1",
    )!;
    expect(item).toBeTruthy();
    const details = item.querySelector("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(item.querySelector("summary")!);
    expect(details.open).toBe(true);
    expect(item.textContent).toContain("Pin up to three messages");
  });

  it("says when a version has no written notes instead of showing its commit subject", () => {
    runtime.native = true;
    runtime.snapshot = snapshot({
      history: [release({
        id: "v0.99.0-beta.1",
        versionName: "0.99.0-beta.1",
        tag: "v0.99.0-beta.1",
        summary: "fix: internal release plumbing",
      })],
    });
    renderScreen();
    const item = screen.getByTestId("updates-history-item");
    expect(item.textContent).toContain("No written notes for this version in this build.");
    expect(screen.queryByText("fix: internal release plumbing")).toBeNull();
  });

  it("keeps notices off by default and only changes on an explicit choice", () => {
    runtime.native = true;
    runtime.snapshot = snapshot();
    renderScreen();
    const toggle = screen.getByRole("switch", { name: /Show update notices/i });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(runtime.setUpdatePopupEnabled).toHaveBeenCalledWith(true);
  });

  it("checks on demand on an Android build", () => {
    runtime.native = true;
    runtime.snapshot = snapshot();
    renderScreen();
    fireEvent.click(screen.getByRole("button", { name: "Check now" }));
    expect(runtime.checkForUpdates).toHaveBeenCalled();
  });

  describe("explicit check feedback", () => {
    it("forces a real check when the reader presses Check now", () => {
      runtime.native = true;
      runtime.snapshot = snapshot();
      renderScreen();
      fireEvent.click(screen.getByRole("button", { name: "Check now" }));
      // The press is a request, not a background poll: it forces past the
      // interval. The launch check, by contrast, passes no argument.
      expect(runtime.checkForUpdates).toHaveBeenCalledWith(true);
    });

    it("stays visibly checking until the minimum window elapses, even for an instant answer", async () => {
      vi.useFakeTimers();
      try {
        runtime.native = true;
        runtime.snapshot = snapshot();
        renderScreen();
        fireEvent.click(screen.getByRole("button", { name: "Check now" }));

        // t=0: the press has already flipped the row before any timer runs.
        const checking = screen.getByRole("button", { name: "Checking…" });
        expect(checking.hasAttribute("disabled")).toBe(true);
        expect(screen.getByText("Checking for a newer version…")).toBeTruthy();

        // Flush the instantly-resolved answer but stop short of the window.
        await act(async () => { await vi.advanceTimersByTimeAsync(CHECK_FEEDBACK_MIN_MS - 350); });
        expect(screen.getByRole("button", { name: "Checking…" })).toBeTruthy();
        expect(screen.getByText("Checking for a newer version…")).toBeTruthy();

        // At the minimum window the row settles back to its idle affordance.
        await act(async () => { await vi.advanceTimersByTimeAsync(350); });
        expect(screen.getByRole("button", { name: "Check now" })).toBeTruthy();
        expect(screen.queryByText("Checking…")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the standard icon tile around the rotating glyph while checking", () => {
      vi.useFakeTimers();
      try {
        runtime.native = true;
        runtime.snapshot = snapshot();
        const { container } = renderScreen();
        fireEvent.click(screen.getByRole("button", { name: "Check now" }));

        // The row's leading slot stays the ordinary 28px tile, not the bare
        // provider "mark" slot, so its size and shape do not pop on press.
        const row = screen.getByRole("button", { name: "Checking…" });
        const tiles = row.querySelectorAll("span.fb-setting-icon:not(.fb-setting-icon--mark)");
        expect(tiles.length).toBe(1);
        const tile = tiles[0] as HTMLElement;
        expect(tile.classList.contains("fb-setting-icon")).toBe(true);

        // Only the glyph inside that tile rotates.
        expect(tile.querySelector("svg.fb-updates-spin")).toBeTruthy();
        expect(container.querySelectorAll("svg.fb-updates-spin").length).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("says Checked just now after a fresh successful answer", async () => {
      vi.useFakeTimers();
      try {
        runtime.native = true;
        const now = Date.now();
        const stale = now - 6 * 60 * 60_000;
        runtime.snapshot = snapshot({
          lastCheck: { attemptedAt: stale, status: "cached", checkedAt: stale },
        });
        runtime.checkForUpdates.mockImplementation(async () => {
          runtime.snapshot = snapshot({
            lastCheck: { attemptedAt: now, status: "ok", checkedAt: now },
          });
          return runtime.snapshot;
        });
        renderScreen();
        // Before the press the row shows the older cached time.
        expect(screen.queryByText("Checked just now.")).toBeNull();
        expect(screen.getByText(/^Checked .+\.$/)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Check now" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(CHECK_FEEDBACK_MIN_MS); });
        expect(screen.getByText("Checked just now.")).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the wall-clock copy when the answer is not recent", async () => {
      vi.useFakeTimers();
      try {
        runtime.native = true;
        const now = Date.now();
        const old = now - 10 * 60_000;
        runtime.snapshot = snapshot({
          lastCheck: { attemptedAt: old, status: "ok", checkedAt: old },
        });
        renderScreen();
        fireEvent.click(screen.getByRole("button", { name: "Check now" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(CHECK_FEEDBACK_MIN_MS); });
        expect(screen.queryByText("Checked just now.")).toBeNull();
        expect(screen.getByText(/^Checked .+\.$/)).toBeTruthy();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the failure copy when the check errors", async () => {
      vi.useFakeTimers();
      try {
        runtime.native = true;
        const now = Date.now();
        runtime.snapshot = snapshot({
          lastCheck: { attemptedAt: now, status: "error", code: "offline", checkedAt: now - 1_000 },
        });
        renderScreen();
        fireEvent.click(screen.getByRole("button", { name: "Check now" }));
        await act(async () => { await vi.advanceTimersByTimeAsync(CHECK_FEEDBACK_MIN_MS); });
        expect(screen.getByText(checkFailureCopy("offline"))).toBeTruthy();
        expect(screen.queryByText("Checked just now.")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("marks a release as seen when the reader opens this screen", () => {
    runtime.snapshot = snapshot({ history: [release()], popupEnabled: false });
    renderScreen();
    expect(runtime.markUpdateRead).toHaveBeenCalledWith("v0.15.0-beta.1");
    expect(runtime.dismissUpdate).not.toHaveBeenCalled();
  });

  it("renders one web history row per bundled release note, newest first", () => {
    runtime.snapshot = snapshot();
    renderScreen();
    const items = screen.getAllByTestId("updates-history-item");
    expect(items).toHaveLength(RELEASE_NOTES.length);
    expect(items[0]!.querySelector(".fb-update-version-name")!.textContent).toBe(
      RELEASE_NOTES[0]!.versionName,
    );
  });

  it("shows each written note's own about sentence on its row", () => {
    runtime.snapshot = snapshot();
    renderScreen();
    const first = screen.getAllByTestId("updates-history-item")[0]!;
    expect(first.querySelector(".fb-update-version-about")!.textContent).toBe(
      RELEASE_NOTES[0]!.about,
    );
  });

  it("opens the newest written note to its changes", () => {
    runtime.snapshot = snapshot();
    renderScreen();
    const first = screen.getAllByTestId("updates-history-item")[0]!;
    const details = first.querySelector("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(first.querySelector("summary")!);
    expect(details.open).toBe(true);
    expect(first.textContent).toContain(RELEASE_NOTES[0]!.changes[0]!);
  });

  it("offers no update check on the web build", () => {
    runtime.snapshot = snapshot();
    renderScreen();
    expect(screen.queryByRole("button", { name: "Check now" })).toBeNull();
    expect(runtime.checkForUpdates).not.toHaveBeenCalled();
  });
});
