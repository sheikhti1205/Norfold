// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostItem, SearchedProfile } from "@norfold/shared";
import type { StoredHumanMessage } from "../services/messaging/history";
import { encodeChatFileMarker } from "../services/messaging/files";

const io = vi.hoisted(() => ({
  fetchFeed: vi.fn(),
  fetchMyReactions: vi.fn(),
  fetchPost: vi.fn(),
  searchPeople: vi.fn(),
  fetchProfile: vi.fn(),
  fetchConnections: vi.fn(),
  extract: vi.fn(),
  searchMessagingHistory: vi.fn(),
  fetchIdentities: vi.fn(),
  listMyRecoveries: vi.fn(),
  conversations: [] as {
    conversationId: string;
    peerId: string;
    cachedProjection?: { mode: "REQUEST" | "CONNECTED" } | null;
  }[],
  /** The messaging runtime's own opening state for the signed-in account. */
  status: "ready" as "closed" | "opening" | "ready" | "offline" | "error",
  /** Live projections keyed by conversation id, when the runtime has them. */
  projections: null as Record<string, {
    conversationId: string;
    peerId: string;
    mode: "REQUEST" | "CONNECTED";
    request?: "INCOMING" | "OUTGOING" | "NONE";
    ownBlocked?: boolean;
  }> | null,
  identities: new Map<string, { id: string; username: string; displayName: string | null; avatarUrl: string | null }>(),
  user: { id: "searcher" } as { id: string } | null,
  /** The auth session id the surface keys its answers on. */
  session: "session-a" as string | null,
  pointer: { fine: false },
}));
vi.mock("../auth", () => ({
  useAuth: () => ({ user: io.user, authSessionId: io.session }),
  useOptionalAuth: () => ({ user: io.user }),
}));
vi.mock("../services/posts", () => ({
  fetchFeed: io.fetchFeed,
  fetchMyReactions: io.fetchMyReactions,
  fetchPost: io.fetchPost,
}));
vi.mock("../services/liveNarrowTasks", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/liveNarrowTasks")>(),
  nlExtractLive: io.extract,
}));
vi.mock("../services/people", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/people")>(),
  searchPeople: io.searchPeople,
}));
// The people row now carries the one person card. Its own reads are mocked so a
// tap opens the card without reaching a real profile or connection endpoint.
vi.mock("../services/profile", () => ({ fetchPublicProfile: io.fetchProfile }));
vi.mock("../services/connections", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/connections")>();
  return { ...actual, fetchConnectionCount: io.fetchConnections };
});
vi.mock("../services/messaging/useMessaging", () => ({
  // The snapshot belongs to the signed-in account, exactly as the real hook's
  // account fence guarantees. A signed-out reader gets no directory.
  useMessaging: () => ({ accountId: io.user?.id ?? null, status: io.status, conversations: io.conversations, currentProjections: io.projections }),
}));
// The chat scope reads its own history and labels. Only the new search entry
// point is replaced; the rest of the runtime stays real so the transitively
// imported messaging components keep their exports.
vi.mock("../services/messaging/runtime", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/messaging/runtime")>(),
  searchMessagingHistory: io.searchMessagingHistory,
}));
vi.mock("../services/accountLabels", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/accountLabels")>(),
  readCachedAccountIdentities: () => io.identities,
  fetchAccountIdentities: io.fetchIdentities,
}));
// Recovered search reads the complete recovery membership; the screen's own
// reads stay real. Only the two calls the scoped search makes are replaced.
vi.mock("../services/trust", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/trust")>(),
  listMyRecoveries: io.listMyRecoveries,
}));
// Hover previews exist only on a fine pointer; jsdom has none. The switch is
// explicit so the hover contract is tested without pretending jsdom can hover.
vi.mock("./inputCapabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./inputCapabilities")>();
  return { ...actual, useFinePointer: () => io.pointer.fine };
});

import { GlobalSearchOverlay } from "./GlobalSearchOverlay";
import { clearProfilePreviewCache } from "./ProfilePreview";
import { resetGlobalSearch, toggleGlobalSearch, useGlobalSearchOpen } from "./globalSearch";
import { resetModalLayers } from "../hooks/modalLayers";
import { ApiError } from "../services/session";

// Vitest does not transform CSS imports for the test environment (the `?inline`
// module is empty), so the layer contract is asserted against the stylesheet
// source itself rather than a blank string.
const searchStyles = readFileSync(resolve(process.cwd(), "src/components/GlobalSearchOverlay.css"), "utf8");

const report = {
  id: "report-1",
  title: "Blue wallet near the library",
  type: "LOST",
  category: "WALLETS",
  status: "OPEN",
  attachments: [],
} as unknown as PostItem;
const photoReport = {
  ...report,
  id: "report-photo",
  title: "Blue wallet with a photo",
  attachments: [{
    id: "a1",
    postId: "report-photo",
    fileUrl: "https://cdn.example/wallet.jpg",
    mimeType: "image/jpeg",
    fileName: "wallet.jpg",
    fileSize: 10,
    createdAt: "2026-11-18T00:00:00.000Z",
  }],
} as unknown as PostItem;
// A second person for the chat scope, where the message row already carries
// "Amira Saleh" as the conversation name.
const matchingPerson = {
  id: "person-2",
  username: "bilal",
  displayName: "Bilal Haddad",
  avatarUrl: null,
} as SearchedProfile;
// A stranger the global people directory would return, but who is not one of
// the account's conversation partners: chat search must never surface them.
const globalPerson = {
  id: "global-1",
  username: "amira_global",
  displayName: "Amira Global",
  avatarUrl: null,
} as SearchedProfile;
const chatMessage = {
  id: "message-1",
  conversationId: "conversation-1",
  authorId: "peer-1",
  recipientId: "searcher",
  body: "See you at the library",
  messageType: "TEXT",
  createdAt: 1,
} as StoredHumanMessage;
const chatConversation = { conversationId: "conversation-1", peerId: "peer-1" };
const peerIdentity = { id: "peer-1", username: "amira", displayName: "Amira Saleh", avatarUrl: null } as { id: string; username: string; displayName: string | null; avatarUrl: string | null };
const publicProfile = {
  id: "person-1",
  username: "amira",
  displayName: "Amira Saleh",
  avatarUrl: null,
  emailVerified: true,
  phoneVerified: false,
  bio: "Keeps the reading room noticeboard current.",
  locationLabel: "Central Library",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const DAY_LABEL = new Intl.DateTimeFormat("en-US", {
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

// The picker names its own month heading and jump buttons with the runtime
// locale (`Intl.DateTimeFormat` with no locale), so the test must format the
// same way instead of assuming en-US month names.
const MONTH_LONG = new Intl.DateTimeFormat(undefined, { month: "long" });
const MONTH_YEAR_LABEL = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });

const PICKER_DATE_LABEL = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * A day inside the month the picker opens on. Fixed day numbers keep the
 * assertions off the month boundary: "yesterday" or "tomorrow" can fall in the
 * adjacent month, where the cell is not rendered at all.
 */
function utcDayInMonth(day: number) {
  const now = new Date();
  const date = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), day));
  const iso = date.toISOString().slice(0, 10);
  return { iso, label: DAY_LABEL.format(new Date(`${iso}T00:00:00Z`)) };
}

function lastUtcDayInMonth() {
  const now = new Date();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  return utcDayInMonth(day);
}

/** 15th of next month: always ahead of today and always mid-month. */
function nextMonthFifteenth() {
  const now = new Date();
  const year = now.getUTCMonth() === 11 ? now.getUTCFullYear() + 1 : now.getUTCFullYear();
  const month = (now.getUTCMonth() + 1) % 12;
  const iso = `${year}-${String(month + 1).padStart(2, "0")}-15`;
  return {
    iso,
    label: DAY_LABEL.format(new Date(`${iso}T00:00:00Z`)),
    heading: MONTH_YEAR_LABEL.format(new Date(year, month, 1)),
  };
}

/** A month in the picker's opening year, chosen so the heading must change. */
function otherMonth() {
  const now = new Date();
  const month = now.getUTCMonth() === 0 ? 1 : 0;
  const year = now.getUTCFullYear();
  return {
    buttonName: `${MONTH_LONG.format(new Date(2024, month, 15))} ${year}`,
    heading: MONTH_YEAR_LABEL.format(new Date(year, month, 1)),
  };
}

/** The overlay's presets are local calendar days; format the same fields. */
function localIso(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function RouteProbe() {
  const location = useLocation();
  return <output data-testid="route">{location.pathname + location.search}</output>;
}

/** A route change that is not initiated by picking a result. */
function LeaveRoute({ to }: { to: string }) {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(to)}>Leave this page</button>;
}

function Harness({ initialPath = "/" }: { initialPath?: string }) {
  const open = useGlobalSearchOpen();
  return <MemoryRouter initialEntries={[initialPath]}>
    <button type="button" aria-expanded={open}
      onClick={(event) => toggleGlobalSearch(event.currentTarget)}>Open search</button>
    <GlobalSearchOverlay />
    <RouteProbe />
    <LeaveRoute to="/my" />
  </MemoryRouter>;
}

