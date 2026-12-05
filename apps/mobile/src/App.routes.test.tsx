// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Outlet } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  user: null as {
    id: string;
    username: string;
    email: string;
    phone: string;
    emailVerified: boolean;
    phoneVerified: boolean;
    avatarUrl: string | null;
    createdAt: string;
  } | null,
  booting: false,
  bootError: null as string | null,
  retryBoot: vi.fn(),
  needsProfile: null as import("./services/auth/googleSignIn").GoogleProfileSeed | null,
  hasPassword: null as boolean | null,
  needsPasswordSetup: false,
  passwordSetupSettled: true,
  saveRequiredPassword: vi.fn(),
  confirmRequiredPassword: vi.fn(),
  dismissPasswordSetup: vi.fn(),
  refreshPasswordPresence: vi.fn(),
  logout: vi.fn(),
}));
const native = vi.hoisted(() => ({ back: null as (() => void) | null, platform: true }));
const editorPosts = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));
vi.mock("./services/posts", async (original) => ({
  ...await original<typeof import("./services/posts")>(),
  fetchPost: editorPosts.load,
  updatePost: editorPosts.save,
}));
vi.mock("./auth", () => ({
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useAuth: () => ({ ...auth }),
}));
vi.mock("@capacitor/core", () => {
  // The editor subscribes to `NorfoldIme`: only the app shell can read IME
  // insets, so this JS double answers "unknown" and leaves the keyboard
  // decision to the geometry fallback. Every other plugin keeps the generic
  // double these route tests already relied on.
  const norfoldIme = {
    getImeState: async () => ({ known: false, visible: false }),
    addListener: async () => ({ remove: async () => {} }),
  };
  return {
    Capacitor: { isNativePlatform: () => native.platform, getPlatform: () => native.platform ? "android" : "web" },
    registerPlugin: (name: string) =>
      name === "NorfoldIme"
        ? norfoldIme
        : { getColors: async () => ({ supported: false }), addListener: async () => ({ remove: async () => {} }) },
  };
});
vi.mock("@capacitor/app", () => ({
  App: {
    getLaunchUrl: async () => undefined,
    addListener: (event: string, listener: () => void) => {
      if (event !== "backButton") return Promise.resolve({ remove: () => {} });
      native.back = listener;
      return Promise.resolve({ remove: () => { native.back = null; } });
    },
  },
}));
vi.mock("./screens/CompleteProfile", () => ({ CompleteProfileRoute: () => <p>CompleteProfile screen</p> }));
vi.mock("./screens/AuthGateway", () => ({
  AuthGateway: ({ initialMode = "email", initialEmail = "" }: { initialMode?: string; initialEmail?: string }) => (
    <><p>Gateway:{initialMode}</p><output data-testid="prefill">{initialEmail}</output></>
  ),
}));
const marker = vi.hoisted(() => (name: string) => () => <p>{name} screen</p>);
vi.mock("./screens/Verify", () => ({ Verify: () => <p>Verify screen</p> }));
vi.mock("./screens/ForgotPassword", () => ({ ForgotPassword: () => <p>ForgotPassword screen</p> }));
vi.mock("./screens/Recovery", () => ({ Recovery: () => <p>Recovery screen</p> }));
vi.mock("./screens/Home", () => ({ Home: () => <><p>Home screen</p><input aria-label="Feed draft" defaultValue="" /></> }));
vi.mock("./screens/SearchScreen", () => ({ SearchScreen: () => <p>Search screen</p> }));
vi.mock("./screens/CreateReport", () => ({ CreateReport: () => <p>CreateReport screen</p> }));
vi.mock("./screens/PostDetail", () => ({ PostDetail: () => <p>PostDetail screen</p> }));
vi.mock("./screens/Profile", () => ({ Profile: () => <p>Profile screen</p> }));
vi.mock("./screens/ProfileEdit", () => ({ ProfileEdit: () => <p>ProfileEdit screen</p> }));
vi.mock("./screens/About", () => ({ About: () => <p>About screen</p> }));
vi.mock("./screens/MyPosts", () => ({ MyPosts: () => <p>MyPosts screen</p> }));
vi.mock("./screens/Help", () => ({ Help: () => <p>Help screen</p> }));
vi.mock("./screens/AiConnection", () => ({ AiConnection: () => <p>AiConnection screen</p> }));
vi.mock("./screens/LocalIntelligence", () => ({ LocalIntelligence: () => <p>LocalIntelligence screen</p> }));
vi.mock("./screens/DownloadedModels", () => ({ DownloadedModels: () => <p>DownloadedModels screen</p> }));
vi.mock("./screens/Notifications", () => ({ Notifications: () => <p>Notifications screen</p> }));
vi.mock("./screens/SharedReport", () => ({ SharedReport: () => <p>SharedReport screen</p> }));
// Settings is the route-backed split view: its detail routes render inside
// it, so the stand-in must keep the outlet like the real screen does.
// The visual fixtures share this module for their row summaries, so the
// stand-in keeps the real exports and only swaps the screen component.
vi.mock("./screens/Settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./screens/Settings")>();
  return {
    ...actual,
    Settings: () => <><p>Settings screen</p><Outlet /></>,
  };
});
vi.mock("./screens/AdminBootstrap", () => ({ AdminBootstrap: marker("AdminBootstrap") }));
vi.mock("./screens/BlockedUsers", () => ({ BlockedUsers: marker("BlockedUsers") }));
vi.mock("./screens/SafetyReports", () => ({ SafetyReports: marker("SafetyReports") }));
vi.mock("./screens/FeedbackForm", () => ({ FeedbackForm: marker("FeedbackForm") }));
vi.mock("./screens/Returns", () => ({ Returns: marker("Returns") }));
vi.mock("./screens/AccountSettings", () => ({ AccountSettings: marker("AccountSettings") }));
vi.mock("./screens/AppearanceSettings", () => ({ AppearanceSettings: marker("AppearanceSettings") }));
vi.mock("./screens/AccessibilitySettings", () => ({ AccessibilitySettings: marker("AccessibilitySettings") }));
vi.mock("./screens/FeedLayoutSettings", () => ({ FeedLayoutSettings: marker("FeedLayoutSettings") }));
vi.mock("./screens/MediaSettings", () => ({ MediaSettings: marker("MediaSettings") }));
vi.mock("./screens/NotificationPreferences", () => ({ NotificationPreferences: marker("NotificationPreferences") }));
vi.mock("./screens/PrivacySettings", () => ({ PrivacySettings: marker("PrivacySettings") }));
vi.mock("./screens/AiSettings", () => ({ AiSettings: marker("AiSettings") }));
vi.mock("./screens/HelpGuide", () => ({ HelpGuide: marker("HelpGuide") }));
vi.mock("./screens/Diagnostics", () => ({ Diagnostics: marker("Diagnostics") }));

