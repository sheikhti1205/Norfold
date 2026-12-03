// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { fetchFeedMock, updatePostStatusMock, deletePostMock, shareReportMock, copyReportLinkMock } =
  vi.hoisted(() => ({
    fetchFeedMock: vi.fn(),
    updatePostStatusMock: vi.fn(),
    deletePostMock: vi.fn(),
    shareReportMock: vi.fn(),
    copyReportLinkMock: vi.fn(),
  }));

vi.mock("../services/posts", () => ({
  fetchFeed: fetchFeedMock,
  updatePostStatus: updatePostStatusMock,
  deletePost: deletePostMock,
}));
vi.mock("../utils/shareReport", () => ({
  shareReport: shareReportMock,
  copyReportLink: copyReportLinkMock,
  // The sheet builds the canonical URL when a person is chosen; this screen's
  // tests never get that far, but the mocked module must still be complete.
  reportUrl: (id: string) => `https://norfold.example/api/share/${id}`,
}));
const { authState } = vi.hoisted(() => ({
  authState: { user: { id: "u1", username: "alice" } as { id: string; username: string } | null },
}));
const { listMatchesMock } = vi.hoisted(() => ({ listMatchesMock: vi.fn() }));
vi.mock("../services/matches", () => ({ listMyMatches: listMatchesMock }));
vi.mock("../auth", () => ({ useAuth: () => ({ user: authState.user }) }));
vi.mock("../components/TabTap", () => ({ useTabTap: () => ({ tapCount: 0 }) }));

// The recovery sheet has its own suite; here it stands in as the one
// confirmation surface so the screen's routing and row patch are provable.
const { recoverySheet } = vi.hoisted(() => ({
  recoverySheet: { open: false, post: null as unknown, onRecovered: null as unknown, onRate: null as unknown },
}));
vi.mock("../components/RecoverySheet", () => ({
  RecoverySheet: (props: {
    open: boolean;
    post: unknown;
    onRecovered?: (id: string, post: unknown) => void;
    onRate?: () => void;
  }) => {
    recoverySheet.open = props.open;
    recoverySheet.post = props.post;
    recoverySheet.onRecovered = props.onRecovered;
    recoverySheet.onRate = props.onRate;
    if (!props.open) return null;
    return (
      <button type="button" onClick={() => props.onRecovered?.("ret-1", props.post)}>
        confirm recovery
      </button>
    );
  },
}));

import { clearFeedCaches, invalidateFeedCaches } from "../hooks/feedCache";
import { MyPosts, DELETE_UNDO_WINDOW_MS } from "./MyPosts";
import { ReportDeletionFeedbackProvider } from "../components/ReportDeletionFeedback";
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE } from "../appearance";

// PostList paginates via IntersectionObserver (absent in jsdom); stub it
// following the PostCardDensity.test.tsx precedent.
beforeAll(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

function post(id: string, status = "OPEN", type: "LOST" | "FOUND" = "LOST") {
  const now = new Date().toISOString();
  return {
    id,
    userId: "u1",
    author: { id: "u1", username: "alice" },
    type,
    status,
    title: `Report ${id}`,
    description: "A description",
    category: "Pets",
    eventDate: "2026-09-29",
    latitude: null,
    longitude: null,
    locationLabel: "Austin, TX",
    youtubeUrl: null,
    createdAt: now,
    updatedAt: now,
    likeCount: 1,
    dislikeCount: 0,
    ratingAvg: null,
    ratingCount: 0,
    commentCount: 0,
    attachments: [],
  };
}

function renderMyPosts(entry = "/my-reports") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <ReportDeletionFeedbackProvider><MyPosts /></ReportDeletionFeedbackProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  fetchFeedMock.mockReset();
  listMatchesMock.mockReset().mockResolvedValue([]);
  updatePostStatusMock.mockReset();
  deletePostMock.mockReset();
  shareReportMock.mockReset();
  copyReportLinkMock.mockReset();
  copyReportLinkMock.mockResolvedValue({ status: "copied" });
  clearFeedCaches();
  authState.user = { id: "u1", username: "alice" };
  recoverySheet.open = false;
  recoverySheet.post = null;
  recoverySheet.onRecovered = null;
  recoverySheet.onRate = null;
  fetchFeedMock.mockResolvedValue({
    items: [post("p1"), post("p2")],
    nextCursor: null,
    total: 2,
  });
  updatePostStatusMock.mockImplementation(async (id: string, status: string) => post(id, status));
  deletePostMock.mockResolvedValue(undefined);
  shareReportMock.mockResolvedValue("Link copied to clipboard.");
});

