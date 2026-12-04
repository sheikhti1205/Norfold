// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SettingsPage renders the shared TopUtilities, whose unread-badge owner is
// auth-scoped. This suite exercises diagnostics, not sign-in state.
vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "test-reader" }, booting: false, bootError: null }),
}));

// The platform decides whether the on-device "Downloaded models" destination is
// advertised here. Only isNativePlatform is steered; the rest of Capacitor
// (registerPlugin for the diagnostics bridge) stays real.
const platformState = vi.hoisted(() => ({ native: false }));
vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => platformState.native,
    },
  };
});

const bridge = vi.hoisted(() => ({ getBuildInfo: vi.fn() }));
vi.mock("../services/buildInfo", () => ({ readBuildInfo: bridge.getBuildInfo }));

const { permissionMock } = vi.hoisted(() => ({ permissionMock: vi.fn() }));
vi.mock("../services/pushRuntime", () => ({
  pushController: () => ({
    permission: permissionMock,
    start: vi.fn(),
    openSettings: vi.fn(),
  }),
}));

import { Diagnostics } from "./Diagnostics";

beforeEach(() => {
  platformState.native = false;
  bridge.getBuildInfo.mockReset();
  permissionMock.mockReset();
  bridge.getBuildInfo.mockResolvedValue({
    buildGitSha: "fdbd355abc123def456",
    versionCode: 1234,
  });
  permissionMock.mockResolvedValue("granted");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderDiagnostics() {
  return render(
    <MemoryRouter>
      <Diagnostics />
    </MemoryRouter>,
  );
}

describe("Diagnostics", () => {
  it("renders one h1 backed to /settings with build, runtime state, and the monitoring check", async () => {
    const { container } = renderDiagnostics();

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(await screen.findByText("fdbd355abc12")).toBeTruthy();
    expect(screen.getByText("1234")).toBeTruthy();
    expect(screen.getByText(/device notifications: granted/i)).toBeTruthy();
    expect(
      screen.getByText(/monitoring self-test isn't enabled in this build/i) ||
        screen.getByRole("button", { name: /send monitoring test signal/i }),
    ).toBeTruthy();
    // Fixture data must never render secret-shaped strings.
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/sb_secret_/);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
  });

  it("does not advertise local downloads on the web build", async () => {
    renderDiagnostics();

    expect(await screen.findByText("fdbd355abc12")).toBeTruthy();
    // The web build has no on-device models, and the route is Android-only.
    // Neither the row nor its now-empty group heading may appear.
    expect(screen.queryByRole("link", { name: /downloaded models/i })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Local intelligence" })).toBeNull();
    expect(screen.queryByText(/manage local tools and remove older downloads/i)).toBeNull();
  });

  it("keeps the Local intelligence group and its download link on a native install", async () => {
    platformState.native = true;
    renderDiagnostics();

    expect(await screen.findByText("fdbd355abc12")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Local intelligence" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /downloaded models/i }).getAttribute("href")).toBe(
      "/settings/local-intelligence/downloads",
    );
  });

  it("copies a sanitized bundle with no secret-shaped content", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    renderDiagnostics();

    fireEvent.click(await screen.findByRole("button", { name: /copy diagnostics/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const bundle = String(writeText.mock.calls.flat()[0] ?? "");
    expect(bundle).toContain("fdbd355abc123def456");
    expect(bundle).not.toMatch(/sb_secret_/);
    expect(bundle).not.toMatch(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/);
    expect(await screen.findByText(/copied/i)).toBeTruthy();
  });
});
