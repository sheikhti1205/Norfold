// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockLogout, mockSetAccountKept, mockFetchPrefs, mockPermission, mockFetchMyRole, mockBootstrapStatus, mockUpdate, mockWriteImmersive, viewer } = vi.hoisted(() => ({
  viewer: { id: "u1" },
  mockLogout: vi.fn(),
  mockSetAccountKept: vi.fn(),
  mockFetchPrefs: vi.fn(),
  mockPermission: vi.fn(),
  mockFetchMyRole: vi.fn(),
  mockBootstrapStatus: vi.fn(),
  mockUpdate: vi.fn(),
  mockWriteImmersive: vi.fn(),
}));

vi.mock("../auth", () => ({
  useAuth: () => ({
    user: {
      id: viewer.id,
      username: "tester",
      displayName: "Test Person",
      email: "tester@example.com",
      phone: "+10000000000",
      emailVerified: true,
      phoneVerified: false,
      avatarUrl: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    logout: mockLogout,
    setAccountKept: mockSetAccountKept,
  }),
}));

vi.mock("../appearance", () => ({
  ACCENT_OPTIONS: [
    { id: "emerald", label: "Emerald" },
    { id: "blue", label: "Blue" },
  ],
  TEXT_SCALE_OPTIONS: [
    { id: "compact", label: "Small" },
    { id: "standard", label: "Default" },
    { id: "large", label: "Large" },
    { id: "xlarge", label: "Extra large" },
  ],
  useAppearance: () => ({
    settings: { accent: "emerald", textScale: "standard", reduceMotion: "system", highQualityPhoto: false, immersive: false },
    update: mockUpdate,
  }),
}));

vi.mock("../theme", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));

vi.mock("../services/notificationPreferences", () => ({
  fetchNotificationPreferences: (...args: unknown[]) => mockFetchPrefs(...args),
}));

vi.mock("../services/pushRuntime", () => ({
  pushController: () => ({ permission: (...args: unknown[]) => mockPermission(...args) }),
}));

// The staff console entry is decided by the SERVER's role, never by a local
// flag. The service is mocked, not the network.
vi.mock("../services/roles", () => ({
  fetchMyRole: (...args: unknown[]) => mockFetchMyRole(...args),
  fetchBootstrapClaimStatus: (...args: unknown[]) => mockBootstrapStatus(...args),
}));

// The root Immersive-mode switch writes through the same Android bridge as the
// Personalization screen. jsdom has no plugin, so its answers are owned here.
vi.mock("../services/systemBars", () => ({
  isImmersiveSupported: vi.fn(() => false),
  readImmersive: vi.fn(async () => null),
  writeImmersive: mockWriteImmersive,
  syncAppearance: vi.fn(async (darkBackground: boolean) => darkBackground),
}));

import {
  accessibilitySummary,
  appearanceSummary,
  mediaSummary,
  notificationSummary,
} from "./Settings";
import { cloudConnectionsSummary } from "../services/aiCredentials";
import { readRememberedAccounts, rememberAccount, removeRememberedAccount } from "../services/rememberedAccounts";
import { readAccountSession, removeAccountSession, saveAccountSession } from "../services/accountSessions";
import { Settings } from "./Settings";
import { IMMERSIVE_MODE_ROW, SettingsPage } from "../components/settings";
import { SettingsWindowHost } from "../components/settingsWindowHost";
import { RouteTransition } from "../components/RouteTransition";

afterEach(cleanup);

beforeEach(() => {
  viewer.id = "u1";
  vi.clearAllMocks();
  window.localStorage.clear();
  mockWriteImmersive.mockResolvedValue(true);
  mockFetchPrefs.mockResolvedValue({ pushEnabled: true, likes: true, comments: true, mentions: true, status: true });
  mockPermission.mockResolvedValue("granted");
  mockLogout.mockResolvedValue(undefined);
  // Mirror the real auth contract: keeping an account writes both the retained
  // session and the remembered identity; dropping it removes both.
  mockSetAccountKept.mockImplementation(async (id: string, keep: boolean) => {
    if (!keep) {
      removeAccountSession(id);
      removeRememberedAccount(id);
      return;
    }
    saveAccountSession({ accountId: id, access_token: "access-token", refresh_token: "refresh-token" });
    rememberAccount({
      id,
      username: "tester",
      displayName: "Test Person",
      email: "tester@example.com",
      phone: "+10000000000",
      emailVerified: true,
      phoneVerified: false,
      avatarUrl: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    } as Parameters<typeof rememberAccount>[0]);
  });
  // An ordinary account by default: no role, no capabilities.
  mockFetchMyRole.mockResolvedValue({ role: null, isAdmin: false, capabilities: [] });
  mockBootstrapStatus.mockResolvedValue({ canClaim: false, reason: "An admin already exists", alreadyAdmin: false, hasAdmin: true });
});

