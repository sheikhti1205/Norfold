// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostItem, PublicProfile as PublicProfileShape } from "@norfold/shared";

const { fetchPublicProfileMock, fetchFeedMock, authState, submitReport, fetchReputationTierMock, messagingState } = vi.hoisted(() => ({
  fetchPublicProfileMock: vi.fn(),
  fetchFeedMock: vi.fn(),
  authState: { user: { id: "reader" } as { id: string } | null },
  submitReport: vi.fn(),
  fetchReputationTierMock: vi.fn().mockResolvedValue("NORMAL"),
  messagingState: { accountId: "reader", status: "ready", localReady: true, revision: 1,
    currentProjections: {} as Record<string, unknown> | null, displayProjections: undefined as Record<string, unknown> | null | undefined,
    conversations: [] as unknown[] },
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: authState.user }), useOptionalAuth: () => ({ user: authState.user }) }));
vi.mock("../services/moderation", async (original) => ({
  ...await original<typeof import("../services/moderation")>(), submitReport,
}));

vi.mock("../services/profile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/profile")>();
  return { ...actual, fetchPublicProfile: fetchPublicProfileMock };
});
vi.mock("../services/posts", () => ({ fetchFeed: fetchFeedMock }));
vi.mock("../services/trust", () => ({
  fetchReputationTier: fetchReputationTierMock,
  REPUTATION_TIER_LABELS: { NEW: "New", NORMAL: "Established", TRUSTED: "Trusted" },
}));
// The conversation-aware profile is gated on a live projection. This fake store
// keeps every other test on the same "no conversation" answer it had before.
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => messagingState }));

import { PublicProfile } from "./PublicProfile";
import { ApiError } from "../services/session";

// jsdom's default is 1024px, which `useWideViewport` reads as wide.
const DEFAULT_INNER_WIDTH = window.innerWidth;
function setViewportWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
}

const profile: PublicProfileShape = {
  id: "u2",
  username: "owner",
  emailVerified: true,
  phoneVerified: true,
  avatarUrl: null,
  displayName: "Owner Name",
  bio: "I return lost things",
  locationLabel: "Dhaka",
  createdAt: "2026-01-05T00:00:00.000Z",
};

const post: PostItem = {
  id: "p1",
  userId: "u2",
  author: profile,
  type: "FOUND",
  title: "Found a wallet",
  description: "Brown leather wallet near the park.",
  category: "Bags & Wallets",
  status: "OPEN",
  eventDate: "2026-01-02",
  latitude: null,
  longitude: null,
  locationLabel: "Dhaka",
  youtubeUrl: null,
  attachments: [],
  likeCount: 0,
  dislikeCount: 0,
  ratingAvg: null,
  ratingCount: 0,
  commentCount: 0,
  createdAt: "2026-01-05T00:00:00.000Z",
  updatedAt: "2026-01-05T00:00:00.000Z",
};