async function openSearch() {
  const trigger = screen.getByRole("button", { name: "Open search" });
  fireEvent.click(trigger);
  const overlay = await screen.findByRole("search");
  return { overlay, trigger };
}

async function openFilters() {
  const { overlay } = await openSearch();
  const toggle = within(overlay).getByRole("button", { name: "Advanced search" });
  fireEvent.click(toggle);
  const bar = within(overlay).getByRole("group", { name: "Advanced search" });
  return { overlay, toggle, bar };
}

/**
 * Type a query in the chats tab and return the People row of the account's one
 * conversation partner. Chats → People is its own selected mode, so the helper
 * types once and switches the mode; the query survives the switch.
 */
async function searchPeopleRow(query = "amira") {
  const { overlay } = await openSearch();
  fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: query } });
  fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
  const row = await within(overlay).findByRole("link", { name: /Amira Saleh/ });
  return { overlay, row };
}

/** Open the month menu, then the shared picker's own From sheet. */
async function openFromPicker() {
  const { overlay, bar } = await openFilters();
  fireEvent.click(within(bar).getByRole("button", { name: "Date" }));
  const menu = within(bar).getByRole("group", { name: "Date lost or found" });
  const trigger = within(menu).getByRole("button", { name: "From date. Any date" });
  // jsdom's click does not move focus the way a real pointer press does; the
  // sheet restores focus to whatever was focused when it opened.
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = await screen.findByRole("dialog", { name: "From date" });
  return { overlay, bar, menu, trigger, dialog };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  io.user = { id: "searcher" };
  io.session = "session-a";
  io.pointer.fine = false;
  io.fetchFeed.mockReset();
  io.fetchMyReactions.mockReset();
  io.fetchPost.mockReset();
  io.searchPeople.mockReset();
  io.fetchProfile.mockReset();
  io.fetchConnections.mockReset();
  io.searchMessagingHistory.mockReset();
  io.fetchIdentities.mockReset();
  io.listMyRecoveries.mockReset();
  io.extract.mockReset().mockResolvedValue({});
  io.fetchFeed.mockResolvedValue({ items: [], nextCursor: null, total: 0 });
  io.fetchMyReactions.mockResolvedValue({ items: [], nextCursor: null, total: 0 });
  io.fetchPost.mockRejectedValue(new Error("No report"));
  io.searchPeople.mockResolvedValue({ items: [], nextCursor: null });
  io.searchMessagingHistory.mockResolvedValue([]);
  io.fetchIdentities.mockImplementation(async () => io.identities);
  io.listMyRecoveries.mockResolvedValue([]);
  io.conversations = [];
  io.status = "ready";
  io.projections = null;
  io.identities = new Map();
  io.fetchProfile.mockResolvedValue(publicProfile);
  io.fetchConnections.mockResolvedValue(null);
  clearProfilePreviewCache();
  localStorage.clear();
  resetGlobalSearch();
  resetModalLayers();
});
afterEach(() => { cleanup(); resetGlobalSearch(); resetModalLayers(); vi.unstubAllGlobals(); });

