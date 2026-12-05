// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationItem } from "../services/notifications";
import { consumeBackIntercept, resetBackInterceptors } from "./backNavigation";
import { resetModalLayers } from "../hooks/modalLayers";
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE } from "../appearance";

const io = vi.hoisted(() => ({
  unread: vi.fn(), rows: vi.fn(), read: vi.fn(), unreadRows: vi.fn(), remove: vi.fn(), restore: vi.fn(),
  user: { id: "owner-a" } as { id: string } | null,
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: io.user }) }));
vi.mock("../services/notifications", () => ({
  fetchUnreadCount: io.unread, fetchNotifications: io.rows, markNotificationsRead: io.read,
  markNotificationsUnread: io.unreadRows, deleteNotifications: io.remove, restoreNotifications: io.restore,
}));

import { TopUtilities } from "./TopUtilities";

function row(id: string, read = false, extras: Partial<NotificationItem> = {}): NotificationItem {
  return { id, type: "COMMENT", read, createdAt: "2026-10-31T10:00:00Z", actorId: `actor-${id}`,
    actorUsername: `reader-${id}`, preview: "I found something similar.", postId: "report-1",
    postTitle: "Blue backpack", commentId: `comment-${id}`, reactionKind: null, blockedActor: false, ...extras };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}
function RouteProbe() {
  const location = useLocation();
  return <output data-testid="route">{location.pathname + location.search + location.hash}</output>;
}
function tree(path = "/my", liveBadge = false) {
  return <MemoryRouter initialEntries={[path]}><TopUtilities liveBadge={liveBadge} /><RouteProbe /></MemoryRouter>;
}
async function openInbox() {
  const bell = screen.getByRole("button", { name: "Notifications" });
  act(() => bell.focus());
  fireEvent.click(bell);
  return screen.findByRole("dialog", { name: "Notifications" });
}
const previousWidth = window.innerWidth;
beforeEach(() => {
  window.innerWidth = 1000;
  io.user = { id: "owner-a" };
  for (const fn of [io.rows, io.unread, io.read, io.unreadRows, io.remove, io.restore]) fn.mockReset();
  io.rows.mockResolvedValue([row("1")]);
  io.unread.mockResolvedValue(3);
  io.read.mockResolvedValue(1);
  io.unreadRows.mockResolvedValue(1);
  io.remove.mockResolvedValue(1);
  io.restore.mockResolvedValue(1);
});
afterEach(() => {
  cleanup();
  window.innerWidth = previousWidth;
  localStorage.removeItem(APPEARANCE_STORAGE_KEY);
  resetBackInterceptors();
  resetModalLayers();
});