import { ONBOARDING_STORAGE_KEY, ONBOARDING_VERSION } from "./services/onboarding";
import { App, createAppRouter } from "./App";
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE } from "./appearance";
import { readRememberedAccounts, rememberAccount } from "./services/rememberedAccounts";
import { peekAuthReturnTo, rememberAuthReturnTo } from "./utils/authReturnTo";
let router: ReturnType<typeof createAppRouter> | undefined;

const origin = "https://findbackapp.social";
const postId = "5b6f7c8d-1234-4abc-8def-123456789012";

function renderAt(path: string) {
  router?.dispose();
  window.history.replaceState(null, "", path);
  router = createAppRouter();
  return render(<App router={router} />);
}

function returningGuest() {
  auth.user = null;
  localStorage.setItem(ONBOARDING_STORAGE_KEY, String(ONBOARDING_VERSION));
}

function signedIn() {
  // A complete PublicUser: the shell and guards must never rely on a
  // partial fixture, and a crash from a missing field must fail loudly.
  auth.user = {
    id: "u1",
    username: "route-tester",
    email: "routes@test.example",
    phone: "+15550001111",
    emailVerified: true,
    phoneVerified: false,
    avatarUrl: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/**
 * The settings window takes its accessible name from its one visible title, and
 * that title follows the pane: the section page reports its own name, so the
 * root says "Settings" while a section says e.g. "Chat". Querying by the
 * expected name AND proving the aria-labelledby ↔ title link keeps the chrome
 * and the dialog from drifting apart when a pane is renamed again.
 */
async function findSettingsWindowNamed(expected: string) {
  const dialog = await screen.findByRole("dialog", { name: expected });
  const titles = document.querySelectorAll<HTMLElement>(".fb-settings-window-title");
  expect(titles, "one visible window title").toHaveLength(1);
  expect(titles[0]!.textContent?.trim()).toBe(expected);
  expect(dialog.getAttribute("aria-labelledby")).toBe(titles[0]!.id);
  return dialog;
}

it.each(["/connections", "/connections/00000000-0000-4000-8000-000000000003"])("canonicalizes the authenticated legacy Chats route %s", async path => {
  signedIn();renderAt(path+"?from=push");
  await waitFor(()=>expect(router?.state.location.pathname).toBe(path.replace("connections","chats")));
  expect(router?.state.location.search).toBe("?from=push");
});

// An error boundary also renders text: asserting "body has text" would pass
// a crashed route. The afterEach guard proves the crash screen is absent on
// every route, so the per-route marker assertions stay meaningful.

const unexpectedErrors: unknown[][] = [];
let consoleErrorSpy: ReturnType<typeof vi.spyOn> | null = null;

beforeEach(() => {
  vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", origin);
  auth.user = null;
  auth.booting = false;
  auth.bootError = null;
  auth.needsProfile = null;
  auth.hasPassword = null;
  auth.needsPasswordSetup = false;
  auth.passwordSetupSettled = true;
  auth.saveRequiredPassword.mockReset();
  auth.confirmRequiredPassword.mockReset();
  auth.dismissPasswordSetup.mockReset();
  auth.refreshPasswordPresence.mockReset();
  auth.logout.mockReset();
  native.platform = true;
  localStorage.clear();
  sessionStorage.clear();
  unexpectedErrors.length = 0;
  editorPosts.load.mockReset();
  editorPosts.save.mockReset();
  editorPosts.load.mockResolvedValue({
    id: "p1", userId: "u1", type: "LOST", status: "OPEN", title: "Original title",
    description: "A sufficiently long original description", category: "Electronics", eventDate: "2020-01-01",
    locationLabel: "", latitude: null, longitude: null, youtubeUrl: null, attachments: [],
  });
  consoleErrorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    unexpectedErrors.push(args);
  });
  // jsdom lacks scrollIntoView; routes that scroll on navigation must not crash.
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = function () {};
  }
});

it("blocks unsettled sessions before rendering the app", () => {
  signedIn();
  auth.passwordSetupSettled = false;
  renderAt("/");
  expect(screen.queryByText("Home screen")).toBeNull();
});