function renderRoute(username = "owner") {
  return render(
    <MemoryRouter initialEntries={[`/u/${username}`]}>
      <Routes>
        <Route path="/u/:username" element={<PublicProfile />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => { cleanup(); setViewportWidth(DEFAULT_INNER_WIDTH); });

beforeEach(() => {
  vi.clearAllMocks();
  authState.user = { id: "reader" };
  messagingState.currentProjections = {};
  messagingState.displayProjections = undefined;
  submitReport.mockResolvedValue({ reportId: "receipt" });
  fetchPublicProfileMock.mockResolvedValue(profile);
  fetchFeedMock.mockResolvedValue({ items: [post], nextCursor: null, total: 1 });
  fetchReputationTierMock.mockResolvedValue("NORMAL");
});

describe("PublicProfile", () => {
  it("retries a transient profile failure", async () => {
    fetchPublicProfileMock.mockRejectedValueOnce(new Error("network failure")).mockResolvedValueOnce(profile);
    renderRoute();
    expect(await screen.findByText("That profile could not be loaded. Please try again.")).toBeTruthy();
    const retry = screen.getByRole("button", { name: "Try again" });
    expect(retry.className).toContain("min-h-[48px]");
    expect(retry.className).toContain("min-w-[48px]");
    fireEvent.click(retry);
    expect(await screen.findByRole("region", { name: "Public profile" })).toBeTruthy();
  });

  it("does not offer retry for a missing profile", async () => {
    fetchPublicProfileMock.mockRejectedValueOnce(new ApiError("private", 404));
    renderRoute();
    expect(await screen.findByText("That profile could not be found.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
  it("reports the loaded user through the profile overflow and canonical sheet", async () => {
    renderRoute();
    const header = within(await screen.findByRole("region", { name: "Public profile" }));
    // The profile header and embedded peer-contact card compose the same
    // canonical safety owner; exercise the header's first overflow here.
    fireEvent.click(header.getAllByRole("button", { name: "More profile actions" })[0]!);
    fireEvent.click(screen.getByRole("menuitem", { name: "Report user" }));
    fireEvent.click(screen.getByRole("radio", { name: /harassment/i }));
    fireEvent.click(screen.getByRole("button", { name: "Send report" }));
    await screen.findByTestId("report-receipt");
    expect(submitReport).toHaveBeenCalledWith(
      { targetType: "USER", targetId: "u2", reason: "HARASSMENT", detail: null },
      expect.any(AbortSignal),
    );
  });

  it("does not offer profile safety actions for self or guests", async () => {
    authState.user = null;
    const view = renderRoute();
    await screen.findByText("Owner Name");
    expect(within(screen.getByRole("region", { name: "Public profile" })).queryByRole("button", { name: "More profile actions" })).toBeNull();
    view.unmount();
    authState.user = { id: "u2" };
    renderRoute();
    await screen.findByText("Owner Name");
    expect(within(screen.getByRole("region", { name: "Public profile" })).queryByRole("button", { name: "More profile actions" })).toBeNull();
  });
  it("loads the profile by the route handle", async () => {
    renderRoute("owner");
    await waitFor(() => expect(fetchPublicProfileMock).toHaveBeenCalledWith("owner"));
  });

  it("shows the public identity: display name, @username, bio, location, join date", async () => {
    renderRoute();
    expect(await screen.findByText("Owner Name")).toBeTruthy();
    expect(screen.getByText("@owner")).toBeTruthy();
    expect(screen.getByText("I return lost things")).toBeTruthy();
    expect(screen.getByText("Dhaka")).toBeTruthy();
    expect(screen.getByText(/joined/i)).toBeTruthy();
  });

  it("splits identity and reports into the wide canvas's two panes", async () => {
    renderRoute();
    expect(await screen.findByRole("region", { name: "Public profile" })).toBeTruthy();
    expect(await screen.findByText("Found a wallet")).toBeTruthy();
    expect(document.querySelector(".fb-settings-page.fb-profile-wide")).toBeTruthy();
    const panes = document.querySelectorAll(".fb-profile-wide-pane");
    expect(panes).toHaveLength(2);
    // Identity first, reports second: the DOM order is the stacked order below
    // the 840px breakpoint.
    expect(panes[0]!.contains(screen.getByRole("region", { name: "Public profile" }))).toBe(true);
    const reports = screen.getByText("Found a wallet").closest(".fb-settings-group");
    expect(reports).toBeTruthy();
    expect(panes[1]!.contains(reports!)).toBe(true);
  });

  it("shows verification badges for the flags the profile reports", async () => {
    renderRoute();
    // One canonical badge next to the name; the old pair of status pills was
    // duplicate identity chrome.
    expect(await screen.findByRole("img", { name: "Email and phone verified" })).toBeTruthy();
  });

  it("renders the canonical avatar fallback and never a broken image", async () => {
    renderRoute();
    await screen.findByText("Owner Name");
    expect(screen.getByText("OW")).toBeTruthy();
  });

  it("shows verification flags from the public profile without contact fields", async () => {
    renderRoute();
    await screen.findByText("Owner Name");
    expect(screen.getByRole("img", { name: "Email and phone verified" })).toBeTruthy();
    expect(Object.keys(profile)).not.toContain("email");
    expect(Object.keys(profile)).not.toContain("phone");
  });

  it("links that user's public reports through the existing feed API", async () => {
    renderRoute();
    expect(await screen.findByText("Found a wallet")).toBeTruthy();
    expect(fetchFeedMock).toHaveBeenCalledWith({ userId: "u2" });
    expect(screen.getByRole("link", { name: "Found a wallet" }).getAttribute("href")).toBe(
      "/posts/p1",
    );
  });

  it("still renders the profile when the reports feed is unavailable", async () => {
    fetchFeedMock.mockRejectedValueOnce(new Error("feed down"));
    renderRoute();
    expect(await screen.findByText("Owner Name")).toBeTruthy();
    expect(screen.queryByText("Found a wallet")).toBeNull();
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not load reports/i);
    expect(screen.queryByText("No public reports yet.")).toBeNull();
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry.className).toContain("min-h-[48px]");
    expect(retry.className).toContain("min-w-[48px]");
    fireEvent.click(retry);
    expect(await screen.findByText("Found a wallet")).toBeTruthy();
  });

  it("shows the canonical badge only for verified profiles", async () => {
    const view = renderRoute();
    const hero = await screen.findByRole("region", { name: "Public profile" });
    expect(within(hero).getByRole("img", { name: "Email and phone verified" })).toBeTruthy();
    view.unmount();
    fetchPublicProfileMock.mockResolvedValue({ ...profile, emailVerified: false, phoneVerified: false });
    renderRoute();
    const unverifiedHero = await screen.findByRole("region", { name: "Public profile" });
    expect(within(unverifiedHero).queryByRole("img", { name: /verified/i })).toBeNull();
  });

  it("renders the profile and reports while reputation remains pending", async () => {
    fetchReputationTierMock.mockReturnValueOnce(new Promise(() => undefined));
    renderRoute();
    expect(await screen.findByText("Owner Name")).toBeTruthy();
    expect(await screen.findByText("Found a wallet")).toBeTruthy();
    expect(screen.queryByText("Loading profile…")).toBeNull();
  });

  it("renders the profile and reputation while reports remain pending", async () => {
    fetchFeedMock.mockReturnValueOnce(new Promise(() => undefined));
    renderRoute();
    expect(await screen.findByText("Owner Name")).toBeTruthy();
    expect(await screen.findByText(/Reputation: Established/i)).toBeTruthy();
    expect(screen.getByText("Loading reports…")).toBeTruthy();
    expect(screen.queryByText("No public reports yet.")).toBeNull();
  });

  it("still renders the profile and reports when reputation fetch fails", async () => {
    fetchReputationTierMock.mockRejectedValueOnce(new Error("tier down"));
    renderRoute();
    expect(await screen.findByText("Owner Name")).toBeTruthy();
    expect(await screen.findByText("Found a wallet")).toBeTruthy();
    expect(screen.queryByText(/Reputation:/i)).toBeNull();
  });

  it("shows the reputation label once the tier loads", async () => {
    renderRoute();
    expect(await screen.findByText("Owner Name")).toBeTruthy();
    expect(await screen.findByText(/Reputation: Established/i)).toBeTruthy();
  });

  it("shows a human not-found message when the lookup fails", async () => {
    fetchPublicProfileMock.mockRejectedValueOnce(new ApiError("nope", 404));
    renderRoute("ghost");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/could not be found/i);
    expect(fetchFeedMock).not.toHaveBeenCalled();
  });

  it("shows the not-found message for an ordinary error with a 404 status", async () => {
    fetchPublicProfileMock.mockRejectedValueOnce(Object.assign(new Error("nope"), { status: 404 }));
    renderRoute("ghost");
    expect((await screen.findByRole("alert")).textContent).toMatch(/could not be found/i);
    expect(fetchFeedMock).not.toHaveBeenCalled();
  });

  // W5-IDENTITY appended cases: cursor pagination for a member's reports.
  it("offers no load-more action when the server reports no cursor", async () => {
    fetchFeedMock.mockResolvedValue({ items: [post], nextCursor: null, total: 1 });
    renderRoute();
    expect(await screen.findByText("Found a wallet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /load more reports/i })).toBeNull();
  });

  it("pages forward with the server cursor and appends without duplicating", async () => {
    const second = { ...post, id: "p2", title: "Lost keys" };
    fetchFeedMock
      .mockResolvedValueOnce({ items: [post], nextCursor: "cursor-1", total: 2 })
      .mockResolvedValueOnce({ items: [post, second], nextCursor: null, total: 2 });
    renderRoute();
    const more = await screen.findByRole("button", { name: /load more reports/i });
    expect(more.className).toContain("min-h-[48px]");
    fireEvent.click(more);
    await waitFor(() =>
      expect(fetchFeedMock).toHaveBeenCalledWith({ userId: "u2" }, "cursor-1"),
    );
    expect(await screen.findByText("Lost keys")).toBeTruthy();
    // The repeated first-page row is deduped, not rendered twice.
    expect(screen.getAllByRole("link", { name: "Found a wallet" })).toHaveLength(1);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /load more reports/i })).toBeNull(),
    );
  });

  it("keeps the loaded reports when the next page fails", async () => {
    fetchFeedMock
      .mockResolvedValueOnce({ items: [post], nextCursor: "cursor-1", total: 2 })
      .mockRejectedValueOnce(new Error("feed down"));
    renderRoute();
    fireEvent.click(await screen.findByRole("button", { name: /load more reports/i }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("Found a wallet")).toBeTruthy();
    // The cursor is retained so the user can retry.
    expect(screen.getByRole("button", { name: /load more reports/i })).toBeTruthy();
  });
  // CF-060 R10: the profile reports row is one of the four mounts, and it is a
  // real mount test — the shield must sit OUTSIDE the SettingsRow link (its own
  // docs forbid an interactive control inside the row) and must not appear on
  // unflagged rows.
  it("shields only the flagged report row on a profile", async () => {
    fetchPublicProfileMock.mockResolvedValue(profile);
    fetchFeedMock.mockResolvedValue({
      items: [post, { ...post, id: "p2", title: "Blocked report", blockedAuthor: true }],
      nextCursor: null,
      total: 2,
    });
    renderRoute();

    const shields = await screen.findAllByTestId("blocked-shield");
    expect(shields).toHaveLength(1);
    const content = screen.getByTestId("blocked-shield-content");
    expect(content.getAttribute("inert")).not.toBeNull();

    // The reveal control is outside the row's anchor, never inside it.
    const reveal = screen.getByRole("button", { name: "Show content" });
    expect(reveal.closest("a")).toBeNull();
    expect(content.contains(reveal)).toBe(false);

    // The unblocked row stays an ordinary link.
    expect(screen.getByRole("link", { name: "Found a wallet" })).toBeTruthy();

    fireEvent.click(reveal);
    // Row mode never unmounts the warning: it stays in the same grid cell,
    // invisible and inert, so the row's box height is identical before and
    // after reveal (no jump for the rows below).
    const warning = screen.getByTestId("blocked-shield-warning");
    expect(warning.className).toContain("invisible");
    expect(warning.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("link", { name: /Blocked report/ })).toBeTruthy();
  });

  it("shows one Unfriend and no second removal action when the conversation surface owns the actions", async () => {
    setViewportWidth(390);
    messagingState.currentProjections = { chat: {
      conversationId: "chat", peerId: "u2", mode: "CONNECTED", request: "NONE", requestEpoch: null,
      ownBlocked: false, ownHidden: false, ownDeclined: false, ownMuted: false, revision: 1,
    } };
    render(
      <MemoryRouter initialEntries={["/u/owner?conversation=chat"]}>
        <Routes>
          <Route path="/u/:username" element={<PublicProfile />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("button", { name: "Unfriend" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Unfriend" })).toHaveLength(1);
    expect(screen.queryByText("Remove friend")).toBeNull();
    // The conversation surface's overflow is the page's only safety owner.
    expect(screen.queryByRole("button", { name: "More profile actions" })).toBeNull();
    expect(screen.getByRole("button", { name: "More conversation actions" })).toBeTruthy();
  });

  it("keeps the conversation sections while a full pass holds no live projection", async () => {
    setViewportWidth(390);
    // The runtime clears `currentProjections` at the start of every full pass
    // while it keeps the accepted presentation. Without the display fallback
    // the private sections unmount and remount on an idle page.
    messagingState.currentProjections = null;
    messagingState.displayProjections = { chat: {
      conversationId: "chat", peerId: "u2", mode: "CONNECTED", request: "NONE", requestEpoch: null,
      ownBlocked: false, ownHidden: false, ownDeclined: false, ownMuted: false, revision: 1,
    } };
    render(
      <MemoryRouter initialEntries={["/u/owner?conversation=chat"]}>
        <Routes>
          <Route path="/u/:username" element={<PublicProfile />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByRole("region", { name: "Conversation actions" })).toBeTruthy();
    expect(document.querySelector(".fb-conversation-info")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Unfriend" })).toHaveLength(1);
  });
});