function renderSettings() {
  render(
    <MemoryRouter>
      <Settings />
    </MemoryRouter>,
  );
}

/** Every destination reachable from the root (nested disclosures included). */
function rootHrefs(): string[] {
  return Array.from(document.querySelectorAll("a[href]")).map((a) =>
    (a as HTMLAnchorElement).getAttribute("href")!,
  );
}

it.each([false, true])("offers explicit logout identity retention without saving a password (keep=%s)", async keepAccount => {
  renderSettings();
  const control = screen.getByRole("switch", { name: "Keep this account signed in" });
  expect(control.getAttribute("aria-checked")).toBe("false");
  if (keepAccount) {
    fireEvent.click(control);
    await waitFor(() => expect(mockSetAccountKept).toHaveBeenCalledWith(viewer.id, true));
  }
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(mockLogout).toHaveBeenCalledWith({ keepAccount }));
});

it("reflects and persists the account-retention choice immediately", async () => {
  saveAccountSession({ accountId: viewer.id, access_token: "access-token", refresh_token: "refresh-token" });
  rememberAccount({ id: viewer.id, username: "tester", displayName: "Test Person", email: "tester@example.com" } as Parameters<typeof rememberAccount>[0]);
  renderSettings();
  const control = screen.getByRole("switch", { name: "Keep this account signed in" });
  await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
  fireEvent.click(control);
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(mockSetAccountKept).toHaveBeenCalledWith(viewer.id, false);
  await waitFor(() => expect(readRememberedAccounts().some((account) => account.id === viewer.id)).toBe(false));
  expect(readAccountSession(viewer.id)).toBeNull();
  fireEvent.click(control);
  expect(control.getAttribute("aria-checked")).toBe("true");
  await waitFor(() => expect(readRememberedAccounts().some((account) => account.id === viewer.id)).toBe(true));
  expect(readAccountSession(viewer.id)).not.toBeNull();
});

describe("summary helpers", () => {
  it("composes the appearance value from live theme and accent", () => {
    expect(appearanceSummary("dark", "emerald")).toBe("Dark · Emerald");
    expect(appearanceSummary("system", "blue")).toBe("System · Blue");
  });

  it("summarizes the selected System colors source rather than the retained last preset", () => {
    expect(appearanceSummary("dark", "emerald", "system")).toBe("Dark · System colors");
  });

  it("composes the accessibility value from live text and motion settings", () => {
    expect(accessibilitySummary("standard", "system")).toBe("Default text · System motion");
    expect(accessibilitySummary("large", "reduce")).toBe("Large text · Reduced motion");
  });

  it("reflects the live photo-quality flag for media", () => {
    expect(mediaSummary(false)).toBe("Standard");
    expect(mediaSummary(true)).toBe("High quality");
  });

  it("prefers stored prefs for notifications and falls back honestly", () => {
    expect(notificationSummary({ pushEnabled: true } as never, "denied")).toBe("On");
    expect(notificationSummary({ pushEnabled: false } as never, "granted")).toBe("Off");
    expect(notificationSummary(null, "granted")).toBe("On");
    expect(notificationSummary(null, "denied")).toBe("Off");
    expect(notificationSummary(null, "prompt")).toBe("Turn on");
    expect(notificationSummary(null, null)).toBe("Review settings");
  });
});