it("gates a session the server says has no password, across deep links and history navigation", async () => {
  signedIn();
  auth.needsPasswordSetup = true;
  renderAt("/settings/account");
  await screen.findByRole("heading", { name: "Create a password" });
  expect(router?.state.location.pathname).toBe("/create-password");
  await act(async () => { await router!.navigate("/posts/123"); });
  await waitFor(() => expect(router?.state.location.pathname).toBe("/create-password"));
  await act(async () => { await router!.navigate(-1); });
  await waitFor(() => expect(router?.state.location.pathname).toBe("/create-password"));
  expect(screen.queryByText("PostDetail screen")).toBeNull();
});

it("defers the password gate while a Google profile is still incomplete", async () => {
  signedIn();
  rememberAccount(auth.user!);
  auth.user = null;
  auth.needsProfile = { accountId: "u1", email: "route@test.example", name: null, avatarUrl: null, suggestedUsername: "route_user" };
  auth.needsPasswordSetup = true;
  renderAt("/");
  expect(await screen.findByText("CompleteProfile screen")).toBeTruthy();
  expect(router?.state.location.pathname).toBe("/complete-profile");
  expect(screen.queryByRole("heading", { name: "Create a password" })).toBeNull();
});

it("does not redirect-loop when a saved password cannot be confirmed", async () => {
  signedIn();
  auth.needsPasswordSetup = true;
  auth.saveRequiredPassword.mockResolvedValue({ confirmed: false });
  auth.confirmRequiredPassword.mockResolvedValue(false);
  const view = renderAt("/");
  await screen.findByRole("heading", { name: "Create a password" });
  fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password123" } });
  fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "password123" } });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  await screen.findByText("Your password was saved. We couldn't verify it yet.");
  expect(auth.saveRequiredPassword).toHaveBeenCalledWith("password123");
  view.rerender(<App router={router!} />);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(auth.confirmRequiredPassword).toHaveBeenCalledTimes(1));
  expect(auth.saveRequiredPassword).toHaveBeenCalledTimes(1);
  expect(router?.state.location.pathname).toBe("/create-password");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
});

it("continues into the app once the server confirms the password was saved", async () => {
  signedIn();
  auth.needsPasswordSetup = true;
  auth.saveRequiredPassword.mockResolvedValue({ confirmed: true });
  const view = renderAt("/");
  await screen.findByRole("heading", { name: "Create a password" });
  fireEvent.change(screen.getByLabelText("New password"), { target: { value: "password123" } });
  fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "password123" } });
  fireEvent.click(screen.getByRole("button", { name: "Save password" }));
  await waitFor(() => expect(auth.saveRequiredPassword).toHaveBeenCalledWith("password123"));
  auth.needsPasswordSetup = false;
  view.rerender(<App router={router!} />);
  await screen.findByText("Home screen");
});

afterEach(() => {
  try {
    // A crashed route renders the boundary instead of the screen: every
    // route test must prove the crash screen is absent (text assertions
    // alone would pass on the boundary's own copy).
    expect(screen.queryByText("Something went wrong")).toBeNull();
    const suspicious = unexpectedErrors.filter((args) => {
      const text = args.map(String).join(" ");
      // jsdom capability noise, not app crashes (e.g. navigation stubs).
      return !/not implemented|jsdom|Warning: .*act\b/i.test(text);
    });
    expect(suspicious, `unexpected console.error on this route: ${JSON.stringify(suspicious).slice(0, 800)}`).toEqual([]);
  } finally {
    cleanup();
    router?.dispose();
    vi.unstubAllEnvs();
    native.back = null;
    window.history.replaceState(null, "", "/");
    consoleErrorSpy?.mockRestore();
    consoleErrorSpy = null;
    vi.restoreAllMocks();
  }
});

