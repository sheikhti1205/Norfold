// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import type { PostItem } from "@norfold/shared";
import type { FeedFilters } from "../services/posts";
import { Reactions } from "./Reactions";

const io = vi.hoisted(() => ({
  fetchMyReactions: vi.fn(),
  fetchFeed: vi.fn(),
  toggleGlobalSearch: vi.fn(),
  user: { id: "reader" } as { id: string } | null,
  session: "session-a" as string | null,
}));

vi.mock("../auth", () => ({
  useAuth: () => ({ user: io.user, authSessionId: io.session }),
}));
// The page reads the collection through the scoped reader only; `fetchFeed` is
// mocked so a regression that widened the source would be visible.
vi.mock("../services/posts", () => ({
  fetchMyReactions: io.fetchMyReactions,
  fetchFeed: io.fetchFeed,
}));
vi.mock("../components/globalSearch", () => ({ toggleGlobalSearch: io.toggleGlobalSearch }));
vi.mock("../components/AppBar", () => ({ AppBar: ({ title }: { title: string }) => <h1>{title}</h1> }));

function post(patch: Partial<PostItem> & { id: string }): PostItem {
  return {
    userId: "reader",
    author: { id: "reader", username: "reader", displayName: "Reader", avatarUrl: null },
    type: "LOST",
    title: "Blue wallet",
    description: "Near the library",
    category: "Bags & Wallets",
    status: "OPEN",
    eventDate: "2026-01-02",
    latitude: null,
    longitude: null,
    locationLabel: "Central Library",
    youtubeUrl: null,
    attachments: [],
    likeCount: 0,
    dislikeCount: 0,
    ratingAvg: null,
    ratingCount: 0,
    commentCount: 0,
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...patch,
  } as unknown as PostItem;
}

const likedPost = post({ id: "liked-1", title: "Blue wallet" });
const dislikedPost = post({ id: "disliked-1", title: "Blue phone", type: "FOUND" });

function renderPage() {
  return render(<MemoryRouter initialEntries={["/reactions"]}><Reactions /></MemoryRouter>);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  io.user = { id: "reader" };
  io.session = "session-a";
  io.fetchMyReactions.mockReset();
  io.fetchFeed.mockReset();
  io.toggleGlobalSearch.mockReset();
  io.fetchMyReactions.mockResolvedValue({ items: [], nextCursor: null, total: 0 });
});
afterEach(cleanup);

it("reads only the caller's own collection, one side per section, and never the feed", async () => {
  io.fetchMyReactions.mockImplementation(async (filters: FeedFilters) => {
    if (filters.reactions === "liked") return { items: [likedPost], nextCursor: null, total: 1 };
    if (filters.reactions === "disliked") return { items: [dislikedPost], nextCursor: null, total: 1 };
    return { items: [], nextCursor: null, total: 0 };
  });

  renderPage();

  expect(await screen.findByText("Blue wallet")).toBeTruthy();
  expect(await screen.findByText("Blue phone")).toBeTruthy();
  // Exactly one read per side, both scoped to the caller's own reactions.
  expect(io.fetchMyReactions.mock.calls.map(([filters]) => filters.reactions).sort())
    .toEqual(["disliked", "liked"]);
  // The public feed is never the source of a reaction collection.
  expect(io.fetchFeed).not.toHaveBeenCalled();
  // Fixed scope: two labelled sections, no mode selector.
  expect(screen.getByRole("heading", { name: "Liked reports" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Disliked reports" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "People" })).toBeNull();
});

it("applies the overlay's URL query and filters to both fixed sections", async () => {
  render(
    <MemoryRouter initialEntries={["/reactions?q=wallet&type=FOUND&sort=oldest"]}>
      <Reactions />
    </MemoryRouter>,
  );

  await waitFor(() => expect(io.fetchMyReactions).toHaveBeenCalledTimes(2));
  // Enter on the overlay hands the page a URL; the page must widen no scope and
  // drop no filter: both sections read the same query, kind and order.
  for (const [filters] of io.fetchMyReactions.mock.calls) {
    expect(filters).toMatchObject({ q: "wallet", type: "FOUND", sort: "oldest" });
  }
  expect(screen.getByTestId("reactions-search-note")).toBeTruthy();
});

it("shows each side's own empty state instead of inventing rows", async () => {
  renderPage();

  expect(await screen.findByText("No liked reports yet")).toBeTruthy();
  expect(await screen.findByText("No disliked reports yet")).toBeTruthy();
});

it("shows a retryable error rather than an empty section, then reads again", async () => {
  let likedFails = true;
  io.fetchMyReactions.mockImplementation(async (filters: FeedFilters) => {
    if (filters.reactions === "liked") {
      if (likedFails) throw new Error("network down");
      return { items: [likedPost], nextCursor: null, total: 1 };
    }
    return { items: [], nextCursor: null, total: 0 };
  });

  renderPage();

  const retry = await screen.findByRole("button", { name: "Try again" });
  expect(screen.queryByText("No liked reports yet")).toBeNull();

  likedFails = false;
  fireEvent.click(retry);

  expect(await screen.findByText("Blue wallet")).toBeTruthy();
});

it("reaches a match past the first page through the same collection cursor", async () => {
  const firstPage = Array.from({ length: 10 }, (_, index) => post({
    id: `liked-${index}`,
    title: `Liked report ${index}`,
  }));
  io.fetchMyReactions.mockImplementation(async (filters: FeedFilters, cursor?: string) => {
    if (filters.reactions === "disliked") return { items: [], nextCursor: null, total: 0 };
    if (!cursor) return { items: firstPage, nextCursor: "liked-cursor-2", total: 11 };
    return { items: [post({ id: "liked-10", title: "Liked report ten" })], nextCursor: null, total: 11 };
  });

  renderPage();

  expect(await screen.findByText("Liked report 0")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show more liked reports" }));

  expect(await screen.findByText("Liked report ten")).toBeTruthy();
  const likedCalls = io.fetchMyReactions.mock.calls.filter(([filters]) => filters.reactions === "liked");
  expect(likedCalls).toHaveLength(2);
  expect(likedCalls[1]?.[1]).toBe("liked-cursor-2");
});

it("drops a prior session's collection when the auth session changes", async () => {
  const secondAnswer = deferred<{ items: PostItem[]; nextCursor: null; total: number }>();
  io.fetchMyReactions.mockImplementation((filters: FeedFilters) => {
    if (filters.reactions === "disliked") {
      return Promise.resolve({ items: [], nextCursor: null, total: 0 });
    }
    if (io.session === "session-b") {
      return secondAnswer.promise;
    }
    return Promise.resolve({ items: [likedPost], nextCursor: null, total: 1 });
  });

  const view = renderPage();
  expect(await screen.findByText("Blue wallet")).toBeTruthy();

  io.session = "session-b";
  view.rerender(<MemoryRouter initialEntries={["/reactions"]}><Reactions /></MemoryRouter>);

  // The remount is immediate: the previous session's row is not the next
  // session's collection, even before its own read resolves.
  expect(screen.queryByText("Blue wallet")).toBeNull();
  secondAnswer.resolve({ items: [], nextCursor: null, total: 0 });
  await waitFor(() => expect(screen.queryByText("Blue wallet")).toBeNull());
});