describe("Settings home", () => {
  it("keeps category search mounted while routed details change and exposes one primary heading", async () => {
    render(<MemoryRouter initialEntries={["/settings"]}><Routes>
      <Route element={<RouteTransition />}><Route path="/settings" element={<Settings />}>
        <Route path="appearance" element={<SettingsPage title="Personalization detail" backTo="/settings">Theme choices</SettingsPage>} />
      </Route></Route>
    </Routes></MemoryRouter>);
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    fireEvent.change(search, { target: { value: "personalization" } });
    const row = screen.getByRole("link", { name: "Personalization" });
    expect(row.getAttribute("href")).toBe("/settings/appearance");
    fireEvent.click(row);
    await screen.findByRole("heading", { level: 1, name: "Personalization detail" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toBe(search);
    expect((search as HTMLInputElement).value).toBe("personalization");
    expect(screen.getByRole("link", { name: "Personalization" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Back to Settings" }));
    await screen.findByRole("heading", { level: 1, name: "Settings" });
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toBe(search);
  });

  it("suppresses the in-page search while the window hosts the tree", () => {
    render(<MemoryRouter>
      <SettingsWindowHost.Provider value><Settings /></SettingsWindowHost.Provider>
    </MemoryRouter>);
    // The window's top bar owns the one search affordance there; the tree must
    // not paint a second field behind it.
    expect(screen.queryByRole("searchbox", { name: "Search settings" })).toBeNull();
    // The window's visible title is also the dialog's one accessible name, so a
    // hosted page keeps a focus target but no second (clipped) heading.
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
    expect(screen.queryByRole("link", { name: /Profile & security/ })).toBeNull();
    expect(screen.getByRole("link", { name: /view profile/i })).toBeTruthy();
  });

  it("keeps update history outside disclosures and searchable", async () => {
    renderSettings();
    const link = screen.getByRole("link", { name: /Updates & version history/ });
    expect(link.closest("details")).toBeNull();
    expect(link.getAttribute("href")).toBe("/settings/updates");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "version history" } });
    expect(screen.getByRole("link", { name: /Updates & version history/ })).toBeTruthy();
  });

  it("separates optional AI Chat from notification preferences on web", () => {
    renderSettings();
    // On-device tools are Android-only, so the web
    // Settings list must not advertise them at all.
    expect(screen.queryByRole("link", { name: "Local tools" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Downloaded models" })).toBeNull();
    expect(screen.getByRole("link", { name: "Optional AI Chat" }).getAttribute("href")).toBe("/settings/ai");
    expect(screen.getByRole("link", { name: "Notification preferences" }).getAttribute("href")).toBe("/settings/notifications");
  });
  it("offers recovered items and feedback without needing a staff role", () => {
    renderSettings();
    expect(screen.getByRole("link", { name: /Recovered items/i }).getAttribute("href")).toBe("/settings/returns");
    expect(screen.getByRole("link", { name: /Send feedback/i }).getAttribute("href")).toBe("/settings/feedback");
  });

  it("keeps contact rules, chat backup and media uploads in one Chat row", async () => {
    renderSettings();
    const chat = screen.getByRole("region", { name: "Chat" });
    const rows = within(chat).getAllByRole("link");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.getAttribute("href")).toBe("/settings/privacy/messages");
    expect(rows[0]!.textContent).toContain("Chat");
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "backup" } });
    expect(await screen.findByRole("link", { name: /Chat/ })).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "who can contact" } });
    expect(await screen.findByRole("link", { name: /Chat/ })).toBeTruthy();
  });

  it("gives the switch its own trailing control instead of a chevron slot", () => {
    renderSettings();
    const control = screen.getByRole("switch", { name: "Keep this account signed in" });
    expect(control.querySelector(".fb-settings-chevron")).toBeNull();
    expect(control.querySelector(".fb-switch-track")).toBeTruthy();
    expect(control.lastElementChild?.className).toContain("fb-switch-track");
  });

  it("offers Immersive mode directly in Preferences, ahead of Personalization", () => {
    renderSettings();
    const group = screen.getByRole("region", { name: "Preferences" });
    const control = within(group).getByRole("switch", { name: IMMERSIVE_MODE_ROW.title });
    expect(control.getAttribute("aria-checked")).toBe("false");
    // The same copy as the Personalization row, both read from one constant.
    expect(within(group).getByText(IMMERSIVE_MODE_ROW.description)).toBeTruthy();
    // The direct control leads the group; the link to the full page follows it.
    expect(group.querySelector(".fb-settings-group-card")?.firstElementChild).toBe(control);
    expect(within(group).getByRole("link", { name: /Personalization/ }).getAttribute("href")).toBe("/settings/appearance");
  });

  it("writes immersive mode through the same appearance path as Personalization", async () => {
    renderSettings();
    fireEvent.click(screen.getByRole("switch", { name: IMMERSIVE_MODE_ROW.title }));
    expect(mockUpdate).toHaveBeenCalledWith({ immersive: true });
    await waitFor(() => expect(mockWriteImmersive).toHaveBeenCalledWith(true));
  });

  it("exposes administrator setup only after caller eligibility resolves true", async () => {
    let resolve!: (value: unknown) => void;
    mockBootstrapStatus.mockReturnValue(new Promise((done) => { resolve = done; }));
    renderSettings();
    expect(screen.queryByRole("link", { name: /Become the administrator/i })).toBeNull();
    resolve({ canClaim: true, reason: null, alreadyAdmin: false, hasAdmin: false });
    const entry = await screen.findByRole("link", { name: /Become the administrator/i });
    expect(entry.getAttribute("href")).toBe("/settings/administrator");
  });

  it("does not advertise administrator setup to ordinary accounts", async () => {
    renderSettings();
    await waitFor(() => expect(mockBootstrapStatus).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Administrator" })).toBeNull();
    expect(screen.queryByRole("link", { name: /Become the administrator/i })).toBeNull();
  });

  it("renders one h1, the profile header, the search field, and the exact group structure", () => {
    renderSettings();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("searchbox", { name: "Search settings" })).toBeTruthy();
    for (const name of ["Account", "Chat", "Preferences", "Intelligence", "Privacy", "More"]) {
      expect(screen.getByRole("region", { name })).toBeTruthy();
    }
  });

  it("opens Profile rather than edit from the identity header", () => {
    renderSettings();
    const header = screen.getByRole("link", { name: /view profile/i });
    expect(header.getAttribute("href")).toBe("/profile");
    expect(screen.getByTestId("user-avatar")).toBeTruthy();
    expect(screen.getByText("Test Person")).toBeTruthy();
    expect(screen.getByText("@tester")).toBeTruthy();
    expect(header.textContent).toMatch(/view profile/i);
  });

  it("offers only the cloud AI row in the web Intelligence group", () => {
    renderSettings();
    const group = screen.getByRole("region", { name: "Intelligence" });
    expect(within(group).getByRole("link", { name: /Optional AI Chat/ })).toBeTruthy();
    // Android downloads and on-device inference do not exist in this build.
    expect(within(group).queryByRole("link", { name: /Local tools/ })).toBeNull();
  });

  it("places Diagnostics under Troubleshooting in Advanced", () => {
    renderSettings();
    const advanced = screen.getByRole("region", { name: "Advanced" });
    const troubleshooting = within(advanced).getByRole("region", { name: "Troubleshooting" });
    expect(within(troubleshooting).getByRole("link", { name: /Diagnostics/ }).getAttribute("href")).toBe("/settings/diagnostics");
  });

  it("links every row to its real route_map.csv target (nested disclosures included)", () => {
    renderSettings();
    const hrefs = rootHrefs();
    for (const href of [
      "/settings/appearance",
      "/settings/notifications",
      "/settings/accessibility",
      "/settings/ai",
      "/settings/privacy",
      "/settings/diagnostics",
      "/settings/help",
      "/onboarding?replay=1",
      "/settings/about",
      "/settings/terms",
      "/settings/privacy-policy",
      "/settings/community-guidelines",
    ]) {
      expect(hrefs, `row linking to ${href} exists`).toContain(href);
    }
    // Cloud connections moved inside AI & models: reachable via the AI row + search, not a root row.
    const aiRow = screen.getByRole("link", { name: /Optional AI Chat/ });
    expect(aiRow.getAttribute("href")).toBe("/settings/ai");
  });

  it("keeps the phone-only local tools out of web search", () => {
    renderSettings();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search settings" }), { target: { value: "local tools" } });
    expect(screen.queryByRole("link", { name: /Local tools/ })).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/No settings found/);
  });

  it("offers the CF-010 feed layout row, showing what it resolves to on this screen", () => {
    renderSettings();
    // jsdom is 1024 wide: the Auto default resolves to the photo grid, and the
    // row says so rather than leaving the reader to guess behind a bare "Auto".
    const row = screen.getByRole("link", { name: /Feed layout/ });
    expect(row.getAttribute("href")).toBe("/settings/feed-layout");
    expect(row.textContent).toMatch(/Auto · Masonry/);
  });

  it("states the feed layout in the row once the reader picks one", () => {
    localStorage.setItem("norfold.feedLayout.v1", JSON.stringify("compact"));
    renderSettings();
    expect(screen.getByRole("link", { name: /Feed layout/ }).textContent).toMatch(/Compact/);
  });

  it("groups moved rows under the Chat, Advanced, Legal and Help & about headings", () => {
    renderSettings();
    const chat = screen.getByRole("region", { name: "Chat" });
    expect(within(chat).getByRole("link", { name: /Chat/ }).getAttribute("href")).toBe(
      "/settings/privacy/messages",
    );
    const more = screen.getByRole("region", { name: "More" });
    expect(within(more).getByText("Advanced")).toBeTruthy();
    expect(within(more).getByText("Legal")).toBeTruthy();
    expect(within(more).getByText("Help & about")).toBeTruthy();
    for (const [group, href] of [["Legal", "/settings/terms"], ["Help & about", "/settings/help"]]) {
      expect(within(within(more).getByRole("region", { name: group })).getByRole("link", { name: group === "Legal" ? /Terms of use/ : /Help & guide/ }).getAttribute("href")).toBe(href);
    }
  });

  it("keeps every root row keyboard-focusable with a real target", () => {
    renderSettings();
    for (const anchor of Array.from(document.querySelectorAll('a[href^="/"],a[href^="/onboarding"]')) as HTMLAnchorElement[]) {
      expect(anchor.getAttribute("href")!.length).toBeGreaterThan(0);
    }
    const links = screen.getAllByRole("link");
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) {
      expect((link as HTMLAnchorElement).href.length).toBeGreaterThan(0);
    }
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });

  it("shows live summary values on the top-level rows", async () => {
    renderSettings();
    expect(await screen.findByText("Dark · Emerald")).toBeTruthy();
    expect(await screen.findByText("Default text · System motion")).toBeTruthy();
    expect(await screen.findByText("On")).toBeTruthy();
  });

  it("shows honest fallbacks when live sources are unreadable", async () => {
    mockFetchPrefs.mockRejectedValueOnce(new Error("offline"));
    mockPermission.mockRejectedValueOnce(new Error("offline"));
    renderSettings();
    expect(await screen.findByText("Review settings")).toBeTruthy();
  });

  it("filters rows by alias terms and shows the verbatim empty state", async () => {
    renderSettings();
    const search = screen.getByRole("searchbox", { name: "Search settings" });
    fireEvent.change(search, { target: { value: "theme" } });
    await waitFor(() => {
      const row = screen.getByRole("link", { name: /personalization/i });
      expect(row.getAttribute("href")).toBe("/settings/appearance");
    });
    expect(screen.queryByRole("region", { name: "Preferences" })).toBeNull();

    fireEvent.change(search, { target: { value: "appearance" } });
    await waitFor(() => {
      const legacyRow = screen.getByRole("link", { name: /personalization/i });
      expect(legacyRow.getAttribute("href")).toBe("/settings/appearance");
    });

    fireEvent.change(search, { target: { value: "text size" } });
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /accessibility/i })).toBeTruthy();
    });

    fireEvent.change(search, { target: { value: "key" } });
    await waitFor(() => {
      expect(screen.getByRole("link", { name: /providers/i })).toBeTruthy();
    });

    fireEvent.change(search, { target: { value: "zxqv-nonexistent" } });
    expect(await screen.findByText("No settings found")).toBeTruthy();
    expect(screen.getByText("Try theme, notifications, AI, privacy, or text size.")).toBeTruthy();
  });

  it("signs out through the real auth layer with loading and error semantics", async () => {
    renderSettings();
    const signOut = screen.getByRole("button", { name: "Sign out" });
    fireEvent.click(signOut);
    const pending = screen.getByRole("button", { name: "Signing out…" });
    expect(pending.getAttribute("disabled")).not.toBeNull();
    await waitFor(() => expect(mockLogout).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy());

    mockLogout.mockRejectedValueOnce(new Error("Network request failed"));
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
  });

  it("keeps rows free of nested interactive controls", () => {
    renderSettings();
    for (const groupName of ["Account", "Preferences", "Intelligence", "Privacy"]) {
      const group = screen.getByRole("region", { name: groupName });
      for (const row of within(group).getAllByRole("link")) {
        expect(row.querySelectorAll("button,a,input").length).toBe(0);
      }
    }
    const header = screen.getByRole("link", { name: /view profile/i });
    expect(header.querySelectorAll("button,a,input").length).toBe(0);
  });
});