afterEach(() => {
  cleanup();
  clearFeedCaches();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("MyPosts (My Reports alignment)", () => {
  it("filters loaded reports inline and returns focus on Escape", async () => {
    renderMyPosts();
    await screen.findByText("Report p1");
    const trigger = screen.getByRole("button", { name: "Search" });
    fireEvent.click(trigger);
    const field = screen.getByRole("searchbox", { name: "Search your reports" });
    expect(screen.getByTestId("app-bar").contains(field)).toBe(true);
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: "p2" } });
    await waitFor(() => expect(screen.queryByText("Report p1")).toBeNull());
    expect(screen.getByText("Report p2")).toBeTruthy();
    fireEvent.keyDown(field, { key: "Enter" });
    expect(updatePostStatusMock).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "no match" } });
    expect(await screen.findByText("No matching loaded reports")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(screen.getByText("Report p1")).toBeTruthy();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Search your reports" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("matches report descriptions, categories and locations", async () => {
    renderMyPosts();
    await screen.findByText("Report p1");
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const field = screen.getByRole("searchbox", { name: "Search your reports" });
    for (const query of ["DESCRIPTION", "pets", "austin"]) {
      fireEvent.change(field, { target: { value: query } });
      expect(screen.getByText("Report p1")).toBeTruthy();
      expect(screen.getByText("Report p2")).toBeTruthy();
    }
  });

  it("keeps the utility controls in one order: Search, create, bell", async () => {
    // This route filters the reports it has loaded, so its Search trigger is
    // route-owned and deliberately not the shared utility. It must still sit
    // where every other route puts Search: leading the utility cluster.
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "rail" }));
    try {
      renderMyPosts();
      await screen.findByText("Report p1");
      const bar = screen.getByTestId("app-bar");
      const order = Array.from(bar.querySelectorAll<HTMLElement>("[aria-label]"))
        .map((element) => element.getAttribute("aria-label"))
        .filter((label): label is string => label !== null)
        .filter((label) => ["Search", "Create report", "Notifications"].includes(label));
      expect(order).toEqual(["Search", "Create report", "Notifications"]);
    } finally {
      localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    }
  });

  it("offers to clear an empty status filter without claiming there are no reports", async () => {
    fetchFeedMock.mockImplementation(async (filters) => filters.status
      ? { items: [], nextCursor: null, total: 0 }
      : { items: [post("p1")], nextCursor: null, total: 1 });
    renderMyPosts("/my-reports?status=CLOSED");
    expect(await screen.findByText("No reports match these filters")).toBeTruthy();
    expect(screen.queryByText("You have no reports yet")).toBeNull();
    // The canonical active-filter chip clears the URL-driven status filter.
    fireEvent.click(await screen.findByRole("button", { name: "Remove status filter: Closed" }));
    expect(await screen.findByText("Report p1")).toBeTruthy();
  });

  it("points the empty state at the control that actually exists", async () => {
    fetchFeedMock.mockResolvedValue({ items: [], nextCursor: null, total: 0 });
    renderMyPosts();

    expect(await screen.findByText("You have no reports yet")).toBeTruthy();
    // The real control is the "Create report" link (rail action / floating +),
    // never a bare "Report" button.
    expect(screen.getByText("Tap Create report to post a lost or found item.")).toBeTruthy();
    expect(screen.queryByText(/Tap Report/)).toBeNull();
  });

  it("keeps the userId feed restriction on every fetch", async () => {
    renderMyPosts();
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalled());
    for (const call of fetchFeedMock.mock.calls) {
      expect(call[0]).toMatchObject({ userId: "u1" });
    }
  });

  it("has no owner-status quick-filter row; status lives in the canonical filters", async () => {
    renderMyPosts("/my-reports?status=CLOSED");
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1", status: "CLOSED" }), undefined,
    ));
    // The All|Open|Matched|Recovered|Closed chips are gone.
    expect(screen.queryByRole("radiogroup", { name: /status/i })).toBeNull();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
    // The applied status is surfaced once, as a removable active filter.
    expect(await screen.findByRole("button", { name: "Remove status filter: Closed" })).toBeTruthy();
  });

  it("filters by each lifecycle status while preserving userId", async () => {
    for (const status of ["MATCHED", "RECOVERED", "CLOSED", "OPEN"] as const) {
      fetchFeedMock.mockClear();
      const view = renderMyPosts(`/my-reports?status=${status}`);
      await waitFor(() =>
        expect(fetchFeedMock).toHaveBeenCalledWith(
          expect.objectContaining({ userId: "u1", status }),
          undefined,
        ),
      );
      view.unmount();
    }
    // No status in the URL clears the restriction but keeps userId.
    clearFeedCaches();
    fetchFeedMock.mockClear();
    renderMyPosts();
    await waitFor(() =>
      expect(fetchFeedMock).toHaveBeenCalledWith(
        expect.objectContaining({ userId: "u1" }),
        undefined,
      ),
    );
    const lastFilters = fetchFeedMock.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(lastFilters.status ?? "").toBe("");
  });

  it("renders compact owner cards, not stacked heroes", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    // Compact layout isolation: no classic stacked hero images.
    expect(document.querySelector("img.aspect-\\[4\\/3\\]")).toBeNull();
  });

  it("keeps the applied filter keyboard reachable without a status radio group", async () => {
    renderMyPosts("/my-reports?status=CLOSED");
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalled());
    // No radiogroup tab stop exists any more; the one removable filter chip is
    // an ordinary focusable button that clears the status through its URL.
    expect(screen.queryByRole("radiogroup")).toBeNull();
    const chip = await screen.findByRole("button", { name: "Remove status filter: Closed" });
    chip.focus();
    expect(document.activeElement).toBe(chip);
    fireEvent.click(chip);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove status filter: Closed" })).toBeNull());
    await waitFor(() => {
      const last = fetchFeedMock.mock.calls.at(-1)?.[0] as Record<string, unknown> | undefined;
      expect(last?.status ?? "").toBe("");
      expect(last).toMatchObject({ userId: "u1" });
    });
  });

  it("keeps status prominent on every owner card", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    expect(screen.getAllByTestId("owner-report-status")).toHaveLength(2);
  });

  it("preserves pull-to-refresh wiring and BottomNav-safe back behavior", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    // Back affordance and header survive the redesign.
    expect(screen.getByRole("heading", { name: /my reports/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /back to profile/i })).toBeTruthy();
  });
});