describe("consumer route map", () => {
  it.each([["/privacy", "Privacy policy"], ["/terms", "Terms of use"], ["/community-guidelines", "Community guidelines"]])("serves direct legal path %s without rewriting the address", (path, title) => {
    window.history.replaceState(null, "", `${path}?from=footer`);
    router = createAppRouter();
    render(<App router={router} />);
    expect(screen.getByRole("heading", { level: 1, name: title })).toBeTruthy();
    expect(window.location.pathname).toBe(path);
    expect(window.location.search).toBe("?from=footer");
  });
  it("serves the public account deletion request page without auth", () => {
    renderAt("/delete-account");
    expect(screen.getByRole("heading", { level: 1, name: "Delete your account" })).toBeTruthy();
    // The form exists before any session: the email field and its submit button
    // are the proof this is a usable route, not a sign-in redirect.
    expect(screen.getByLabelText("Email address on the account")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Send deletion request" })).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(router?.state.location.pathname).toBe("/delete-account");
  });
  it.each([false, true])("opens the public root with approved onboarding (native=%s)", platform => {
    native.platform = platform;
    renderAt("/");
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
    expect(screen.queryByText("Report it. Match it. Return it.")).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/");
    fireEvent.click(screen.getAllByRole("button", { name: "Sign in or create account" })[0]!);
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/auth");
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe(String(ONBOARDING_VERSION));
  });

  it("keeps a returning signed-out Web visitor on the public root", () => {
    native.platform = false;
    returningGuest();
    renderAt("/");
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/");
  });

  it("waits for Web session restoration and retains boot error retry", () => {
    native.platform = false;
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    auth.booting = true;
    renderAt("/");
    expect(screen.queryByRole("heading", { name: "Lost or found something?" })).toBeNull();
    expect(screen.queryByText("Gateway:email")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Welcome back" })).toBeNull();
    expect(router?.state.location.pathname).toBe("/");
    cleanup();
    auth.booting = false;
    auth.bootError = "unreachable";
    // An earlier protected visit is still waiting; a boot failure neither
    // consumes it nor invents a settled guest, and Retry is the real escape.
    rememberAuthReturnTo("/saved");
    renderAt("/");
    expect(screen.getByRole("button", { name: /retry/i })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Lost or found something?" })).toBeNull();
    expect(peekAuthReturnTo()).toBe("/saved");
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(auth.retryBoot).toHaveBeenCalled();
    expect(peekAuthReturnTo()).toBe("/saved");
    expect(router?.state.location.pathname).toBe("/");
  });

  it("restores an authenticated Web user to Home", () => {
    native.platform = false;
    signedIn();
    rememberAccount(auth.user!);
    renderAt("/");
    expect(screen.getByText("Home screen")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Lost or found something?" })).toBeNull();
  });

  it.each(["/", "/onboarding"])("resumes an incomplete profile from %s before onboarding or pending links", route => {
    native.platform = false;
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    auth.needsProfile = { accountId: "u1", email: "route@test.example", name: null, avatarUrl: null, suggestedUsername: "route_user" };
    sessionStorage.setItem("norfold.pendingReportLink", JSON.stringify({ url: `${origin}/r/${postId}`, expiresAt: Date.now() + 60_000 }));
    renderAt(route);
    expect(screen.getByText("CompleteProfile screen")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/complete-profile");
    expect(sessionStorage.getItem("norfold.pendingReportLink")).toContain(postId);
  });

  it("keeps a fresh Web guest's pending report intact and bypasses onboarding to unified auth", () => {
    native.platform = false;
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    sessionStorage.setItem("norfold.pendingReportLink", JSON.stringify({ url: `${origin}/r/${postId}`, expiresAt: Date.now() + 60_000 }));
    renderAt("/");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/auth");
    expect(sessionStorage.getItem("norfold.pendingReportLink")).toContain(postId);
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBeNull();
  });

  it("offers remembered identities only as normal sign-in prefill, never a session", () => {
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    renderAt("/");
    expect(screen.getByRole("heading", { name: "Welcome back" })).toBeTruthy();
    expect(screen.queryByText("Home screen")).toBeNull();
    expect(screen.queryByText("routes@test.example")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue as route-tester, @route-tester" }));
    expect(screen.getByText("Gateway:signin")).toBeTruthy();
    expect(screen.getByTestId("prefill").textContent).toBe("routes@test.example");
    expect(auth.user).toBeNull();
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBeNull();
  });

  it("uses another account without remembered email prefill", () => {
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    renderAt("/");
    fireEvent.click(screen.getByRole("button", { name: "Use another account" }));
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    expect(screen.getByTestId("prefill").textContent).toBe("");
    expect(readRememberedAccounts()).toHaveLength(1);
  });

  it("removes metadata and keeps a usable empty chooser with focused escape", () => {
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    renderAt("/");
    fireEvent.click(screen.getByRole("button", { name: "Remove route-tester, @route-tester from this device" }));
    expect(readRememberedAccounts()).toEqual([]);
    expect(screen.getByText("No accounts saved on this device.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Use another account" })).toBe(document.activeElement);
  });

  it("explicit Back shows the public site without forgetting identities or looping", () => {
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    renderAt("/");
    fireEvent.click(screen.getByRole("link", { name: "Back to Norfold" }));
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
    expect(readRememberedAccounts()).toHaveLength(1);
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBeNull();
  });

  it("distinguishes accounts with the same display name in Continue and Remove controls", () => {
    signedIn(); const account = auth.user!;
    rememberAccount({ ...account, displayName: "Same Name" });
    rememberAccount({ ...account, id: "second", username: "second_person", email: "second@test.example", displayName: "Same Name" });
    auth.user = null; renderAt("/");
    expect(screen.getByRole("button", { name: "Continue as Same Name, @route-tester" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Continue as Same Name, @second_person" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Same Name, @route-tester from this device" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Same Name, @second_person from this device" })).toBeTruthy();
  });

  it("keeps the exact background mounted under a contextual report and returns on Close", async () => {
    signedIn();
    renderAt("/");
    const home = await screen.findByText("Home screen");
    fireEvent.change(screen.getByLabelText("Feed draft"), { target: { value: "Keep my context" } });
    const background = router!.state.location;
    await act(async () => { await router!.navigate("/posts/p1#detail-comments", {
      state: { postBackground: { location: background, viewerId: "u1" } },
    }); });
    const dialog = await screen.findByRole("dialog", { name: "Report" });
    expect(dialog.textContent).toContain("PostDetail screen");
    expect(screen.getByText("Home screen")).toBe(home);
    expect((screen.getByLabelText("Feed draft") as HTMLInputElement).value).toBe("Keep my context");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(window.location.pathname).toBe("/"));
    // Browser history updates before React commits the corresponding route tree.
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Report" })).toBeNull());
    expect(screen.getByText("Home screen")).toBe(home);
    expect((screen.getByLabelText("Feed draft") as HTMLInputElement).value).toBe("Keep my context");
  });

  it("closes contextual report on history Back without remounting the feed", async () => {
    signedIn();
    renderAt("/");
    const home = await screen.findByText("Home screen");
    await act(async () => { await router!.navigate("/posts/p1", {
      state: { postBackground: { location: router!.state.location, viewerId: "u1" } },
    }); });
    expect(await screen.findByRole("dialog", { name: "Report" })).toBeTruthy();
    await act(async () => { await router!.navigate(-1); });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Report" })).toBeNull());
    expect(screen.getByText("Home screen")).toBe(home);
  });

  it("opens the floating viewer for a report link that carries no background state", async () => {
    signedIn();
    renderAt("/notifications");
    expect(await screen.findByText("Notifications screen")).toBeTruthy();
    await act(async () => { await router!.navigate("/posts/p1#detail-activity"); });
    const dialog = await screen.findByRole("dialog", { name: "Report" });
    expect(dialog.textContent).toContain("PostDetail screen");
    // The page the entry point lived on stays mounted underneath.
    expect(screen.getByText("Notifications screen")).toBeTruthy();
  });

  it("opens a direct report link as the popup over the feed and closes back to the feed", async () => {
    signedIn();
    renderAt("/posts/p1");
    const dialog = await screen.findByRole("dialog", { name: "Report" });
    expect(dialog.textContent).toContain("PostDetail screen");
    // The feed is the page beneath a URL entry; there is no standalone page.
    expect(screen.getByText("Home screen")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Report" })).toBeNull());
    expect(window.location.pathname).toBe("/");
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("opens a report as its own page on a phone instead of a popup over the feed", async () => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    signedIn();
    try {
      renderAt("/posts/p1");
      expect(await screen.findByText("PostDetail screen")).toBeTruthy();
      // A phone has no page beside the report: no popup, no frozen feed behind.
      expect(screen.queryByRole("dialog", { name: "Report" })).toBeNull();
      expect(screen.queryByText("Home screen")).toBeNull();
      expect(window.location.pathname).toBe("/posts/p1");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previous });
    }
  });

  it("closes a reloaded report to Home even when history retains a positive index", async () => {
    signedIn();
    window.history.replaceState({ idx: 3 }, "", "/posts/p1");
    router = createAppRouter();
    render(<App router={router} />);
    const dialog = await screen.findByRole("dialog", { name: "Report" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(window.location.pathname).toBe("/"));
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("returns a reloaded report to its validated stated origin", async () => {
    signedIn();
    const origin = { pathname: "/notifications", search: "?filter=all", hash: "#older", key: "origin", state: null };
    window.history.replaceState({ idx: 3, key: "report", usr: { postBackground: { location: origin, viewerId: "u1" } } }, "", "/posts/p1");
    router = createAppRouter();
    render(<App router={router} />);
    const dialog = await screen.findByRole("dialog", { name: "Report" });
    expect(await screen.findByText("Notifications screen")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(window.location.pathname).toBe("/notifications"));
    expect(window.location.search).toBe("?filter=all");
    expect(window.location.hash).toBe("#older");
    expect(await screen.findByText("Notifications screen")).toBeTruthy();
  });

  it("returns a replaced report to its stated origin rather than assuming history", async () => {
    signedIn();
    renderAt("/notifications");
    await screen.findByText("Notifications screen");
    const origin = router!.state.location;
    await act(async () => { await router!.navigate("/posts/p1", {
      replace: true, state: { postBackground: { location: origin, viewerId: "u1" } },
    }); });
    const dialog = await screen.findByRole("dialog", { name: "Report" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(window.location.pathname).toBe("/notifications"));
    expect(await screen.findByText("Notifications screen")).toBeTruthy();
  });

  it("never restores a different account's background under a report", async () => {
    signedIn();
    renderAt("/posts/p1");
    expect(await screen.findByRole("dialog", { name: "Report" })).toBeTruthy();
    await act(async () => { await router!.navigate("/posts/p2", {
      state: { postBackground: { location: { pathname: "/", search: "", hash: "", key: "old", state: null }, viewerId: "other-account" } },
    }); });
    const dialogs = await screen.findAllByRole("dialog", { name: "Report" });
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]!.textContent).toContain("PostDetail screen");
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("protects the actual cold Edit route on Android back, asking only once per press", async () => {
    signedIn();
    renderAt("/my/p1/edit");
    const title = await screen.findByLabelText("What did you lose?");
    fireEvent.change(title, { target: { value: "Keep this draft" } });

    // One press asks once, through the canonical dialog rather than a browser prompt.
    act(() => native.back?.());
    await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    expect(window.location.pathname).toBe("/my/p1/edit");

    // A second press is consumed by the open question, never asked twice.
    act(() => native.back?.());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(window.location.pathname).toBe("/my/p1/edit");
    expect((title as HTMLInputElement).value).toBe("Keep this draft");

    act(() => native.back?.());
    const second = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    fireEvent.click(within(second).getByRole("button", { name: "Leave without saving" }));
    // Leaving returns to the list the editor came from, once.
    await screen.findByText("MyPosts screen");
    expect(window.location.pathname).toBe("/my");
  });

  it("does not redirect a new destination when a save settles during the Edit exit animation", async () => {
    signedIn();
    let resolve!: (value: unknown) => void;
    editorPosts.save.mockReturnValue(new Promise((res) => { resolve = res; }));
    renderAt("/my/p1/edit");
    fireEvent.change(await screen.findByLabelText("What did you lose?"), { target: { value: "Pending save title" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await act(async () => { await router!.navigate("/profile"); });
    const guard = await screen.findByRole("alertdialog", { name: "Leave without saving?" });
    await act(async () => { resolve({}); });
    // The settled save must not win over the destination the user asked for.
    fireEvent.click(within(guard).getByRole("button", { name: "Leave without saving" }));
    await waitFor(() => expect(window.location.pathname).toBe("/profile"));
    expect(await screen.findByText("Profile screen")).toBeTruthy();
  });

  it("keeps a returned editor usable when Back reverses its exit animation", async () => {
    signedIn();
    renderAt("/my/p1/edit");
    fireEvent.change(await screen.findByLabelText("What did you lose?"), { target: { value: "Departing title" } });
    await act(async () => { await router!.navigate("/profile"); });
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave without saving" }));
    await act(async () => { await router!.navigate(-1); });
    expect(window.location.pathname).toBe("/my/p1/edit");
    const title = await screen.findByLabelText("What did you lose?");
    await waitFor(() => expect((title as HTMLInputElement).value).toBe("Original title"));
    fireEvent.change(title, { target: { value: "Returned title" } });
    expect((title as HTMLInputElement).value).toBe("Returned title");
  });

  it("does not ask the exiting editor to guard a subsequent destination", async () => {
    signedIn();
    renderAt("/my/p1/edit");
    fireEvent.change(await screen.findByLabelText("What did you lose?"), { target: { value: "Departing title" } });
    await act(async () => { await router!.navigate("/profile"); });
    // Asked once for the departure…
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave without saving" }));
    await act(async () => { await router!.navigate("/my"); });
    expect(window.location.pathname).toBe("/my");
    // …and never again for the destination that follows it.
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("renders first-run onboarding for a fresh guest", () => {
    renderAt("/onboarding");
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
  });

  it.each([
    ["/auth", "Gateway:email"],
    ["/signin", "Gateway:signin"],
    ["/register", "Gateway:signup"],
  ])("renders %s in the right gateway mode for a returning guest", (route, markerText) => {
    returningGuest();
    renderAt(route);
    expect(screen.getByText(markerText)).toBeTruthy();
  });

  it("opens deliberate auth without claiming onboarding completion", () => {
    renderAt("/auth");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBeNull();
  });

  it("renders the verify screen", () => {
    returningGuest();
    renderAt("/verify");
    expect(screen.getByText("Verify screen")).toBeTruthy();
  });

  it.each([
    ["/forgot", "ForgotPassword screen"],
    ["/recovery", "Recovery screen"],
  ])("renders public recovery route %s without auth", (route, markerText) => {
    renderAt(route);
    expect(screen.getByText(markerText)).toBeTruthy();
  });

  it.each([
    ["/profile", "Profile screen"],
    ["/profile/edit", "ProfileEdit screen"],
    ["/my", "MyPosts screen"],
    ["/notifications", "Notifications screen"],
    ["/search", "Search screen"],
  ])("renders signed route %s inside the shell", async (route, markerText) => {
    signedIn();
    renderAt(route);
    // The secondary screens are lazy now, so the route element arrives after its
    // chunk resolves behind the Suspense fallback.
    expect(await screen.findByText(markerText)).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });

  it("keeps one navigation frame mounted from Home to My Reports and back", async () => {
    signedIn();
    renderAt("/");
    const nav = await screen.findByRole("navigation", { name: "Primary" });
    // Home and the protected destinations now share one frame, so the bar is
    // not torn down and rebuilt on every Home <-> destination move. A replaced
    // bar is what dropped the selection indicator's continuity.
    fireEvent.click(within(nav).getByRole("link", { name: "My Reports" }));
    await waitFor(() => expect(router?.state.location.pathname).toBe("/my"));
    expect(await screen.findByText("MyPosts screen")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBe(nav);

    fireEvent.click(within(nav).getByRole("link", { name: "Home" }));
    await waitFor(() => expect(router?.state.location.pathname).toBe("/"));
    expect(await screen.findByText("Home screen")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBe(nav);
  });

  it("keeps one bottom highlight node across Home and My Reports", async () => {
    const previous = window.innerWidth;
    const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }),
    );
    signedIn();
    try {
      renderAt("/");
      const nav = await screen.findByRole("navigation", { name: "Primary" });
      const indicator = Array.from(nav.querySelector(".fb-nav-pill")!.children)
        .find((node) => node.classList.contains("fb-nav-active-bg"));
      expect(indicator).toBeTruthy();
      expect(nav.querySelectorAll(".fb-nav-active-bg")).toHaveLength(1);

      fireEvent.click(within(nav).getByRole("link", { name: "My Reports" }));
      await waitFor(() => expect(router?.state.location.pathname).toBe("/my"));
      expect(await screen.findByText("MyPosts screen")).toBeTruthy();
      const nextPill = screen.getByRole("navigation", { name: "Primary" })
        .querySelector(".fb-nav-pill")!;
      expect(
        Array.from(nextPill.children).find((node) => node.classList.contains("fb-nav-active-bg")),
      ).toBe(indicator);

      fireEvent.click(within(nav).getByRole("link", { name: "Home" }));
      await waitFor(() => expect(router?.state.location.pathname).toBe("/"));
      expect(await screen.findByText("Home screen")).toBeTruthy();
      expect(
        Array.from(
          screen.getByRole("navigation", { name: "Primary" })
            .querySelector(".fb-nav-pill")!.children,
        ).find((node) => node.classList.contains("fb-nav-active-bg")),
      ).toBe(indicator);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previous });
      if (stored === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
      else localStorage.setItem(APPEARANCE_STORAGE_KEY, stored);
    }
  });

  // Settings is a window, never a page. A retired
  // `/settings...` address is a replace-redirect to Home; the window opens the
  // exact section over it, so the old standalone page cannot resurface. The
  // window is named by its visible title, which follows the pane: the retired
  // `/settings/media` address redirects into the merged Chat privacy page, so
  // that window says "Chat" rather than its opening "Settings".
  it.each([
    ["/settings", "Settings screen", "Settings"],
    ["/settings/administrator", "AdminBootstrap screen", "Settings"],
    ["/settings/account", "AccountSettings screen", "Settings"],
    ["/settings/appearance", "AppearanceSettings screen", "Settings"],
    ["/settings/accessibility", "AccessibilitySettings screen", "Settings"],
    ["/settings/feed-layout", "FeedLayoutSettings screen", "Settings"],
    ["/settings/media", "MediaSettings screen", "Chat"],
    ["/settings/notifications", "NotificationPreferences screen", "Settings"],
    ["/settings/privacy", "PrivacySettings screen", "Settings"],
    ["/settings/privacy/blocked", "BlockedUsers screen", "Settings"],
    ["/settings/privacy/reports", "SafetyReports screen", "Settings"],
    ["/settings/feedback", "FeedbackForm screen", "Settings"],
    ["/settings/ai", "AiSettings screen", "Settings"],
    ["/settings/ai/connections", "AiConnection screen", "Settings"],
    ["/settings/ai/models", "LocalIntelligence screen", "Settings"],
    ["/settings/local-intelligence", "LocalIntelligence screen", "Settings"],
    ["/settings/local-intelligence/downloads", "DownloadedModels screen", "Settings"],
    ["/settings/help", "HelpGuide screen", "Settings"],
    ["/settings/about", "About screen", "Settings"],
    ["/settings/diagnostics", "Diagnostics screen", "Settings"],
  ])("opens retired settings address %s in the window over Home", async (route, markerText, windowTitle) => {
    signedIn();
    renderAt(route);
    await findSettingsWindowNamed(windowTitle);
    expect(screen.getByText(markerText)).toBeTruthy();
    expect(screen.getByText("Home screen")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/");
  });

  // Recovered left the settings window for its own page, beside My reports and
  // Saved. A retired `/settings/returns` address replaces straight into it
  // instead of opening the window over Home only to leave it again.
  it.each(["/recovered", "/settings/returns"])("renders recovered items at %s as a page", async (route) => {
    signedIn();
    renderAt(route);
    expect(await screen.findByText("Returns screen")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/recovered");
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    // No settings window opened over Home: this is a page swap.
    expect(screen.queryByText("Home screen")).toBeNull();
    expect(screen.queryByText("Settings screen")).toBeNull();
  });

  it.each([
    ["/help", "Help screen"],
    ["/ai-connection", "AiConnection screen"],
    ["/report", "CreateReport screen"],
  ])("renders %s without bottom nav (hidden by Shell design)", async (route, markerText) => {
    signedIn();
    renderAt(route);
    expect(await screen.findByText(markerText)).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("keeps the legacy /about route rendering About", async () => {
    signedIn();
    renderAt("/about");
    expect(await screen.findByText("About screen")).toBeTruthy();
  });

  it("keeps the /offline-ai redirect on the canonical on-device settings area", async () => {
    signedIn();
    renderAt("/offline-ai");
    expect(await screen.findByText("LocalIntelligence screen")).toBeTruthy();
    await findSettingsWindowNamed("Settings");
    expect(screen.getByText("Home screen")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/");
  });

  it("routes the legacy /ai-models redirect into the canonical settings window", async () => {
    // `/ai-models` is a legacy native URL: it uses the same Home handoff as the
    // retired settings addresses, so closing the window lands on Home instead of
    // a blank redirect-only route behind it.
    signedIn();
    renderAt("/ai-models");
    expect(await screen.findByText("LocalIntelligence screen")).toBeTruthy();
    await findSettingsWindowNamed("Settings");
    expect(screen.getByText("Home screen")).toBeTruthy();
    expect(router?.state.location.pathname).toBe("/");
  });

  it("renders the public shared report without auth", async () => {
    renderAt(`/shared/${postId}`);
    expect(await screen.findByText("SharedReport screen")).toBeTruthy();
  });

  it("guards signed routes with deliberate auth for both fresh and returning guests", () => {
    renderAt("/settings/appearance");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    cleanup();
    returningGuest();
    renderAt("/settings/appearance");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
  });

  it("opens a signed-out settings deep link at its section after sign-in", async () => {
    returningGuest();
    renderAt("/settings/notifications");
    await waitFor(() => expect(router?.state.location.pathname).toBe("/auth"));
    expect(peekAuthReturnTo()).toBe("/settings/notifications");
    signedIn();
    await act(async () => { await router!.navigate("/auth"); });
    await waitFor(() => expect(router?.state.location.pathname).toBe("/"));
    await findSettingsWindowNamed("Settings");
    expect(screen.getByText("NotificationPreferences screen")).toBeTruthy();
    expect(peekAuthReturnTo()).toBeNull();
  });

  it.each([["/privacy", "Privacy policy"], ["/terms", "Terms of use"], ["/community-guidelines", "Community guidelines"]])("exposes canonical legal %s without auth", (path, title) => {
    renderAt(path);
    expect(screen.getByRole("heading", { level: 1, name: title })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Back to Norfold" })).toBeTruthy();
    expect(router?.state.location.pathname).toBe(path);
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("resumes a protected profile destination after auth instead of landing at Home", async () => {
    renderAt("/profile/edit?from=search");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    signedIn();
    await act(async () => { await router!.navigate("/auth"); });
    await waitFor(() => expect(router?.state.location.pathname).toBe("/profile/edit"));
    expect(router?.state.location.search).toBe("?from=search");
  });

  it("lets a guest browse public Home and still resume the protected destination", async () => {
    native.platform = false;
    window.history.replaceState(null, "", "/profile/edit?from=search");
    router = createAppRouter();
    render(<App router={router} />);
    await waitFor(() => expect(router?.state.location.pathname).toBe("/auth"));
    expect(peekAuthReturnTo()).toBe("/profile/edit?from=search");

    // The explicit Home escape is a presentation choice, not a cancellation.
    await act(async () => { await router!.navigate("/", { state: { showPublic: true } }); });
    expect(router?.state.location.pathname).toBe("/");
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
    expect(peekAuthReturnTo()).toBe("/profile/edit?from=search");

    // Signing in from the public Home resumes it, and the destination is used once.
    signedIn();
    await act(async () => { await router!.navigate("/auth"); });
    await waitFor(() => expect(router?.state.location.pathname).toBe("/profile/edit"));
    expect(router?.state.location.search).toBe("?from=search");
    await waitFor(() => expect(peekAuthReturnTo()).toBeNull());
    // Nothing is replayed: the next protected visit is a normal signed-in route.
    await act(async () => { await router!.navigate("/settings"); });
    await waitFor(() => expect(router?.state.location.pathname).toBe("/"));
    await findSettingsWindowNamed("Settings");
    expect(peekAuthReturnTo()).toBeNull();
  });

  it("shows public Home ahead of the remembered-account chooser without clearing intent", async () => {
    signedIn(); rememberAccount(auth.user!); auth.user = null;
    window.history.replaceState(null, "", "/profile/edit");
    router = createAppRouter();
    render(<App router={router} />);
    await waitFor(() => expect(router?.state.location.pathname).toBe("/auth"));

    await act(async () => { await router!.navigate("/", { state: { showPublic: true } }); });
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Welcome back" })).toBeNull();
    expect(peekAuthReturnTo()).toBe("/profile/edit");
    expect(readRememberedAccounts()).toHaveLength(1);

    // Without the presentation intent the protected destination still wins over
    // the remembered-account chooser; browsing Home did not cancel it.
    await act(async () => { await router!.navigate("/"); });
    expect(router?.state.location.pathname).toBe("/auth");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    expect(peekAuthReturnTo()).toBe("/profile/edit");
  });

  it("keeps a protected destination and a pending share through a legal detour", async () => {
    native.platform = false;
    sessionStorage.setItem("norfold.pendingReportLink",
      JSON.stringify({ url: `${origin}/r/${postId}`, expiresAt: Date.now() + 60_000 }));
    window.history.replaceState(null, "", "/profile/edit");
    router = createAppRouter();
    render(<App router={router} />);
    await waitFor(() => expect(router?.state.location.pathname).toBe("/auth"));
    expect(peekAuthReturnTo()).toBe("/profile/edit");

    await act(async () => { await router!.navigate("/privacy"); });
    expect(screen.getByRole("heading", { level: 1, name: "Privacy policy" })).toBeTruthy();
    expect(peekAuthReturnTo()).toBe("/profile/edit");
    expect(sessionStorage.getItem("norfold.pendingReportLink")).toContain(postId);

    // The public Home link keeps both, and signing in still honours the share.
    await act(async () => { await router!.navigate("/", { state: { showPublic: true } }); });
    expect(screen.getByRole("heading", { name: "Lost or found something?" })).toBeTruthy();
    expect(peekAuthReturnTo()).toBe("/profile/edit");
    expect(sessionStorage.getItem("norfold.pendingReportLink")).toContain(postId);

    signedIn();
    await act(async () => { await router!.navigate("/auth"); });
    expect(await screen.findByText("PostDetail screen")).toBeTruthy();
    expect(sessionStorage.getItem("norfold.pendingReportLink")).toBeNull();
  });

  it("requires sign-in for the retired administrator address, then opens the window", async () => {
    returningGuest();
    renderAt("/settings/administrator");
    expect(screen.getByText("Gateway:email")).toBeTruthy();
    expect(screen.queryByText("AdminBootstrap screen")).toBeNull();
    cleanup();
    signedIn();
    renderAt("/settings/administrator");
    await findSettingsWindowNamed("Settings");
    expect(screen.getByText("AdminBootstrap screen")).toBeTruthy();
  });

  it("resumes a pending shared-report link after sign-in", async () => {
    sessionStorage.setItem(
      "norfold.pendingReportLink",
      JSON.stringify({ url: `${origin}/r/${postId}`, expiresAt: Date.now() + 60_000 }),
    );
    signedIn();
    renderAt("/");
    // PostDetail is a lazy route now; the popup arrives after its chunk resolves.
    expect(await screen.findByText("PostDetail screen")).toBeTruthy();
    expect(sessionStorage.getItem("norfold.pendingReportLink")).toBeNull();
  });
});