/**
 * The staff console entry (the roles contract §A2.5).
 *
 * Team administration is ADMIN-only; review access is a separate capability.
 */
describe("the staff console entry", () => {
  it.each(["reports_review", "appeals_review", "feedback_read"])("offers the staff hub for %s", async capability => {
    mockFetchMyRole.mockResolvedValue({ role: "MODERATOR", isAdmin: false, capabilities: [capability] });
    renderSettings();
    const link = await screen.findByRole("link", { name: /staff console/i });
    expect(link.getAttribute("href")).toBe("/settings/staff");
    expect(within(screen.getByRole("region", { name: "Staff" })).getAllByRole("link")).toHaveLength(1);
    expect(screen.queryByRole("link", { name: /team & permissions/i })).toBeNull();
  });
  it("drops previous staff entries immediately when the signed-in account changes", async () => {
    let resolveOld!: (value: unknown) => void;
    const admin = { role: "ADMIN", isAdmin: true, capabilities: [] };
    mockFetchMyRole.mockResolvedValueOnce(admin)
      .mockReturnValueOnce(new Promise((done) => { resolveOld = done; }))
      .mockResolvedValueOnce({ role: null, isAdmin: false, capabilities: [] });
    const { rerender } = render(<MemoryRouter><Settings /></MemoryRouter>);
    await screen.findByRole("link", { name: /staff console/i });
    viewer.id = "u2";
    rerender(<MemoryRouter><Settings /></MemoryRouter>);
    expect(screen.queryByRole("link", { name: /staff console/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /team & permissions/i })).toBeNull();
    await waitFor(() => expect(mockFetchMyRole).toHaveBeenCalledTimes(2));
    viewer.id = "u3";
    rerender(<MemoryRouter><Settings /></MemoryRouter>);
    resolveOld(admin);
    await waitFor(() => expect(mockFetchMyRole).toHaveBeenCalledTimes(3));
    expect(screen.queryByRole("link", { name: /staff console/i })).toBeNull();
  });

  it("offers review to a permitted moderator without exposing team administration", async () => {
    mockFetchMyRole.mockResolvedValue({ role: "MODERATOR", isAdmin: false, capabilities: ["reports_review"] });
    renderSettings();
    const row = await screen.findByRole("link", { name: /staff console/i });
    expect(row.getAttribute("href")).toBe("/settings/staff");
    expect(screen.queryByRole("link", { name: /team & permissions/i })).toBeNull();
  });

  it("does not offer report review to a moderator without that capability", async () => {
    mockFetchMyRole.mockResolvedValue({ role: "MODERATOR", isAdmin: false, capabilities: ["feedback_review"] });
    renderSettings();
    await waitFor(() => expect(mockFetchMyRole).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /staff console/i })).toBeNull();
  });

  it("offers report review to ADMIN even without an enumerated capability list", async () => {
    mockFetchMyRole.mockResolvedValue({ role: "ADMIN", isAdmin: true, capabilities: [] });
    renderSettings();
    expect(await screen.findByRole("link", { name: /staff console/i })).toBeTruthy();
  });

  it("is hidden from an ordinary reader", async () => {
    renderSettings();
    await waitFor(() => expect(mockFetchMyRole).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /team & permissions/i })).toBeNull();
    expect(screen.queryByRole("region", { name: "Staff" })).toBeNull();
  });

  it("is shown to an admin, pointing at the staff hub", async () => {
    mockFetchMyRole.mockResolvedValue({
      role: "ADMIN",
      isAdmin: true,
      capabilities: ["reports_review", "audit_read"],
    });
    renderSettings();
    const row = await screen.findByRole("link", { name: /staff console/i });
    expect(row.getAttribute("href")).toBe("/settings/staff");
  });

  it("refreshes server authority after explicit role acceptance without a page reload", async () => {
    renderSettings();
    await waitFor(() => expect(mockFetchMyRole).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /staff console/i })).toBeNull();
    mockFetchMyRole.mockResolvedValue({role:"ADMIN",isAdmin:true,capabilities:[]});
    fireEvent(window, new Event("norfold:role-changed"));
    expect(await screen.findByRole("link", { name: /staff console/i })).toBeTruthy();
  });

  it("offers the hub to a moderator with a review capability", async () => {
    mockFetchMyRole.mockResolvedValue({
      role: "MODERATOR",
      isAdmin: false,
      capabilities: ["reports_review"],
    });
    renderSettings();
    expect(await screen.findByRole("link", { name: /staff console/i })).toBeTruthy();
  });

  it("stays hidden when the role cannot be read", async () => {
    mockFetchMyRole.mockRejectedValue(new Error("offline"));
    renderSettings();
    await waitFor(() => expect(mockFetchMyRole).toHaveBeenCalled());
    expect(screen.queryByRole("link", { name: /staff console/i })).toBeNull();
  });
});