describe("app-wide search", () => {
  it("automatically applies extracted filters without rewriting the search", async () => {
    io.extract.mockResolvedValue({ category: "Electronics" });
    render(<Harness />);
    const { overlay } = await openSearch();
    // With nothing in force the bar carries no Clear control at all.
    expect(within(overlay).queryByRole("button", { name: "Clear filters" })).toBeNull();
    const field = within(overlay).getByRole("searchbox");
    fireEvent.change(field, { target: { value: "lost phone" } });
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(
      expect.objectContaining({ q: "lost phone", category: "Electronics" }),
    ));
    expect(field).toHaveProperty("value", "lost phone");
    // The extracted category is a live filter, so Clear appears beside it.
    const clear = within(overlay).getByRole("button", { name: "Clear filters" }) as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
  });

  it("ignores an extraction that finishes after a manual filter selection", async () => {
    let answer!: (value: { type: "FOUND"; postType: "FOUND" }) => void;
    io.extract.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    render(<Harness />);
    const { overlay, bar } = await openFilters();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    await waitFor(() => expect(io.extract).toHaveBeenCalledWith("wallet"));
    fireEvent.click(within(bar).getByRole("button", { name: "Type" }));
    fireEvent.click(within(within(bar).getByRole("group", { name: "Type" })).getByRole("button", { name: "Lost" }));
    answer({ type: "FOUND", postType: "FOUND" });
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({ type: "LOST" })));
    expect(within(bar).getByRole("button", { name: "Type: Lost" })).toBeTruthy();
  });
  it("keeps a visible focus ring on the filter pills", () => {
    expect(searchStyles).toMatch(/\.fb-search-pill:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--fb-focus\)/s);
    expect(searchStyles).not.toMatch(/\.fb-search-pill:focus-visible\s*\{[^}]*outline:\s*none/s);
  });

  it("has no second calendar implementation of its own", () => {
    // The search date fields reuse the canonical ReportDatePicker sheet. A
    // search-owned calendar stylesheet is the regression this guards against.
    expect(searchStyles).not.toMatch(/\.fb-search-calendar/);
    expect(searchStyles).not.toMatch(/\.fb-search-date-trigger/);
    expect(searchStyles).toMatch(/\.fb-search-date-fields\s*\{/);
  });

  it("centres the overlay with insets instead of a transform that would trap the sheet", () => {
    // The shared date sheet is position: fixed. A transform on the overlay would
    // make it the containing block for that sheet, so centring must not use
    // translate. Comments are stripped first so the rule's own explanation of
    // that constraint is not mistaken for a declaration.
    const css = searchStyles.replace(/\/\*[\s\S]*?\*\//g, "");
    const overlayRule = /\.fb-search-overlay\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(overlayRule).toMatch(/inset:\s*0;/);
    expect(overlayRule).toMatch(/margin:\s*auto;/);
    expect(overlayRule).toMatch(/height:\s*fit-content;/);
    expect(overlayRule).not.toMatch(/transform|translate/);

    // The phone override keeps the measured top anchor and side insets.
    const phoneRule =
      /@media\s*\(max-width:\s*599px\)\s*\{[\s\S]*?\.fb-search-overlay\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(phoneRule).toMatch(/inset:\s*0\s+8px\s+auto\s+8px;/);
    expect(phoneRule).toMatch(/margin:\s*0;/);
  });

  it("keeps the full viewport backdrop below the search surface", async () => {
    render(<Harness />);
    const { overlay } = await openSearch();
    const backdrop = document.querySelector<HTMLElement>(".fb-search-backdrop");
    expect(backdrop).toBeTruthy();
    expect(overlay.classList.contains("fb-search-overlay")).toBe(true);
    expect(searchStyles).toMatch(/\.fb-search-backdrop\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*z-index:\s*70;/s);
    expect(searchStyles).toMatch(/\.fb-search-overlay\s*\{[^}]*z-index:\s*74;/s);
    expect(searchStyles).not.toMatch(/\[data-global-search="true"\][^{]*fb-app-bar/);
  });

  it("opens one floating bar over the app without navigating", async () => {
    render(<Harness />);
    const { overlay, trigger } = await openSearch();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const field = within(overlay).getByRole("searchbox", { name: "Search reports" });
    expect(document.activeElement).toBe(field);
    expect(within(overlay).getByText("Recent searches")).toBeTruthy();
    expect(within(overlay).getByText("No recent searches")).toBeTruthy();
    expect(screen.getByTestId("route").textContent).toBe("/");
    // The bar carries the prototype's three controls and nothing else.
    expect(within(overlay).getByRole("button", { name: "Advanced search" })).toBeTruthy();
    expect(within(overlay).getByRole("button", { name: "Close search" })).toBeTruthy();
  });

  it("replaces recent searches with live reports as the query changes", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    expect(await within(overlay).findByText("Blue wallet near the library")).toBeTruthy();
    expect(within(overlay).queryByText("Recent searches")).toBeNull();
    expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({ q: "wallet" }));
    // Outside chat there is no people request at all.
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("keeps a photo report's real thumbnail beside its left-aligned title", async () => {
    io.fetchFeed.mockResolvedValue({ items: [photoReport], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });

    const row = await within(overlay).findByRole("link", { name: /Blue wallet with a photo/ });
    // The overlay row owns its own names: the /search toolbar's
    // `.fb-search-row` grid must never reach it (that grid pinned the copy to
    // the far-right column).
    expect(row.classList.contains("fb-gsearch-row")).toBe(true);
    expect(row.classList.contains("fb-search-row")).toBe(false);

    const thumb = within(row).getByTestId("search-report-thumb");
    expect(row.firstElementChild).toBe(thumb);
    expect(thumb.getAttribute("data-state")).toBe("ready");
    const image = thumb.querySelector("img")!;
    expect(image.getAttribute("src")).toBe("https://cdn.example/wallet.jpg");
    // The title beside it names the report; the thumbnail stays decorative.
    expect(image.getAttribute("alt")).toBe("");

    const copy = row.querySelector(".fb-gsearch-row-copy")!;
    const title = copy.querySelector(".fb-gsearch-row-title")!;
    const meta = copy.querySelector(".fb-gsearch-row-meta")!;
    expect(title.textContent).toBe("Blue wallet with a photo");
    expect(title.nextElementSibling).toBe(meta);
    // Thumbnail first, then the copy: nothing can sit between them or push
    // the title across the row.
    expect(thumb.compareDocumentPosition(copy) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps a fixed neutral box for a report without a photo", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    const row = await within(overlay).findByRole("link", { name: /Blue wallet near the library/ });
    const thumb = within(row).getByTestId("search-report-thumb");
    expect(thumb.getAttribute("data-state")).toBe("none");
    expect(thumb.querySelector("img")).toBeNull();
    // The reserved geometry lives on the row, not on a fabricated image.
    expect(thumb.classList.contains("fb-gsearch-row-thumb")).toBe(true);
    expect(within(row).getByText("Blue wallet near the library")).toBeTruthy();
  });

  it("falls back inside the same box when a report photo fails", async () => {
    io.fetchFeed.mockResolvedValue({ items: [photoReport], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    const row = await within(overlay).findByRole("link", { name: /Blue wallet with a photo/ });
    fireEvent.error(within(row).getByTestId("search-report-thumb").querySelector("img")!);
    const failed = within(row).getByTestId("search-report-thumb");
    expect(failed.getAttribute("data-state")).toBe("failed");
    expect(failed.querySelector("img")).toBeNull();
    expect(within(row).getByText("Blue wallet with a photo")).toBeTruthy();
  });

  it("uses the shared hover preview once per report result on a fine pointer", async () => {
    io.pointer.fine = true;
    io.fetchFeed.mockResolvedValue({ items: [photoReport], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });

    const row = await within(overlay).findByRole("link", { name: /Blue wallet with a photo/ });
    const trigger = row.parentElement!;
    expect(trigger.classList.contains("fb-report-preview-trigger")).toBe(true);
    expect(trigger.parentElement?.tagName).toBe("LI");
    // One shared wrapper per result, and no interactive element was added
    // around the row link.
    expect(overlay.querySelectorAll(".fb-report-preview-trigger")).toHaveLength(1);
    expect(trigger.querySelector("button")).toBeNull();
  });

  it("opens the picked report and closes the floating search", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    const row = await within(overlay).findByRole("link", { name: /Blue wallet near the library/ });
    fireEvent.click(row);
    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/posts/report-1"));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("says so and offers to start over when nothing matches", async () => {
    render(<Harness />);
    const { overlay } = await openSearch();
    const field = within(overlay).getByRole("searchbox");
    fireEvent.change(field, { target: { value: "zzzz" } });
    expect(await within(overlay).findByText("No reports found")).toBeTruthy();
    fireEvent.click(within(overlay).getByRole("button", { name: "Start over" }));
    expect((field as HTMLInputElement).value).toBe("");
    expect(await within(overlay).findByText("Recent searches")).toBeTruthy();
  });

  it("remembers a submitted query and Enter opens the full results page", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    await within(overlay).findByText("Blue wallet near the library");
    fireEvent.keyDown(within(overlay).getByRole("searchbox"), { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/search?q=wallet"));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Open search" }));
    const reopened = await screen.findByRole("search");
    expect(await within(reopened).findByRole("button", { name: "wallet" })).toBeTruthy();
  });

  it("returns focus to the control that opened it on Escape", async () => {
    render(<Harness />);
    const { trigger } = await openSearch();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("opens compact filter pills and applies a type without leaving the search", async () => {
    render(<Harness />);
    const { overlay } = await openSearch();
    const toggle = within(overlay).getByRole("button", { name: "Advanced search" });
    fireEvent.click(toggle);
    const bar = within(overlay).getByRole("group", { name: "Advanced search" });
    // The old form used native selects; every filter is now a pill + panel.
    expect(within(bar).queryByRole("combobox")).toBeNull();

    fireEvent.click(within(bar).getByRole("button", { name: "Type" }));
    const menu = within(bar).getByRole("group", { name: "Type" });
    fireEvent.click(within(menu).getByRole("button", { name: "Lost" }));

    expect(within(bar).queryByRole("group", { name: "Type" })).toBeNull();
    const activePill = within(bar).getByRole("button", { name: "Type: Lost" });
    expect(document.activeElement).toBe(activePill);
    expect(screen.getByTestId("route").textContent).toBe("/");
    // A filter with no words still searches: it is a real query state.
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({ type: "LOST" })));
  });

  it("opens the shared date picker for a bound instead of a second calendar", async () => {
    render(<Harness />);
    const { overlay, bar } = await openFilters();

    fireEvent.click(within(bar).getByRole("button", { name: "Date" }));
    const menu = within(bar).getByRole("group", { name: "Date lost or found" });
    expect(within(menu).getByRole("button", { name: "Last 7 days" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Last 30 days" })).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "This year" })).toBeTruthy();
    // No native date inputs survive the redesign.
    expect(within(menu).queryByRole("textbox")).toBeNull();

    const fromTrigger = within(menu).getByRole("button", { name: "From date. Any date" });
    fromTrigger.focus();
    fireEvent.click(fromTrigger);
    const dialog = await screen.findByRole("dialog", { name: "From date" });

    // The shared sheet is the only calendar the overlay mounts: its test ids
    // and react-aria grid are the whole date UI here.
    expect(within(dialog).getByTestId("calendar-surface")).toBeTruthy();
    expect(within(dialog).getByRole("grid")).toBeTruthy();
    expect(overlay.querySelector(".fb-search-calendar")).toBeNull();
    expect(overlay.querySelectorAll('[data-testid="calendar-surface"]')).toHaveLength(1);
    // The independent Monday-first month/year controls are gone.
    expect(within(dialog).queryByRole("button", { name: "Choose month" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Choose year" })).toBeNull();

    // The shared picker still offers its one month/year jump control.
    fireEvent.click(within(dialog).getByRole("button", { name: /choose month and year/i }));
    const jumpPanel = within(dialog).getByTestId("calendar-jump-panel");
    const target = otherMonth();
    fireEvent.click(within(jumpPanel).getByRole("button", { name: target.buttonName }));
    await waitFor(() => expect(
      within(dialog).getByRole("heading", { name: new RegExp(escapeRegex(target.heading)) }),
    ).toBeTruthy());

    // The pills stay mounted (so their scroll position survives) while the
    // shared sheet covers the results.
    expect(within(bar).getByRole("button", { name: /^Date/ })).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "From date" })).toBeNull());
  });

  it("applies a date preset's real bounds and clears both of them on Any date", async () => {
    render(<Harness />);
    const { overlay, bar } = await openFilters();
    // A word keeps the feed live after the dates return to "any".
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });

    fireEvent.click(within(bar).getByRole("button", { name: "Date" }));
    let menu = within(bar).getByRole("group", { name: "Date lost or found" });
    expect(within(menu).getByRole("button", { name: "Any date" }).getAttribute("aria-pressed")).toBe("true");

    // "Last 7 days" is the local calendar day six days back through today.
    const today = new Date();
    const start = new Date(today);
    start.setDate(start.getDate() - 6);
    fireEvent.click(within(menu).getByRole("button", { name: "Last 7 days" }));

    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateFrom: localIso(start),
      dateTo: localIso(today),
    })));
    // The panel closes, and the date pill names the preset it applied.
    expect(within(bar).queryByRole("group", { name: "Date lost or found" })).toBeNull();
    const presetPill = within(bar).getByRole("button", { name: "Date: Last 7 days" });
    expect(document.activeElement).toBe(presetPill);

    // Any date resets both bounds, not just one: the pill returns to "Date".
    fireEvent.click(presetPill);
    menu = within(bar).getByRole("group", { name: "Date lost or found" });
    expect(within(menu).getByRole("button", { name: "Last 7 days" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(menu).getByRole("button", { name: "Any date" }));

    await waitFor(() => {
      const call = io.fetchFeed.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(call?.dateFrom).toBeUndefined();
      expect(call?.dateTo).toBeUndefined();
    });
    expect(within(bar).getByRole("button", { name: "Date" })).toBeTruthy();
  });

  it("does not apply a picked date until the shared picker is confirmed", async () => {
    render(<Harness />);
    const { bar, menu, trigger } = await openFromPicker();
    const picked = utcDayInMonth(15);

    fireEvent.click(within(screen.getByRole("dialog", { name: "From date" }))
      .getByRole("button", { name: new RegExp(escapeRegex(picked.label), "i") }));
    // A picked day is a draft: the filter and its query are untouched.
    expect(io.fetchFeed).not.toHaveBeenCalled();
    expect(within(bar).getByRole("button", { name: /^Date/ })).toBeTruthy();

    fireEvent.click(within(screen.getByRole("dialog", { name: "From date" }))
      .getByRole("button", { name: /^cancel$/i }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "From date" })).toBeNull());
    expect(within(menu).getByRole("button", { name: "From date. Any date" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(io.fetchFeed).not.toHaveBeenCalled();

    // Confirm is the one commit point.
    fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "From date" });
    fireEvent.click(within(dialog).getByRole("button", { name: new RegExp(escapeRegex(picked.label), "i") }));
    fireEvent.click(within(dialog).getByRole("button", { name: /^confirm$/i }));
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateFrom: picked.iso,
    })));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(within(menu).getByRole("button", { name: `From date. ${PICKER_DATE_LABEL.format(new Date(`${picked.iso}T00:00:00Z`))}` })).toBeTruthy();
  });

  it("scrolls the open pill back into view when a chosen value widens it", async () => {
    render(<Harness />);
    const { bar } = await openFilters();

    const datePill = within(bar).getByRole("button", { name: "Date" });
    fireEvent.click(datePill);
    const menu = within(bar).getByRole("group", { name: "Date lost or found" });
    const fromTrigger = within(menu).getByRole("button", { name: "From date. Any date" });
    fromTrigger.focus();
    fireEvent.click(fromTrigger);
    const dialog = await screen.findByRole("dialog", { name: "From date" });

    // A phone cannot fit every pill. Choosing a day widens "Date" into
    // "From Nov 15"; the row must follow the label instead of leaving half
    // the value scrolled out of sight.
    const scroll = vi.fn();
    datePill.scrollIntoView = scroll;
    fireEvent.click(within(dialog).getByRole("button", { name: /^today$/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: /^confirm$/i }));

    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" }));
    expect(within(bar).getByRole("button", { name: /^Date/ })).toBe(datePill);
  });

  it("bounds the end date by the start date and clears one bound", async () => {
    render(<Harness />);
    const { bar } = await openFromPicker();
    const menu = within(bar).getByRole("group", { name: "Date lost or found" });
    // Both days sit inside the month the picker opens on, so the assertions
    // never depend on where today falls in the month.
    const first = utcDayInMonth(1);
    const last = lastUtcDayInMonth();

    // Set From to the month's last day through the shared picker.
    fireEvent.click(within(screen.getByRole("dialog", { name: "From date" }))
      .getByRole("button", { name: new RegExp(escapeRegex(last.label), "i") }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "From date" }))
      .getByRole("button", { name: /^confirm$/i }));
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateFrom: last.iso,
    })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "From date" })).toBeNull());

    // To cannot precede From: the shared picker disables the earlier day and
    // still allows the bound itself.
    const toTrigger = within(menu).getByRole("button", { name: "To date. Any date" });
    toTrigger.focus();
    fireEvent.click(toTrigger);
    const dialog = await screen.findByRole("dialog", { name: "To date" });
    const disabledDay = within(dialog).getByRole("button", { name: new RegExp(escapeRegex(first.label), "i") });
    const allowedDay = within(dialog).getByRole("button", { name: new RegExp(escapeRegex(last.label), "i") });
    expect(disabledDay.getAttribute("aria-disabled")).toBe("true");
    expect(allowedDay.getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.click(allowedDay);
    fireEvent.click(within(dialog).getByRole("button", { name: /^confirm$/i }));
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateFrom: last.iso,
      dateTo: last.iso,
    })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "To date" })).toBeNull());

    // Clear one bound without touching the other.
    fireEvent.click(within(menu).getByRole("button", { name: "Clear from date" }));
    await waitFor(() => {
      const call = io.fetchFeed.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(call?.dateFrom).toBeUndefined();
      expect(call?.dateTo).toBe(last.iso);
    });
    // Read the focus back after the clear has rendered: the closing date
    // sheet's focus return is still in flight when the click lands.
    await waitFor(() => {
      const emptied = within(menu).getByRole("button", { name: "From date. Any date" });
      expect(document.activeElement).toBe(emptied);
    });
  });

  it("blocks the days after the end bound when choosing the start bound", async () => {
    render(<Harness />);
    const { bar } = await openFilters();
    fireEvent.click(within(bar).getByRole("button", { name: "Date" }));
    const menu = within(bar).getByRole("group", { name: "Date lost or found" });

    // End mid-month, so the following day is still in the same grid.
    const end = utcDayInMonth(15);
    const toTrigger = within(menu).getByRole("button", { name: "To date. Any date" });
    toTrigger.focus();
    fireEvent.click(toTrigger);
    let dialog = await screen.findByRole("dialog", { name: "To date" });
    fireEvent.click(within(dialog).getByRole("button", { name: new RegExp(escapeRegex(end.label), "i") }));
    fireEvent.click(within(dialog).getByRole("button", { name: /^confirm$/i }));
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateTo: end.iso,
    })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "To date" })).toBeNull());

    // The start may not pass the end, but the end day itself is inclusive.
    const afterEnd = utcDayInMonth(16);
    const fromTrigger = within(menu).getByRole("button", { name: "From date. Any date" });
    fromTrigger.focus();
    fireEvent.click(fromTrigger);
    dialog = await screen.findByRole("dialog", { name: "From date" });
    const blocked = within(dialog).getByRole("button", { name: new RegExp(escapeRegex(afterEnd.label), "i") });
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    const inclusive = within(dialog).getByRole("button", { name: new RegExp(escapeRegex(end.label), "i") });
    expect(inclusive.getAttribute("aria-disabled")).not.toBe("true");

    // A blocked day cannot be committed: with no draft, Confirm stays disabled.
    fireEvent.click(blocked);
    expect(within(dialog).getByRole("button", { name: /^confirm$/i }).hasAttribute("disabled")).toBe(true);

    fireEvent.click(inclusive);
    const confirm = within(dialog).getByRole("button", { name: /^confirm$/i });
    expect(confirm.hasAttribute("disabled")).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateFrom: end.iso,
      dateTo: end.iso,
    })));
  });

  it("searches the category list and keeps the chosen category in the pill", async () => {
    render(<Harness />);
    const { bar } = await openFilters();
    fireEvent.click(within(bar).getByRole("button", { name: "Category" }));
    const menu = within(bar).getByRole("group", { name: "Category" });
    const field = within(menu).getByRole("searchbox", { name: "Find a category" });
    expect(document.activeElement).toBe(field);

    fireEvent.change(field, { target: { value: "wallet" } });
    expect(within(menu).getByRole("button", { name: "Bags & Wallets" })).toBeTruthy();
    expect(within(menu).queryByRole("button", { name: "Electronics" })).toBeNull();
    fireEvent.click(within(menu).getByRole("button", { name: "Bags & Wallets" }));

    expect(within(bar).getByRole("button", { name: "Category: Bags & Wallets" })).toBeTruthy();
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({ category: "Bags & Wallets" })));
  });

  it("counts active filters, clears them from the bar, and keeps the query", async () => {
    render(<Harness />);
    const { overlay, bar } = await openFilters();
    // No filter is in force yet, so the control that would clear them is not
    // rendered; the bar spends its width on the field instead.
    expect(within(overlay).queryByRole("button", { name: "Clear filters" })).toBeNull();
    fireEvent.click(within(overlay).getByRole("searchbox"));
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });

    fireEvent.click(within(bar).getByRole("button", { name: "Type" }));
    fireEvent.click(within(within(bar).getByRole("group", { name: "Type" })).getByRole("button", { name: "Lost" }));
    fireEvent.click(within(bar).getByRole("button", { name: "Status" }));
    fireEvent.click(within(within(bar).getByRole("group", { name: "Status" })).getByRole("button", { name: "Open" }));

    const toggle = within(overlay).getByRole("button", { name: "Advanced search, 2 active" });
    expect(within(toggle).getByText("2")).toBeTruthy();

    // Clear is a real button beside the filter icon, not an underlined link
    // hiding at the end of the pill row, and it is live while filters are.
    const clear = within(overlay).getByRole("button", { name: "Clear filters" }) as HTMLButtonElement;
    expect(clear.disabled).toBe(false);
    expect(clear.nextElementSibling).toBe(toggle);
    expect(within(bar).queryByRole("button", { name: "Clear filters" })).toBeNull();

    fireEvent.click(clear);
    expect(document.activeElement).toBe(toggle);
    expect(within(bar).getByRole("button", { name: "Type" })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Status" })).toBeTruthy();
    expect(within(overlay).getByRole("searchbox")).toHaveProperty("value", "wallet");
    // Every filter is gone, so the control that clears them is gone too.
    expect(within(overlay).queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("closes the shared date sheet, the date panel, the filter row and the search one Escape at a time", async () => {
    render(<Harness />);
    const { overlay, toggle, bar } = await openFilters();

    fireEvent.click(within(bar).getByRole("button", { name: "Date" }));
    const menu = within(bar).getByRole("group", { name: "Date lost or found" });
    const fromTrigger = within(menu).getByRole("button", { name: "From date. Any date" });
    fromTrigger.focus();
    fireEvent.click(fromTrigger);
    await screen.findByRole("dialog", { name: "From date" });

    // One: the shared sheet closes; the date panel behind it stays open.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "From date" })).toBeNull());
    expect(within(bar).getByRole("group", { name: "Date lost or found" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(fromTrigger));

    // Two: the date panel closes and the Date pill takes focus.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(bar).queryByRole("group", { name: "Date lost or found" })).toBeNull();
    expect(document.activeElement).toBe(within(bar).getByRole("button", { name: "Date" }));

    // Three: the filter row closes.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(within(overlay).queryByRole("group", { name: "Advanced search" })).toBeNull();
    expect(document.activeElement).toBe(toggle);

    // Four: the search closes.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("keeps future dates selectable in search while reports stay past-only", async () => {
    render(<Harness />);
    const { bar } = await openFilters();
    fireEvent.click(within(bar).getByRole("button", { name: "Date" }));
    const menu = within(bar).getByRole("group", { name: "Date lost or found" });
    const toTrigger = within(menu).getByRole("button", { name: "To date. Any date" });
    toTrigger.focus();
    fireEvent.click(toTrigger);
    const dialog = await screen.findByRole("dialog", { name: "To date" });

    // The future opt-in keeps the filter's historical domain: an explicit
    // allowFuture, not a silent change to the report picker's past-only cap.
    const nextMonthButton = within(dialog).getByRole("button", { name: /next month/i }) as HTMLButtonElement;
    expect(nextMonthButton.disabled).toBe(false);
    fireEvent.click(nextMonthButton);

    const next = nextMonthFifteenth();
    await waitFor(() => expect(
      within(dialog).getByRole("heading", { name: new RegExp(escapeRegex(next.heading)) }),
    ).toBeTruthy());
    const cell = within(dialog).getByRole("button", { name: new RegExp(escapeRegex(next.label), "i") });
    expect(cell.getAttribute("aria-disabled")).not.toBe("true");

    fireEvent.click(cell);
    fireEvent.click(within(dialog).getByRole("button", { name: /^confirm$/i }));
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({
      dateTo: next.iso,
    })));
  });

  it("closes on an outside press", async () => {
    render(<Harness />);
    await openSearch();
    const backdrop = document.querySelector(".fb-search-backdrop");
    expect(backdrop).toBeTruthy();
    fireEvent.pointerDown(backdrop!);
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("does not search when signed out and never fabricates results", async () => {
    io.user = null;
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    expect(await within(overlay).findByText("Sign in to search reports.")).toBeTruthy();
    expect(io.fetchFeed).not.toHaveBeenCalled();
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("opens the person card on a touch tap without closing the search", async () => {
    // People are only searchable inside chat: peer-1 is the account's one
    // conversation partner, so their People row is the connected peer.
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { row } = await searchPeopleRow();

    // The people row carries the one person card.
    expect(row.closest(".fb-profile-preview-trigger")).toBeTruthy();
    // Nothing is read for a profile until the card is actually asked for.
    expect(io.fetchProfile).not.toHaveBeenCalled();

    fireEvent.click(row, { detail: 1 });

    const card = await screen.findByTestId("profile-preview");
    // The tap hands focus to the card's first action, so the reader lands
    // inside the card instead of behind it.
    await waitFor(() => expect(card.contains(document.activeElement)).toBe(true));
    // A tap opens the card; it must not also dismiss the search behind it.
    expect(screen.getByRole("search")).toBeTruthy();
    // Pressing inside the portalled card is not an outside press on the search.
    fireEvent.pointerDown(card);
    expect(screen.getByRole("search")).toBeTruthy();
    expect(screen.getByTestId("route").textContent).toBe("/chats");
    await waitFor(() => expect(io.fetchProfile).toHaveBeenCalledWith("amira"));
  });

  it("navigates from the card's View full profile and closes the search", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { row } = await searchPeopleRow();
    fireEvent.click(row, { detail: 1 });
    const card = await screen.findByTestId("profile-preview");

    fireEvent.click(within(card).getByRole("link", { name: "View full profile" }), { detail: 1 });

    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/u/amira"));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("closes only the card from its Close, leaving the search open", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { row } = await searchPeopleRow();
    fireEvent.click(row, { detail: 1 });
    const card = await screen.findByTestId("profile-preview");

    fireEvent.click(within(card).getByRole("button", { name: "Close profile preview" }), { detail: 1 });

    await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
    // The identity gets its focus back; landing there must not reopen the card.
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(screen.queryByTestId("profile-preview")).toBeNull();
    expect(screen.getByRole("search")).toBeTruthy();
    expect(screen.getByTestId("route").textContent).toBe("/chats");
  });

  it("closes the card first and the search on the next Escape", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { row } = await searchPeopleRow();
    fireEvent.click(row, { detail: 1 });
    await screen.findByTestId("profile-preview");

    fireEvent.keyDown(row, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("profile-preview")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(screen.queryByTestId("profile-preview")).toBeNull();
    expect(screen.getByRole("search")).toBeTruthy();

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("opens the person card on a fine-pointer rest and still navigates on click", async () => {
    io.pointer.fine = true;
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { row } = await searchPeopleRow();

    fireEvent.pointerOver(row.closest(".fb-profile-preview-trigger")!, { pointerType: "mouse" });
    expect(await screen.findByTestId("profile-preview")).toBeTruthy();
    // A rest is not a tap: the search field keeps focus.
    expect(screen.getByTestId("profile-preview").contains(document.activeElement)).toBe(false);

    fireEvent.click(row, { detail: 1 });
    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/u/amira"));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("keeps the direct destination for a keyboard activation", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { row } = await searchPeopleRow();

    fireEvent.click(row, { detail: 0 });

    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/u/amira"));
    expect(screen.queryByTestId("profile-preview")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("searches chats on the chats tab", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([chatMessage]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search chats" });
    fireEvent.change(field, { target: { value: "library" } });

    const row = await within(overlay).findByRole("link", { name: /Amira Saleh/ });
    expect(row.getAttribute("href")).toBe("/chats/conversation-1");
    expect(row.textContent).toContain("See you at the library");
    await waitFor(() => expect(io.searchMessagingHistory).toHaveBeenCalledWith("searcher", "library", 40));
    // People come from the conversation list, never the global directory.
    expect(io.searchPeople).not.toHaveBeenCalled();

    // The message path ran; the feed and NL extraction did not.
    expect(io.fetchFeed).not.toHaveBeenCalled();
    expect(io.extract).not.toHaveBeenCalled();

    // The chat scope shows no report filter controls, but keeps Close.
    expect(within(overlay).queryByRole("button", { name: /Advanced search/ })).toBeNull();
    expect(within(overlay).queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(within(overlay).queryByRole("group", { name: "Advanced search" })).toBeNull();
    expect(within(overlay).getByRole("button", { name: "Close search" })).toBeTruthy();
  });

  it("names a matched file message by its display name, never the stored marker", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    const marker = encodeChatFileMarker({
      key: "files/searcher/conversation-1/lease", name: "lease agreement.pdf", mime: "application/pdf", byteSize: 12, kind: "pdf",
    });
    io.searchMessagingHistory.mockResolvedValue([
      { ...chatMessage, id: "message-file", body: `${marker}\nRenewal copy` },
    ]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "lease" } });

    // The row names the real file and carries its readable caption; the encoded
    // marker that is actually stored is never painted.
    expect(await within(overlay).findByText("lease agreement.pdf · Renewal copy")).toBeTruthy();
    expect(within(overlay).queryByText(/norfold-file/)).toBeNull();
  });

  it("keeps one mode's results at a time and preserves the query across the switch", async () => {
    io.conversations = [chatConversation, { conversationId: "conversation-2", peerId: "peer-2" }];
    io.identities = new Map([
      ["peer-1", peerIdentity],
      ["peer-2", { id: "peer-2", username: matchingPerson.username, displayName: matchingPerson.displayName, avatarUrl: null }],
    ]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([chatMessage]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "bilal" } });

    // Messages is the default mode: the message group is shown, People is not.
    const messageRow = await within(overlay).findByRole("link", { name: /See you at the library/ });
    expect(messageRow.getAttribute("href")).toBe("/chats/conversation-1");
    expect(within(overlay).queryByRole("heading", { name: "People" })).toBeNull();

    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    // The same typed query now reads the connected peers; no message rows leak
    // into the People result set and the field is not cleared.
    const personRow = await within(overlay).findByRole("link", { name: /Bilal Haddad/ });
    expect(personRow.getAttribute("href")).toBe("/u/bilal");
    expect(within(overlay).queryByRole("link", { name: /See you at the library/ })).toBeNull();
    expect(within(overlay).getByRole("searchbox", { name: "Search people" })).toHaveProperty("value", "bilal");
    const headings = within(overlay).getAllByRole("heading", { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["People"]);
    // The global people directory is never consulted in chat.
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("opens each surface in its own mode instead of carrying People across pages", async () => {
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    expect(within(overlay).getByRole("searchbox", { name: "Search people" })).toBeTruthy();

    // Leaving the page closes this surface; the next one is a different search.
    fireEvent.click(screen.getByRole("button", { name: "Leave this page" }));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());

    const { overlay: mine } = await openSearch();
    // My reports offers reports only, so People must not be the selected mode
    // (that would leave the page with no searchable collection at all).
    expect(within(mine).queryByRole("button", { name: "People" })).toBeNull();
    expect(within(mine).queryByRole("button", { name: "Reports" })).toBeNull();
    const field = within(mine).getByRole("searchbox", { name: "Search reports" });
    fireEvent.change(field, { target: { value: "wallet" } });
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalled());
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("shows only the People group when People is selected in chat", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    const personRow = await within(overlay).findByRole("link", { name: /Amira Saleh/ });
    expect(personRow.getAttribute("href")).toBe("/u/amira");

    // One selected result set: no Messages heading, no empty section.
    const headings = within(overlay).getAllByRole("heading", { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["People"]);
    expect(within(overlay).queryByRole("heading", { name: "Messages" })).toBeNull();
    expect(overlay.querySelectorAll(".fb-search-group")).toHaveLength(1);
  });

  it("waits for chat labels before claiming no chat people match", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map();
    const labels = deferred<Map<string, typeof peerIdentity>>();
    io.fetchIdentities.mockReturnValue(labels.promise);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    // The peer set is known and connected, but its labels are still out: that is
    // loading, not "no one matched".
    expect(await within(overlay).findByText("Searching…")).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();

    await act(async () => { labels.resolve(new Map([["peer-1", peerIdentity]])); });
    expect(await within(overlay).findByRole("link", { name: /Amira Saleh/ })).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();
  });

  it("reports a chat label failure, keeps cached matches, and retries", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Map([["peer-1", peerIdentity]]));
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    // Cached names still match; the read failure is reported instead of the
    // peer set looking empty.
    expect(await within(overlay).findByRole("link", { name: /Amira Saleh/ })).toBeTruthy();
    expect(await within(overlay).findByText("Couldn't load chat names. Check your connection and try again.")).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();

    fireEvent.click(within(overlay).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(
      within(overlay).queryByText("Couldn't load chat names. Check your connection and try again."),
    ).toBeNull());
    expect(within(overlay).getByRole("link", { name: /Amira Saleh/ })).toBeTruthy();
  });

  it("keeps Chat People loading while the same account's runtime is still opening", async () => {
    // Same account, runtime still reading its local index: conversations are
    // empty and every known label resolved, but that is not proof nobody
    // matched, so the People result must wait instead of claiming none.
    io.status = "opening";
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    expect(await within(overlay).findByText("Searching…")).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();

    // Messages body search is not gated on the runtime open: an empty loaded
    // history is its own honest empty state.
    fireEvent.click(within(overlay).getByRole("button", { name: "Messages" }));
    expect(await within(overlay).findByText("No messages found")).toBeTruthy();
  });

  it("finds only connected conversation partners in chat, never the global directory", async () => {
    // peer-1 is connected (no cached projection); peer-request has an explicit
    // REQUEST projection; the directory would also return a stranger.
    io.conversations = [
      chatConversation,
      { conversationId: "conversation-request", peerId: "peer-request", cachedProjection: { mode: "REQUEST" } },
    ];
    io.identities = new Map([
      ["peer-1", peerIdentity],
      ["peer-request", { id: "peer-request", username: "requested", displayName: "Requested Amira", avatarUrl: null }],
    ]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    io.searchMessagingHistory.mockResolvedValue([]);
    io.searchPeople.mockResolvedValue({ items: [globalPerson], nextCursor: null });
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "ami" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    // The connected peer whose label matches appears.
    const connected = await within(overlay).findByRole("link", { name: /Amira Saleh/ });
    expect(connected.getAttribute("href")).toBe("/u/amira");
    // The explicit REQUEST peer is not connected; the stranger is not a peer.
    expect(within(overlay).queryByText("Requested Amira")).toBeNull();
    expect(within(overlay).queryByText("Amira Global")).toBeNull();
    // The global people directory is never consulted inside chat.
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("keeps a one-character People match and adds only people already visible", async () => {
    // The RPC can answer an exact username at one character. Name and
    // username-prefix matches need two, so the short answer is completed only
    // from people the viewer can already see, and the surface says why.
    const exact = { id: "exact-1", username: "r", displayName: "Rae", avatarUrl: null } as SearchedProfile;
    io.searchPeople.mockResolvedValue({ items: [exact], nextCursor: null });
    io.conversations = [{ conversationId: "conversation-peer", peerId: "peer-2" }];
    io.identities = new Map([["peer-2", { id: "peer-2", username: "river", displayName: "River Lee", avatarUrl: null }]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "r" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    expect(await within(overlay).findByRole("link", { name: /Rae/ })).toBeTruthy();
    expect(await within(overlay).findByRole("link", { name: /River Lee/ })).toBeTruthy();
    expect(io.searchPeople).toHaveBeenCalledWith("r", expect.objectContaining({ limit: 8 }));
    expect(within(overlay).getByTestId("search-people-short-hint").textContent)
      .toMatch(/at least two characters/i);
  });

  it("does not claim no people found for a short query with only a partial dataset", async () => {
    io.searchPeople.mockResolvedValue({ items: [], nextCursor: null });
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "r" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    expect(await within(overlay).findByText(/No exact username matched/)).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();
    expect(within(overlay).queryByText(/No people found in your chats and recent reports/)).toBeNull();
  });

  it("surfaces a short-query suggestion failure instead of a false no-match", async () => {
    io.searchPeople.mockResolvedValue({ items: [], nextCursor: null });
    io.fetchFeed.mockRejectedValue(new Error("offline"));
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "r" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    expect(await within(overlay).findByText("Couldn't load people from your chats and recent reports.")).toBeTruthy();
    expect(within(overlay).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();
  });

  it("shows People input guidance for a bare @ in chat too", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "@" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    expect(await within(overlay).findByText("Type a name or username to search people.")).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();
  });

  it("does not stash or navigate on Enter for an incomplete People query", async () => {
    render(<Harness />);
    const { overlay } = await openSearch();
    const field = within(overlay).getByRole("searchbox", { name: "Search reports" });
    fireEvent.change(field, { target: { value: "@" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    fireEvent.keyDown(field, { key: "Enter" });

    expect(screen.getByTestId("route").textContent).toBe("/");
    expect(screen.getByRole("search")).toBeTruthy();
    expect(localStorage.getItem("norfold-search-recent:searcher")).toBeNull();
  });

  it("treats a bare @ as an unfinished People query, not a no-match", async () => {
    render(<Harness />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "@" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    expect(await within(overlay).findByText("Type a name or username to search people.")).toBeTruthy();
    expect(within(overlay).queryByText("No people found")).toBeNull();
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("matches chat people through an @username exactly like the directory", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "@amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    const row = await within(overlay).findByRole("link", { name: /Amira Saleh/ });
    expect(row.getAttribute("href")).toBe("/u/amira");
  });

  it("keeps a peer whose cached REQUEST was superseded by the live projection", async () => {
    io.conversations = [{ conversationId: "conversation-req", peerId: "peer-req", cachedProjection: { mode: "REQUEST" } }];
    io.projections = {
      "conversation-req": { conversationId: "conversation-req", peerId: "peer-req", mode: "CONNECTED", request: "NONE", ownBlocked: false },
    };
    io.identities = new Map([["peer-req", { id: "peer-req", username: "req", displayName: "Now Connected", avatarUrl: null }]]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "connected" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));

    const row = await within(overlay).findByRole("link", { name: /Now Connected/ });
    expect(row.getAttribute("href")).toBe("/u/req");
  });

  it("says no messages or no people match, depending on the selected mode", async () => {
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "zzzz" } });

    // Messages is the default mode.
    expect(await within(overlay).findByText("No messages found")).toBeTruthy();

    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    expect(await within(overlay).findByText("No people found")).toBeTruthy();
    expect(within(overlay).queryByText("No messages found")).toBeNull();
  });

  it("asks a signed-out chat reader to sign in for chats and people", async () => {
    io.user = null;
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "library" } });
    expect(await within(overlay).findByText("Sign in to search chats and people.")).toBeTruthy();
    expect(io.searchMessagingHistory).not.toHaveBeenCalled();
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("keeps the reports path outside the chats tab", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search reports" });
    fireEvent.change(field, { target: { value: "wallet" } });

    expect(await within(overlay).findByText("Blue wallet near the library")).toBeTruthy();
    // Reports is the selected Home mode, so no People result set is shown and
    // people discovery is not asked.
    expect(within(overlay).queryByRole("heading", { name: "People" })).toBeNull();
    expect(io.searchPeople).not.toHaveBeenCalled();
    expect(within(overlay).getByRole("button", { name: "Advanced search" })).toBeTruthy();
    expect(io.searchMessagingHistory).not.toHaveBeenCalled();
  });

  it("groups reports under a named heading in Reports mode and never mixes in People", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    const reportRow = await within(overlay).findByRole("link", { name: /Blue wallet near the library/ });

    // Reports is the only selected group; the People mode is not mixed in even
    // when the directory would return someone.
    const headings = within(overlay).getAllByRole("heading", { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Reports"]);
    expect(headings[0]!.closest("section")?.contains(reportRow)).toBe(true);
    expect(within(overlay).queryByRole("heading", { name: "People" })).toBeNull();
    expect(io.searchPeople).not.toHaveBeenCalled();
  });

  it("renders only the Reports group outside chat, with no People section", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    await within(overlay).findByRole("link", { name: /Blue wallet near the library/ });

    // Only the non-empty group survives; no empty People heading or section.
    const headings = within(overlay).getAllByRole("heading", { level: 3 });
    expect(headings.map((heading) => heading.textContent)).toEqual(["Reports"]);
    expect(within(overlay).queryByRole("heading", { name: "People" })).toBeNull();
    expect(overlay.querySelectorAll(".fb-search-group")).toHaveLength(1);
  });

  it("searches reports from My reports without widening the report half", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness initialPath="/my" />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search reports" });
    fireEvent.change(field, { target: { value: "wallet" } });

    expect(await within(overlay).findByText("Blue wallet near the library")).toBeTruthy();
    // My Reports is a fixed scope: no mode selector, no People option.
    expect(within(overlay).queryByRole("button", { name: "Reports" })).toBeNull();
    expect(within(overlay).queryByRole("button", { name: "People" })).toBeNull();
    // The report half stays the reader's own, and people are not searched here.
    expect(io.fetchFeed).toHaveBeenCalledWith(expect.objectContaining({ q: "wallet", userId: "searcher" }));
    expect(io.searchPeople).not.toHaveBeenCalled();
    expect(within(overlay).queryByRole("heading", { name: "People" })).toBeNull();
  });

  it("keeps scope=mine when Enter opens the full results page from My reports", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness initialPath="/my" />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search reports" });
    fireEvent.change(field, { target: { value: "wallet" } });
    await within(overlay).findByText("Blue wallet near the library");

    fireEvent.keyDown(field, { key: "Enter" });

    // The full page is the same ownership boundary, not the public feed.
    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/search?q=wallet&scope=mine"));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("focuses the first chat result on Enter instead of leaving the tab", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.searchMessagingHistory.mockResolvedValue([chatMessage]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search chats" });
    fireEvent.change(field, { target: { value: "library" } });
    const row = await within(overlay).findByRole("link", { name: /Amira Saleh/ });

    fireEvent.keyDown(field, { key: "Enter" });

    expect(document.activeElement).toBe(row);
    expect(screen.getByTestId("route").textContent).toBe("/chats");
    expect(screen.getByRole("search")).toBeTruthy();
  });

  it("links a chat result to its conversation and names it in the row", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    io.searchMessagingHistory.mockResolvedValue([chatMessage]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "library" } });
    const row = await within(overlay).findByRole("link", { name: /See you at the library/ });

    expect(row.getAttribute("href")).toBe("/chats/conversation-1");
    expect(row.textContent).toContain("Amira Saleh");
    expect(row.textContent).not.toContain("conversation-1");
    const snippet = row.querySelector(".fb-gsearch-row-chatsnippet");
    expect(snippet?.getAttribute("dir")).toBe("auto");
  });

  it("groups chat hits into one card per peer keyed by identity, not display name", async () => {
    io.conversations = [
      { conversationId: "conversation-1", peerId: "peer-1" },
      { conversationId: "conversation-2", peerId: "peer-2" },
    ];
    // Both peers are named Sam; the stable peer id must still keep them apart.
    io.identities = new Map([
      ["peer-1", { id: "peer-1", username: "amira", displayName: "Sam", avatarUrl: null }],
      ["peer-2", { id: "peer-2", username: "bilal", displayName: "Sam", avatarUrl: null }],
    ]);
    io.fetchIdentities.mockResolvedValue(io.identities);
    const message = (id: string, conversationId: string, authorId: string, body: string) => ({
      id, conversationId, authorId, recipientId: "searcher", body, messageType: "TEXT", createdAt: 1,
    } as StoredHumanMessage);
    io.searchMessagingHistory.mockResolvedValue([
      message("m1", "conversation-1", "peer-1", "first library note"),
      message("m2", "conversation-1", "peer-1", "second library note"),
      message("m3", "conversation-2", "peer-2", "third library note"),
    ]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "library" } });
    await waitFor(() => expect(within(overlay).getAllByTestId("search-peer-card")).toHaveLength(2));

    const cards = within(overlay).getAllByTestId("search-peer-card");
    expect(cards[0]!.textContent).toContain("first library note");
    expect(cards[0]!.textContent).toContain("second library note");
    expect(cards[0]!.textContent).not.toContain("third library note");
    expect(cards[1]!.textContent).toContain("third library note");
    expect(cards[1]!.textContent).not.toContain("first library note");
    expect(within(overlay).getAllByRole("heading", { level: 3 })).toHaveLength(1);
  });

  it("offers Reports and People on Home, defaults to Reports, and searches only the selected type", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    io.searchPeople.mockResolvedValue({ items: [globalPerson], nextCursor: null });
    render(<Harness />);
    const { overlay } = await openSearch();

    const reportsButton = within(overlay).getByRole("button", { name: "Reports" });
    const peopleButton = within(overlay).getByRole("button", { name: "People" });
    expect(reportsButton.getAttribute("aria-pressed")).toBe("true");
    expect(peopleButton.getAttribute("aria-pressed")).toBe("false");

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "amira" } });
    await within(overlay).findByText("Blue wallet near the library");
    expect(within(overlay).queryByRole("heading", { name: "People" })).toBeNull();
    expect(io.searchPeople).not.toHaveBeenCalled();

    fireEvent.click(peopleButton);

    // The same typed word now reads people discovery, including unconnected
    // people, while the report row leaves the selected result set.
    const personRow = await within(overlay).findByRole("link", { name: /Amira Global/ });
    expect(personRow.getAttribute("href")).toBe("/u/amira_global");
    expect(within(overlay).queryByText("Blue wallet near the library")).toBeNull();
    expect(within(overlay).getByRole("searchbox", { name: "Search people" })).toHaveProperty("value", "amira");
    expect(within(overlay).getByRole("button", { name: "People" }).getAttribute("aria-pressed")).toBe("true");
    expect(io.searchPeople).toHaveBeenCalledWith("amira", expect.objectContaining({ limit: 8 }));
  });

  it("sends Home People Enter to the People directory with the query", async () => {
    io.searchPeople.mockResolvedValue({ items: [globalPerson], nextCursor: null });
    render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    await within(overlay).findByRole("link", { name: /Amira Global/ });

    fireEvent.keyDown(within(overlay).getByRole("searchbox", { name: "Search people" }), { key: "Enter" });

    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/search?scope=people&people=amira"));
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("opens the People directory in People mode with no Reports option", async () => {
    io.searchPeople.mockResolvedValue({ items: [globalPerson], nextCursor: null });
    render(<Harness initialPath="/search?scope=people" />);
    const { overlay } = await openSearch();

    expect(within(overlay).queryByRole("button", { name: "Reports" })).toBeNull();
    expect(within(overlay).queryByRole("button", { name: "People" })).toBeNull();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search people" }), { target: { value: "amira" } });

    const row = await within(overlay).findByRole("link", { name: /Amira Global/ });
    expect(row.getAttribute("href")).toBe("/u/amira_global");
    expect(io.fetchFeed).not.toHaveBeenCalled();
  });

  it("searches the complete Recovered collection and never widens to the feed", async () => {
    const recoveredPost = {
      ...report,
      id: "recovered-1",
      title: "Recovered blue wallet",
      eventDate: "2026-01-02",
      createdAt: "2026-01-02T00:00:00.000Z",
    } as unknown as PostItem;
    const publicPost = {
      ...report,
      id: "public-1",
      title: "Blue wallet somewhere public",
      eventDate: "2026-01-03",
      createdAt: "2026-01-03T00:00:00.000Z",
    } as unknown as PostItem;
    io.listMyRecoveries.mockResolvedValue([
      { returnId: "r1", lostPostId: "recovered-1", counterpartUserId: null, externalHelper: false, recoveredAt: "2026-01-05", myRating: null, counterpartRating: null },
      { returnId: "r2", lostPostId: "gone-1", counterpartUserId: null, externalHelper: false, recoveredAt: "2026-01-05", myRating: null, counterpartRating: null },
    ]);
    io.fetchPost.mockImplementation(async (id: string) => {
      if (id === "recovered-1") return recoveredPost;
      // A report that is genuinely gone: dropped, not a retryable failure.
      throw new ApiError("Post not found", 404);
    });
    io.fetchFeed.mockResolvedValue({ items: [publicPost], nextCursor: null, total: 1 });
    render(<Harness initialPath="/recovered" />);
    const { overlay } = await openSearch();

    expect(within(overlay).queryByRole("button", { name: "People" })).toBeNull();
    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search recovered items" }), { target: { value: "blue wallet" } });

    expect(await within(overlay).findByText("Recovered blue wallet")).toBeTruthy();
    // A public report is not a recovery, and the feed is never the source here.
    expect(within(overlay).queryByText("Blue wallet somewhere public")).toBeNull();
    expect(io.fetchFeed).not.toHaveBeenCalled();
    expect(within(overlay).getByRole("heading", { name: "Recovered items" })).toBeTruthy();
  });

  it("searches only the account's liked and disliked collection and opens it on Enter", async () => {
    const liked = {
      ...report,
      id: "liked-1",
      title: "Liked blue wallet",
      reactionSummary: { counts: { LOVE: 1 }, myReaction: "LOVE", total: 1 },
    } as unknown as PostItem;
    const disliked = {
      ...report,
      id: "disliked-1",
      title: "Disliked blue phone",
      reactionSummary: { counts: { DISLIKE: 1 }, myReaction: "DISLIKE", total: 1 },
    } as unknown as PostItem;
    io.fetchMyReactions.mockResolvedValue({ items: [liked, disliked], nextCursor: null, total: 2 });
    render(<Harness initialPath="/reactions" />);
    const { overlay } = await openSearch();

    // Fixed scope: no mode selector.
    expect(within(overlay).queryByRole("button", { name: "People" })).toBeNull();
    const field = within(overlay).getByRole("searchbox", { name: "Search liked and disliked" });
    fireEvent.change(field, { target: { value: "wallet" } });

    expect(await within(overlay).findByText("Liked blue wallet")).toBeTruthy();
    expect(await within(overlay).findByText("Disliked blue phone")).toBeTruthy();
    // Each row carries the caller's own reaction.
    expect(within(overlay).getAllByTestId("search-reaction-badge")).toHaveLength(2);
    // The collection reader is the only source; neither the public feed nor
    // people discovery is consulted.
    expect(io.fetchMyReactions).toHaveBeenCalledWith(expect.objectContaining({ reactions: "both", q: "wallet" }));
    expect(io.fetchFeed).not.toHaveBeenCalled();
    expect(io.searchPeople).not.toHaveBeenCalled();

    // Enter opens the in-scope full-results page with the same query.
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/reactions?q=wallet"));
  });

  it("drops a prior session's reaction rows when the auth session changes", async () => {
    const liked = { ...report, id: "liked-1", title: "Liked blue wallet" } as unknown as PostItem;
    const secondAnswer = deferred<{ items: PostItem[]; nextCursor: null; total: number }>();
    io.fetchMyReactions
      .mockResolvedValueOnce({ items: [liked], nextCursor: null, total: 1 })
      .mockImplementationOnce(() => secondAnswer.promise)
      .mockResolvedValue({ items: [], nextCursor: null, total: 0 });
    const view = render(<Harness initialPath="/reactions" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search liked and disliked" }), { target: { value: "wallet" } });
    await within(overlay).findByText("Liked blue wallet");

    io.session = "session-b";
    view.rerender(<Harness initialPath="/reactions" />);
    const current = screen.getByRole("search");

    // The first session's answer is not the second session's collection.
    expect(within(current).queryByText("Liked blue wallet")).toBeNull();
    secondAnswer.resolve({ items: [], nextCursor: null, total: 0 });
    await waitFor(() => expect(within(current).queryByText("Liked blue wallet")).toBeNull());
  });

  it("drops a report answer that lands after the mode switched to People", async () => {
    let answerFeed!: (page: { items: PostItem[]; nextCursor: null; total: number }) => void;
    io.fetchFeed.mockImplementation(() => new Promise((resolve) => { answerFeed = resolve; }));
    io.searchPeople.mockResolvedValue({ items: [globalPerson], nextCursor: null });
    render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search reports" }), { target: { value: "amira" } });
    await waitFor(() => expect(io.fetchFeed).toHaveBeenCalled());

    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    const personRow = await within(overlay).findByRole("link", { name: /Amira Global/ });
    expect(personRow).toBeTruthy();

    answerFeed({ items: [report], nextCursor: null, total: 1 });
    await waitFor(() => expect(within(overlay).queryByText("Blue wallet near the library")).toBeNull());
  });

  it("keeps Enter inside a fixed scope and focuses its first result", async () => {
    const recoveredPost = {
      ...report,
      id: "recovered-1",
      title: "Recovered blue wallet",
      eventDate: "2026-01-02",
      createdAt: "2026-01-02T00:00:00.000Z",
    } as unknown as PostItem;
    io.listMyRecoveries.mockResolvedValue([
      { returnId: "r1", lostPostId: "recovered-1", counterpartUserId: null, externalHelper: false, recoveredAt: "2026-01-05", myRating: null, counterpartRating: null },
    ]);
    io.fetchPost.mockResolvedValue(recoveredPost);
    render(<Harness initialPath="/recovered" />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search recovered items" });
    fireEvent.change(field, { target: { value: "blue wallet" } });
    const row = await within(overlay).findByRole("link", { name: /Recovered blue wallet/ });

    fireEvent.keyDown(field, { key: "Enter" });

    expect(document.activeElement).toBe(row);
    expect(screen.getByTestId("route").textContent).toBe("/recovered");
    expect(screen.getByRole("search")).toBeTruthy();
  });

  it("hides a prior page's report hit the moment the route changes while open", async () => {
    io.fetchFeed.mockResolvedValue({ items: [report], nextCursor: null, total: 1 });
    render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    await within(overlay).findByText("Blue wallet near the library");

    fireEvent.click(screen.getByRole("button", { name: "Leave this page" }));

    // The entry page's rows cannot paint under the destination while the
    // surface animates out; the destination here is My Reports, not Home.
    await waitFor(() => expect(screen.getByTestId("route").textContent).toBe("/my"));
    expect(screen.queryByText("Blue wallet near the library")).toBeNull();
    await waitFor(() => expect(screen.queryByRole("search")).toBeNull());
  });

  it("drops a prior session's report rows when the auth session changes", async () => {
    const secondAnswer = deferred<{ items: PostItem[]; nextCursor: null; total: number }>();
    io.fetchFeed
      .mockResolvedValueOnce({ items: [report], nextCursor: null, total: 1 })
      .mockImplementationOnce(() => secondAnswer.promise);
    const view = render(<Harness />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox"), { target: { value: "wallet" } });
    await within(overlay).findByText("Blue wallet near the library");

    io.session = "session-b";
    view.rerender(<Harness />);
    const current = screen.getByRole("search");

    // The first session's answer is not the second session's result set.
    expect(within(current).queryByText("Blue wallet near the library")).toBeNull();
    secondAnswer.resolve({ items: [], nextCursor: null, total: 0 });
    await waitFor(() => expect(within(current).queryByText("Blue wallet near the library")).toBeNull());
  });

  it("drops a chat People match as soon as the typed name changes", async () => {
    io.conversations = [chatConversation];
    io.identities = new Map([["peer-1", peerIdentity]]);
    render(<Harness initialPath="/chats" />);
    const { overlay } = await openSearch();

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search chats" }), { target: { value: "amira" } });
    fireEvent.click(within(overlay).getByRole("button", { name: "People" }));
    await within(overlay).findByRole("link", { name: /Amira Saleh/ });

    fireEvent.change(within(overlay).getByRole("searchbox", { name: "Search people" }), { target: { value: "zzz" } });

    // Live in-memory narrowing: the prior term's row is gone at once, not after
    // the network debounce.
    expect(within(overlay).queryByRole("link", { name: /Amira Saleh/ })).toBeNull();
  });

  it("narrows Recovered from the live field and keeps every matching row reachable", async () => {
    const wallets = Array.from({ length: 6 }, (_, index) => ({
      ...report,
      id: `recovered-wallet-${index}`,
      title: `Recovered wallet ${index}`,
      eventDate: "2026-01-02",
      createdAt: "2026-01-02T00:00:00.000Z",
    } as unknown as PostItem));
    const scarf = {
      ...report,
      id: "recovered-scarf",
      title: "Recovered red scarf",
      // `report` carries the wallet category, which is a matched field; the
      // scarf must not match "wallet" through an inherited category.
      category: "SCARVES",
      eventDate: "2026-01-03",
      createdAt: "2026-01-03T00:00:00.000Z",
    } as unknown as PostItem;
    const all = [...wallets, scarf];
    io.listMyRecoveries.mockResolvedValue(all.map((post, index) => ({
      returnId: `r${index}`,
      lostPostId: post.id,
      counterpartUserId: null,
      externalHelper: false,
      recoveredAt: "2026-01-05",
      myRating: null,
      counterpartRating: null,
    })));
    io.fetchPost.mockImplementation(async (id: string) => all.find((post) => post.id === id)!);
    render(<Harness initialPath="/recovered" />);
    const { overlay } = await openSearch();

    const field = within(overlay).getByRole("searchbox", { name: "Search recovered items" });
    fireEvent.change(field, { target: { value: "wallet" } });

    // Every match renders; a fixed scope has no wider page for the sixth row.
    await within(overlay).findByText("Recovered wallet 5");
    expect(within(overlay).getAllByText(/^Recovered wallet \d$/)).toHaveLength(6);
    expect(within(overlay).queryByText("Recovered red scarf")).toBeNull();

    fireEvent.change(field, { target: { value: "scarf" } });

    // The previous term's rows leave on the live keystroke, not after 220ms.
    expect(within(overlay).queryByText("Recovered wallet 0")).toBeNull();
    expect(within(overlay).getByText("Recovered red scarf")).toBeTruthy();
  });
});