describe("notification utility quick view", () => {
  it.each([600, 1000])("opens recent activity at %spx without navigating or marking anything read", async width => {
    window.innerWidth = width;
    render(tree());
    const dialog = await openInbox();
    expect(await within(dialog).findByText("reader-1")).toBeTruthy();
    expect(screen.getByTestId("route").textContent).toBe("/my");
    expect(io.read).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("link", { name: "See all notifications" }).getAttribute("href")).toBe("/notifications");
  });

  it("keeps the phone bell a direct full-inbox link without mounting a quick inbox", () => {
    window.innerWidth = 320;
    render(tree());
    fireEvent.click(screen.getByRole("link", { name: "Notifications" }));
    expect(screen.getByTestId("route").textContent).toBe("/notifications");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(io.rows).not.toHaveBeenCalled();
  });

  it("does not mount a second inbox on the full notifications destination", () => {
    render(tree("/notifications"));
    expect(screen.getByRole("link", { name: "Notifications" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Notifications" })).toBeNull();
    expect(io.rows).not.toHaveBeenCalled();
  });

  it("offers Create report beside the bell on every rail layout, and never twice", () => {
    // The rail carries no large +, so the utility cluster owns it. A chosen
    // rail on a phone is a temporary drawer, so the bottom bar's floating +
    // is not there to act as the second control.
    window.innerWidth = 320;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "rail" }));
    const phone = render(tree());
    expect(screen.getByRole("link", { name: "Create report" }).getAttribute("href")).toBe("/report");
    phone.unmount();

    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }));
    const bar = render(tree());
    expect(screen.queryByRole("link", { name: "Create report" })).toBeNull();
    bar.unmount();

    window.innerWidth = 1000;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "rail" }));
    render(tree());
    expect(screen.getByRole("link", { name: "Create report" }).getAttribute("href")).toBe("/report");
  });

  it("hides the rail Create report control when the bar owns a create action", () => {
    // The wide chat list already carries a create action in its own row; the
    // rail utility must not add a second one there while keeping search/bell.
    window.innerWidth = 1000;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "rail" }));
    render(<MemoryRouter initialEntries={["/my"]}><TopUtilities showCreate={false} /></MemoryRouter>);
    expect(screen.queryByRole("link", { name: "Create report" })).toBeNull();
    expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Notifications" })).toBeTruthy();
  });

  it("follows the actual route layout: Automatic Chats is top, not a rail Create", () => {
    // The utility cluster must agree with the shell. Automatic in Chats resolves
    // to the app-level header, so the rail-only Create would be a second entry
    // beside a header that already offers one.
    window.innerWidth = 1000;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "auto" }));
    const chats = render(tree("/chats"));
    expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Create report" })).toBeNull();
    chats.unmount();
    // The same preference on another route still resolves to the rail, where
    // this cluster is the create action's only home.
    render(tree("/my"));
    expect(screen.getByRole("link", { name: "Create report" }).getAttribute("href")).toBe("/report");
  });

  it("orders the default app-bar utility set Search, create, bell", () => {
    // Every AppBar surface without its own search trigger (Insights, Reactions,
    // the chat list) renders this set, so its order is the one the routes that
    // own a trigger must match.
    window.innerWidth = 1000;
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "rail" }));
    render(tree());
    const nav = screen.getByRole("navigation", { name: "App utilities" });
    const order = Array.from(nav.querySelectorAll<HTMLElement>("[aria-label]"))
      .map((element) => element.getAttribute("aria-label"))
      .filter((label): label is string => label !== null)
      .filter((label) => ["Search", "Create report", "Notifications"].includes(label));
    expect(order).toEqual(["Search", "Create report", "Notifications"]);
  });

  it("shows eight recent rows and filters all fetched rows before taking the unread preview", async () => {
    io.rows.mockResolvedValue(Array.from({ length: 12 }, (_, index) => row(String(index + 1), index < 8)));
    render(tree());
    const dialog = await openInbox();
    await within(dialog).findByText("reader-1");
    expect(within(dialog).getAllByTestId("notification-row")).toHaveLength(8);
    expect(within(dialog).queryByText("reader-9")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "Unread" }));
    await within(dialog).findByText("reader-9");
    expect(within(dialog).getAllByTestId("notification-row")).toHaveLength(4);
    expect(within(dialog).queryByText("reader-1")).toBeNull();
    expect(io.rows).toHaveBeenCalledTimes(1);
  });

  it("admits only the tapped read write before closing and following the exact comment route", async () => {
    const read = deferred<number>();
    io.read.mockReturnValueOnce(read.promise);
    render(tree());
    const dialog = await openInbox();
    fireEvent.click(await within(dialog).findByRole("link", { name: /reader-1.*Blue backpack/i }));
    expect(io.read).toHaveBeenCalledWith(["1"]);
    expect(screen.getByTestId("route").textContent).toBe("/posts/report-1?comment=comment-1#detail-comments");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await act(async () => { read.resolve(1); });
  });

  it("closes the quick view before navigating to the full list", async () => {
    render(tree());
    const dialog = await openInbox();
    fireEvent.click(within(dialog).getByRole("link", { name: "See all notifications" }));
    expect(screen.getByTestId("route").textContent).toBe("/notifications");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(io.read).not.toHaveBeenCalled();
  });

  it("retries a failed quick inbox without replacing the parent route", async () => {
    io.rows.mockRejectedValueOnce(new Error("network down")).mockResolvedValueOnce([row("retry")]);
    render(tree());
    const dialog = await openInbox();
    expect(await within(dialog).findByRole("alert")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: /try again/i }));
    expect(await within(dialog).findByText("reader-retry")).toBeTruthy();
    expect(screen.getByTestId("route").textContent).toBe("/my");
  });

  it("drops old-account rows and refuses a late refresh after replacement while open", async () => {
    const old = deferred<NotificationItem[]>();
    io.rows.mockResolvedValueOnce([row("old")]).mockReturnValueOnce(old.promise).mockResolvedValueOnce([row("new")]);
    const page = render(tree());
    await openInbox();
    await screen.findByText("reader-old");
    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(io.rows).toHaveBeenCalledTimes(2));
    io.user = { id: "owner-b" };
    page.rerender(tree());
    expect(screen.queryByText("reader-old")).toBeNull();
    // Re-keying may safely close the old layer; reopening must fetch B only.
    if (!screen.queryByRole("dialog")) await openInbox();
    await screen.findByText("reader-new");
    await act(async () => { old.resolve([row("late-old")]); });
    expect(screen.queryByText("reader-late-old")).toBeNull();
    expect(screen.getByText("reader-new")).toBeTruthy();
  });

  it("keeps blocked actor labels private in the action rail and Back dismisses one layer", async () => {
    io.rows.mockResolvedValue([row("secret", false, { blockedActor: true })]);
    render(tree());
    const dialog = await openInbox();
    const trigger = await within(dialog).findByRole("button", { name: /more actions for a hidden notification/i });
    expect(within(dialog).queryByRole("link", { name: /reader-secret/i })).toBeNull();
    fireEvent.click(trigger);
    // One floating rail per list, exposed as a toolbar rather than a menu:
    // the labels stay generic for a blocked actor.
    const rail = await screen.findByRole("toolbar");
    expect(rail.getAttribute("aria-label")).not.toContain("reader-secret");
    act(() => { expect(consumeBackIntercept()).toBe(true); });
    await waitFor(() => expect(screen.queryByRole("toolbar")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Notifications" })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", { name: "Notifications" })));
  });

  it("never publishes an old-account unread badge after account replacement", async () => {
    const old = deferred<number>();
    io.unread.mockReturnValueOnce(old.promise).mockResolvedValueOnce(2);
    const page = render(tree("/my", true));
    await waitFor(() => expect(io.unread).toHaveBeenCalledTimes(1));
    io.user = { id: "owner-b" };
    page.rerender(tree("/my", true));
    expect((await screen.findByTestId("notifications-unread-badge")).textContent).toBe("2");
    await act(async () => { old.resolve(9); });
    expect(screen.getByTestId("notifications-unread-badge").textContent).toBe("2");
  });
});