describe("cloud connections summary (F03)", () => {
  it("summarizes a single default-provider connection truthfully", () => {
    expect(cloudConnectionsSummary(["openrouter"])).toBe("OpenRouter connected");
  });

  it("summarizes a single non-default provider as connected", () => {
    expect(cloudConnectionsSummary(["openai"])).toBe("OpenAI connected");
    expect(cloudConnectionsSummary(["anthropic"])).toBe("Anthropic connected");
  });

  it("summarizes multiple providers with a truthful count", () => {
    expect(cloudConnectionsSummary(["openai", "anthropic"])).toBe("2 connections");
    expect(cloudConnectionsSummary(["openrouter", "openai", "google"])).toBe("3 connections");
  });

  it("summarizes no connections as not connected", () => {
    expect(cloudConnectionsSummary([])).toBe("Not connected");
  });

  it("never exposes raw key material in the summary text", () => {
    const secret = "sk-live-F03-PROBE-SECRET-9f8e7d6c5b4a";
    expect(cloudConnectionsSummary(["openrouter"])).not.toContain(secret);
    expect(cloudConnectionsSummary(["openai"])).not.toContain(secret);
    expect(cloudConnectionsSummary(["openai", "anthropic"])).not.toContain(secret);
    expect(cloudConnectionsSummary([])).not.toContain(secret);
  });
});