/** Open the overflow menu of the first report row. */
/**
 * Owner actions have no visible ellipsis: they open from the long-press
 * surface. jsdom uses the right-click path, which is the same handler.
 */
function openFirstRowMenu() {
  const surface = screen.getAllByRole("group", { name: /report actions/i })[0]!;
  fireEvent.contextMenu(surface);
  return screen.getByRole("menu");
}

/**
 * A destructive row action asks through the canonical alert dialog. Confirm it
 * by the dialog's own button, never by a browser prompt.
 */
function confirmRowAction(name: RegExp) {
  const dialog = screen.getByRole("alertdialog");
  fireEvent.click(within(dialog).getByRole("button", { name }));
}

describe("MyPosts management (owner row actions)", () => {
  it("discovers an incoming proposal without requiring the owner to know which report received it", async () => {
    listMatchesMock.mockResolvedValue([{
      matchId: "incoming", state: "PENDING", myReportId: "p2", myTitle: "Report p2",
      myReportType: "LOST", peerReportId: "peer", peerTitle: "Blue wallet", peerAvailable: true,
      peerReportType: "FOUND", proposedByMe: false, myConfirmed: false, myHandover: false,
      cancelReason: null, proposedAt: "2026-10-29T00:00:00Z", returnId: null,
    }]);
    renderMyPosts();
    await screen.findByText("Match activity");
    fireEvent.contextMenu(screen.getByRole("group", { name: /Match activity/i }));
    const link = await screen.findByRole("link", { name: /Report p2.*Proposal to review/i });
    expect(link.getAttribute("href")).toBe("/posts/p2#detail-matches");
    expect(listMatchesMock).toHaveBeenCalledWith("u1", {});
    expect(updatePostStatusMock).not.toHaveBeenCalled();
  });
  it.each(["LOST", "FOUND"] as const)("routes a MATCHED %s owner to canonical match controls", async (type) => {
    fetchFeedMock.mockResolvedValue({ items: [post("p1", "MATCHED", type)], nextCursor: null, total: 1 });
    function Destination() {
      const location = useLocation();
      return <p>{`destination:${location.pathname}${location.hash}`}</p>;
    }
    render(
      <MemoryRouter initialEntries={["/my-reports"]}>
        <Routes>
          <Route path="/my-reports" element={<ReportDeletionFeedbackProvider><MyPosts /></ReportDeletionFeedbackProvider>} />
          <Route path="/posts/:id" element={<Destination />} />
        </Routes>
      </MemoryRouter>,
    );
    await screen.findByTestId("owner-report-card");
    const menu = openFirstRowMenu();
    expect(within(menu).queryByRole("menuitem", { name: "Record recovery…" })).toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Match and handover…" }));
    expect(await screen.findByText("destination:/posts/p1#detail-matches")).toBeTruthy();
    expect(recoverySheet.open).toBe(false);
    expect(updatePostStatusMock).not.toHaveBeenCalled();
  });
  it("offers only the owner-writable statuses plus recovery, edit, share and delete", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    const statuses = within(menu)
      .getAllByRole("menuitem")
      .map((el) => el.textContent ?? "")
      .filter((text) => /^(Open|Closed)\b/.test(text));
    // MATCHED belongs to the mutual confirmation and RECOVERED to the durable
    // recovery writer; neither is a status the owner can set by picking it.
    expect(statuses.map((text) => text.replace("(current)", "").trim())).toEqual(["Open", "Closed"]);
    expect(within(menu).getByRole("menuitem", { name: /record recovery/i })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /edit details/i })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /share/i })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /copy link/i })).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /delete report/i })).toBeTruthy();
  });

  it("changes the status in place through the canonical status path", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledWith("p1", "CLOSED"));
    // The row is patched where it sits — no refetch, no reorder.
    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Closed"),
    );
  });

  it("refuses a status change on an already-recovered report without a write", async () => {
    fetchFeedMock.mockResolvedValue({
      items: [post("p1", "RECOVERED"), post("p2")],
      nextCursor: null,
      total: 2,
    });
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /^open/i }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/already recorded as recovered/i),
    );
    expect(updatePostStatusMock).not.toHaveBeenCalled();
    expect(screen.queryByTestId("my-posts-status-undo")).toBeNull();
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Recovered");
  });

  it("shows the chosen status immediately and rolls it back when the write fails", async () => {
    let rejectWrite: (error: Error) => void = () => {};
    const pendingWrite = new Promise((_resolve, reject) => {
      rejectWrite = reject;
    });
    updatePostStatusMock.mockReturnValueOnce(pendingWrite);
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);

    // Optimistic: the row changed before the server answered.
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Closed");
    expect(screen.getByTestId("my-posts-status-undo")).toBeTruthy();

    await act(async () => {
      rejectWrite(new Error("network down"));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing"),
    );
    expect(screen.queryByTestId("my-posts-status-undo")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/network problem/i);
  });

  it("rolls a change and an early Undo back to the last server-confirmed status when both writes fail", async () => {
    let rejectFirst: (error: Error) => void = () => {};
    let rejectSecond: (error: Error) => void = () => {};
    const first = new Promise((_resolve, reject) => {
      rejectFirst = reject;
    });
    const second = new Promise((_resolve, reject) => {
      rejectSecond = reject;
    });
    updatePostStatusMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));

    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(1));
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Closed");

    // Undo before the original write settles. Both writes are optimistic;
    // neither may become the rollback target when both are refused.
    fireEvent.click(within(screen.getByTestId("my-posts-status-undo")).getByRole("button", { name: /undo/i }));
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing");

    await act(async () => {
      rejectFirst(new Error("network down"));
      await Promise.resolve();
    });
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenLastCalledWith("p1", "OPEN"));

    await act(async () => {
      rejectSecond(new Error("network still down"));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing"),
    );
    expect(screen.queryByTestId("my-posts-status-undo")).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/network problem/i);
  });

  it("rolls a failed second change back to the first change's confirmed status", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    let rejectSecond: (error: Error) => void = () => {};
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise((_resolve, reject) => {
      rejectSecond = reject;
    });
    updatePostStatusMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));

    let menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(1));

    menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /open/i }));
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing");

    // The first write settles successfully while the second is queued; its
    // CLOSED is now the server truth and must be the second failure's target.
    await act(async () => {
      resolveFirst(post("p1", "CLOSED"));
      await Promise.resolve();
    });
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenLastCalledWith("p1", "OPEN"));

    await act(async () => {
      rejectSecond(new Error("network down"));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Closed"),
    );
    expect(screen.getByRole("alert").textContent).toMatch(/network problem/i);
  });

  it("rolls a failed Undo back to the change that settled while the Undo was in flight", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    let rejectSecond: (error: Error) => void = () => {};
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const second = new Promise((_resolve, reject) => {
      rejectSecond = reject;
    });
    updatePostStatusMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));

    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(1));

    fireEvent.click(within(screen.getByTestId("my-posts-status-undo")).getByRole("button", { name: /undo/i }));
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing");

    // The original change lands CLOSED while the Undo waits. The Undo's
    // failure must restore that confirmed status, not the optimistic OPEN.
    await act(async () => {
      resolveFirst(post("p1", "CLOSED"));
      await Promise.resolve();
    });
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenLastCalledWith("p1", "OPEN"));

    await act(async () => {
      rejectSecond(new Error("network down"));
      await Promise.resolve();
    });

    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Closed"),
    );
    expect(screen.getByRole("alert").textContent).toMatch(/network problem/i);
  });

  it("restores the previous status from the Undo snackbar", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Closed"),
    );

    const undo = screen.getByTestId("my-posts-status-undo");
    fireEvent.click(within(undo).getByRole("button", { name: /undo/i }));

    await waitFor(() => expect(updatePostStatusMock).toHaveBeenLastCalledWith("p1", "OPEN"));
    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing"),
    );
    expect(screen.getByTestId("my-posts-notice").textContent).toMatch(/restored to still missing/i);
  });

  it("serializes rapid status writes and keeps the last choice", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    updatePostStatusMock
      .mockReturnValueOnce(first)
      .mockResolvedValueOnce(post("p1", "OPEN"));
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));

    let menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(1));

    // The second choice is optimistic immediately, but its write must wait
    // for the first so the server's final state is the user's final choice.
    menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /open/i }));
    expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing");
    expect(updatePostStatusMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst(post("p1", "CLOSED"));
      await Promise.resolve();
    });
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Still missing"),
    );
    expect(updatePostStatusMock).toHaveBeenLastCalledWith("p1", "OPEN");
  });

  it("copies the report link explicitly from the owner menu", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /copy link/i }));

    await waitFor(() => expect(copyReportLinkMock).toHaveBeenCalledWith("p1"));
    await waitFor(() => expect(screen.getByTestId("my-posts-notice").textContent).toMatch(/link copied/i));
  });

  it("shows a selectable link instead of claiming a copy the platform refused", async () => {
    copyReportLinkMock.mockResolvedValue({
      status: "manual",
      url: "https://norfold.example/posts/p1",
    });
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /copy link/i }));

    const field = await screen.findByLabelText("Report link");
    expect((field as HTMLInputElement).value).toBe("https://norfold.example/posts/p1");
    expect((field as HTMLInputElement).readOnly).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByTestId("my-posts-copy-manual")).toBeNull();
  });

  it("reveals the next status on a horizontal swipe and runs it", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const swipe = screen.getAllByTestId("owner-status-swipe-surface")[0]!;
    fireEvent.pointerDown(swipe, { pointerId: 1, pointerType: "touch", clientX: 200, clientY: 100 });
    fireEvent.pointerMove(swipe, { pointerId: 1, pointerType: "touch", clientX: 130, clientY: 100 });
    fireEvent.pointerUp(swipe, { pointerId: 1, pointerType: "touch", clientX: 130, clientY: 100 });

    fireEvent.click(screen.getByRole("button", { name: "Mark closed" }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalledWith("p1", "CLOSED"));
  });

  it("routes Recovered through the recovery sheet, never a bare status write", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /record recovery/i }));

    await waitFor(() => expect(recoverySheet.open).toBe(true));
    expect(recoverySheet.post).toMatchObject({ id: "p1", type: "LOST" });
    expect(updatePostStatusMock).not.toHaveBeenCalled();
    // Recovery is a relationship, not a destructive confirmation.
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /confirm recovery/i }));
    await waitFor(() =>
      expect(screen.getAllByTestId("owner-report-status")[0]!.textContent).toContain("Recovered"),
    );
    expect(updatePostStatusMock).not.toHaveBeenCalled();
  });

  it("does not persist a clean stale feed after a late confirmed recovery", async () => {
    const view = renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    // A recovery that confirms after the sheet was dismissed invalidates the
    // caches while this feed is still mounted and still holds the OPEN row.
    invalidateFeedCaches();
    view.unmount();

    fetchFeedMock.mockClear();
    renderMyPosts();
    // The stale mounted snapshot must not be saved as fresh: the next mount
    // has to refetch instead of restoring a clean OPEN row.
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalled());
  });

  it("keeps the invalidation across a failed remount refresh", async () => {
    const first = renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    // A confirmed recovery invalidated the caches after the sheet closed.
    invalidateFeedCaches();
    first.unmount();

    fetchFeedMock.mockClear();
    fetchFeedMock.mockRejectedValueOnce(new Error("network down"));
    const second = renderMyPosts();
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalledTimes(1));
    // The dirty snapshot was restored, but its refresh failed; the old OPEN
    // rows must not become a clean cache on the way out.
    await screen.findByText(/network problem/i);
    second.unmount();

    fetchFeedMock.mockReset();
    fetchFeedMock.mockResolvedValue({
      items: [post("p1"), post("p2")],
      nextCursor: null,
      total: 2,
    });
    renderMyPosts();
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalledTimes(1));
  });

  it("discards a retained recovery target when the account changes", async () => {
    const view = renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /record recovery/i }));
    await waitFor(() => expect(recoverySheet.open).toBe(true));

    authState.user = { id: "u2", username: "bob" };
    view.rerender(
      <MemoryRouter initialEntries={["/my-reports"]}>
        <ReportDeletionFeedbackProvider><MyPosts /></ReportDeletionFeedbackProvider>
      </MemoryRouter>,
    );
    await waitFor(() => expect(recoverySheet.open).toBe(false));
  });

  it("does not offer Recovered on a FOUND report", async () => {
    fetchFeedMock.mockResolvedValue({
      items: [post("p3", "OPEN", "FOUND")],
      nextCursor: null,
      total: 1,
    });
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(1));
    const menu = openFirstRowMenu();
    expect(within(menu).queryByRole("menuitem", { name: /^recovered/i })).toBeNull();
    expect(within(menu).queryByRole("menuitem", { name: /record recovery/i })).toBeNull();
  });

  it("opens the in-app share sheet instead of the platform share seam", async () => {
    const nativeShare = vi.fn();
    Object.defineProperty(navigator, "share", { configurable: true, value: nativeShare });
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /share/i }));

    expect(await screen.findByRole("dialog", { name: "Share report" })).toBeTruthy();
    // The row must not reach the platform sheet, directly or through the
    // canonical share utility that used to wrap it.
    expect(nativeShare).not.toHaveBeenCalled();
    expect(shareReportMock).not.toHaveBeenCalled();
  });

  it("does NOT send the delete before the undo window closes, and Undo cancels it", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    vi.useFakeTimers();
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    // Nothing is sent, and the report is still there — it is NOT shown as
    // deleted before the server accepted the delete.
    expect(deletePostMock).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2);
    expect(screen.getAllByTestId("owner-report-delete-pending")).toHaveLength(1);

    fireEvent.click(
      within(screen.getByTestId("my-posts-delete-undo")).getByRole("button", { name: /undo/i }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 500);
    });
    expect(deletePostMock).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2);
    expect(screen.getByTestId("my-posts-notice").textContent).toMatch(/cancelled/i);
  });

  it("sends the delete when the undo window closes and drops the row only after the server accepted", async () => {
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    vi.useFakeTimers();
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 10);
    });
    expect(deletePostMock).toHaveBeenCalledWith("p1");
    await act(async () => {
      await Promise.resolve();
    });
    // The row goes away only now — after the server accepted the delete.
    expect(screen.getAllByTestId("owner-report-card")).toHaveLength(1);
  });

  it("keeps the row and says the report was NOT deleted when the server refuses", async () => {
    deletePostMock.mockRejectedValue(new Error("network is down"));
    renderMyPosts();
    await waitFor(() => expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2));
    vi.useFakeTimers();
    const menu = openFirstRowMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 10);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByRole("alert").textContent).toMatch(/not deleted/i);
    expect(screen.getAllByTestId("owner-report-card")).toHaveLength(2);
  });

  it("does not abandon the first scheduled delete when another row requests deletion", async () => {
    renderMyPosts();
    await screen.findAllByTestId("owner-report-card");
    vi.useFakeTimers();
    fireEvent.click(within(openFirstRowMenu()).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    fireEvent.contextMenu(screen.getAllByRole("group", { name: /report actions/i })[1]!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: /delete report/i }));
    // A delete is already scheduled: the second request is refused in words,
    // so no dialog opens and the first schedule is untouched.
    await act(async () => { await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 10); });
    expect(deletePostMock.mock.calls).toEqual([["p1"]]);
    expect(screen.getByText("Report p2")).toBeTruthy();
  });

  it("sends a pending deletion exactly once on leaving, never again from the old timer", async () => {
    const view = renderMyPosts();
    await screen.findAllByTestId("owner-report-card");
    vi.useFakeTimers();
    fireEvent.click(within(openFirstRowMenu()).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    view.unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 10); });
    expect(deletePostMock.mock.calls).toEqual([["p1"]]);
  });

  it("does not send again on leaving while deletion is already in flight", async () => {
    let resolve!: () => void;
    deletePostMock.mockReturnValue(new Promise<void>((done) => { resolve = done; }));
    const view = renderMyPosts();
    await screen.findAllByTestId("owner-report-card");
    vi.useFakeTimers();
    fireEvent.click(within(openFirstRowMenu()).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    await act(async () => { await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 10); });
    view.unmount();
    await act(async () => { resolve(); });
    expect(deletePostMock.mock.calls).toEqual([["p1"]]);
  });

  it("Undo immediately followed by unmount never sends the cancelled request", async () => {
    const view = renderMyPosts();
    await screen.findAllByTestId("owner-report-card");
    vi.useFakeTimers();
    fireEvent.click(within(openFirstRowMenu()).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    act(() => {
      within(screen.getByTestId("my-posts-delete-undo")).getByRole("button", { name: "Undo" }).click();
      view.unmount();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(DELETE_UNDO_WINDOW_MS + 10); });
    expect(deletePostMock).not.toHaveBeenCalled();
  });

  it("keeps a refused deletion visible after navigating away from My reports", async () => {
    deletePostMock.mockRejectedValue(new Error("connection lost"));
    render(<MemoryRouter initialEntries={["/my"]}>
      <ReportDeletionFeedbackProvider><Routes>
        <Route path="/my" element={<MyPosts />} />
        <Route path="/profile" element={<h1>Profile</h1>} />
      </Routes></ReportDeletionFeedbackProvider>
    </MemoryRouter>);
    await screen.findAllByTestId("owner-report-card");
    fireEvent.click(within(openFirstRowMenu()).getByRole("menuitem", { name: /delete report/i }));
    confirmRowAction(/delete report/i);
    fireEvent.click(screen.getByRole("button", { name: /back to profile/i }));
    await screen.findByRole("heading", { name: "Profile" });
    expect((await screen.findByRole("alert")).textContent).toMatch(/report not deleted/i);
    expect(deletePostMock.mock.calls).toEqual([["p1"]]);
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("removes a changed report from a status-filtered list and its count, without a refetch", async () => {
    renderMyPosts("/my-reports?status=OPEN");
    await screen.findAllByTestId("owner-report-card");
    await waitFor(() => expect(fetchFeedMock).toHaveBeenCalledWith(expect.objectContaining({ status: "OPEN" }), undefined));
    fireEvent.click(within(openFirstRowMenu()).getByRole("menuitem", { name: /closed/i }));
    confirmRowAction(/close report/i);
    await waitFor(() => expect(updatePostStatusMock).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Report p1")).toBeNull());
    expect(screen.getByText(/1 report ·/)).toBeTruthy();
    expect(screen.getByText("Report p2")).toBeTruthy();
    // The filtered status is present at first render (it lives in the URL), so
    // the mount is the only load; the row change above must not add another.
    expect(fetchFeedMock).toHaveBeenCalledTimes(1);
  });
});