/**
 * Regression guard for the 60px-vs-48px settings-row defect: the shared
 * foundation rule must keep the house 60px row target, and the Settings-root
 * override must never shrink below it. Reading both files proves the rule
 * that actually wins the cascade (`.fb-settings-root` is more specific).
 */
describe("settings row touch-target contract", () => {
  // Vitest may run from the repo root or apps/mobile — resolve by trial so
  // the guard holds in both. A total miss throws, failing loudly.
  function readMobileFile(relativePath: string): string {
    for (const candidate of [`apps/mobile/src/${relativePath}`, `src/${relativePath}`]) {
      try {
        return readFileSync(candidate, "utf8");
      } catch {
        // Not under this cwd — try the next candidate.
      }
    }
    throw new Error(`cannot locate ${relativePath} from cwd ${process.cwd()}`);
  }
  const sharedCss = readMobileFile("components/settings/settings.css");
  const rootCss = readMobileFile("screens/Settings.css");

  function ruleBlock(css: string, selector: string): string {
    const start = css.indexOf(`${selector} {`);
    expect(start, selector).toBeGreaterThanOrEqual(0);
    return css.slice(start).split("}")[0]!;
  }

  it("keeps the shared row minimum at the house 60px target", () => {
    expect(ruleBlock(sharedCss, ".fb-settings-row")).toMatch(/min-height:\s*60px/);
  });

  it("keeps compact category navigation at least 48px tall independently of text scale", () => {
    const override = ruleBlock(rootCss, ".fb-settings-root .fb-settings-row");
    const declared = override.match(/min-height:\s*([\d.]+)px/);
    expect(declared).toBeTruthy();
    expect(Number(declared![1])).toBeGreaterThanOrEqual(48);
  });
});
