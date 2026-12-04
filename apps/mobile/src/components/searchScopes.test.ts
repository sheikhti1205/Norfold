// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PostItem } from "@norfold/shared";

// The scope helpers are pure; only the Recovered membership read and its title
// lookups reach the network, so those two calls are replaced while the module's
// own logic stays real.
const io = vi.hoisted(() => ({ fetchPost: vi.fn(), listMyRecoveries: vi.fn() }));
vi.mock("../services/posts", () => ({ fetchPost: io.fetchPost }));
vi.mock("../services/trust", () => ({ listMyRecoveries: io.listMyRecoveries }));

import { ApiError } from "../services/session";
import {
  filterAndOrderReports,
  loadRecoveredCollection,
  peopleDirectoryHref,
  resolveSearchMode,
  resolveSearchScope,
  searchRecoveredPosts,
  searchRecoveredReports,
  searchScopeKey,
} from "./searchScopes";

function post(patch: Partial<PostItem> & { id: string }): PostItem {
  return {
    userId: "owner",
    author: { id: "owner", username: "owner", displayName: "Owner", avatarUrl: null },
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

beforeEach(() => {
  io.fetchPost.mockReset();
  io.listMyRecoveries.mockReset();
});

describe("page search scope", () => {
  it("gives Home the two modes in the owner's order and Reports first", () => {
    const scope = resolveSearchScope("/", null);
    expect(scope.kind).toBe("home");
    expect(scope.modes).toEqual(["reports", "people"]);
    expect(scope.initialMode).toBe("reports");
  });

  it("gives Chats Messages and People, and My Reports no way out of its own", () => {
    const chats = resolveSearchScope("/chats/conversation-1", null);
    expect(chats.modes).toEqual(["messages", "people"]);
    expect(chats.initialMode).toBe("messages");
    const mine = resolveSearchScope("/my", null);
    expect(mine.modes).toEqual(["reports"]);
    expect(resolveSearchScope("/search", "mine").kind).toBe("my");
  });

  it("reads /search's scope parameter rather than treating the URL as one place", () => {
    expect(resolveSearchScope("/search", "people").kind).toBe("people");
    expect(resolveSearchScope("/search", "people").modes).toEqual(["people"]);
    expect(resolveSearchScope("/search", null).kind).toBe("reports");
  });

  it("fixes Recovered and Liked / Disliked to their own collections", () => {
    expect(resolveSearchScope("/recovered", null).kind).toBe("recovered");
    expect(resolveSearchScope("/recovered", null).modes).toEqual([]);
    const reactions = resolveSearchScope("/reactions", null);
    expect(reactions.kind).toBe("reactions");
    // No selector means no way out of the collection; the label names both.
    expect(reactions.modes).toEqual([]);
    expect(reactions.initialMode).toBe("reports");
    expect(reactions.label).toBe("Search liked and disliked");
  });

  it("leaves an unmentioned page on its existing report search", () => {
    const saved = resolveSearchScope("/saved", null);
    expect(saved.kind).toBe("reports");
    expect(saved.modes).toEqual(["reports"]);
  });
});

describe("search mode ownership", () => {
  it("keeps a mode chosen by the surface that is still open", () => {
    const home = resolveSearchScope("/", null);
    const key = searchScopeKey(home, null);
    expect(resolveSearchMode(home, { key, mode: "people" }, key)).toBe("people");
    expect(resolveSearchMode(home, { key, mode: "reports" }, key)).toBe("reports");
  });

  it("does not carry People into a page that cannot search people", () => {
    const home = resolveSearchScope("/", null);
    const mine = resolveSearchScope("/my", null);
    const choice = { key: searchScopeKey(home, null), mode: "people" as const };
    // A kept-mounted surface from Home must not leave My Reports with a mode it
    // cannot search; the new scope wins.
    expect(resolveSearchMode(mine, choice, searchScopeKey(mine, null))).toBe("reports");
    // Even inside `/search`, a different scope parameter is a different surface.
    const directory = resolveSearchScope("/search", "people");
    const directoryChoice = { key: searchScopeKey(directory, "people"), mode: "people" as const };
    const reportsSearch = resolveSearchScope("/search", null);
    expect(resolveSearchMode(reportsSearch, directoryChoice, searchScopeKey(reportsSearch, null)))
      .toBe("reports");
  });

  it("starts Chats on Messages and refuses a mode it does not offer", () => {
    const chats = resolveSearchScope("/chats", null);
    const key = searchScopeKey(chats, null);
    expect(resolveSearchMode(chats, null, key)).toBe("messages");
    expect(resolveSearchMode(chats, { key, mode: "people" }, key)).toBe("people");
    expect(resolveSearchMode(chats, { key, mode: "reports" }, key)).toBe("messages");
  });
});

describe("report filters over a complete collection", () => {
  const wallet = post({ id: "a", title: "Wallet", createdAt: "2026-01-03T00:00:00.000Z" });
  const phone = post({
    id: "b",
    title: "Phone",
    type: "FOUND",
    category: "Phones & Tablets",
    status: "RECOVERED",
    eventDate: "2026-01-04",
    createdAt: "2026-01-04T00:00:00.000Z",
  });

  it("keeps only the selected type, category and status", () => {
    const filters = { type: "LOST", category: "", status: "", sort: "newest" as const, dateFrom: "", dateTo: "" };
    expect(filterAndOrderReports([wallet, phone], filters).map((row) => row.id)).toEqual(["a"]);
  });

  it("orders newest first by default and oldest when asked", () => {
    const base = { type: "", category: "", status: "", dateFrom: "", dateTo: "" };
    expect(filterAndOrderReports([wallet, phone], { ...base, sort: "newest" }).map((row) => row.id))
      .toEqual(["b", "a"]);
    expect(filterAndOrderReports([wallet, phone], { ...base, sort: "oldest" }).map((row) => row.id))
      .toEqual(["a", "b"]);
  });

  it("bounds the report's event date, not its row creation time", () => {
    const filters = { type: "", category: "", status: "", sort: "newest" as const, dateFrom: "2026-01-04", dateTo: "2026-01-04" };
    expect(filterAndOrderReports([wallet, phone], filters).map((row) => row.id)).toEqual(["b"]);
  });
});

describe("people directory link", () => {
  it("keeps the standalone scope and carries the typed query", () => {
    expect(peopleDirectoryHref("  amira ")).toBe("/search?scope=people&people=amira");
    expect(peopleDirectoryHref("")).toBe("/search?scope=people");
  });
});

describe("recovered collection search", () => {
  it("reads every unique recovery row once and returns only its own matches", async () => {
    io.listMyRecoveries.mockResolvedValue([
      { lostPostId: "a" },
      { lostPostId: "b" },
      { lostPostId: "c" },
      // The same report can back two recovery rows; it must be fetched once.
      { lostPostId: "a" },
    ]);
    io.fetchPost.mockImplementation(async (id: string) => {
      if (id === "c") throw new ApiError("Post not found", 404);
      // The category is matched too, so the non-match must not inherit the
      // fixture's wallet category and match on that alone.
      return post({
        id,
        title: id === "a" ? "Blue wallet" : "Red phone",
        ...(id === "a" ? {} : { category: "Phones & Tablets" }),
      });
    });

    const matches = await searchRecoveredReports("wallet");

    // Three unique ids, not four membership rows.
    expect(io.fetchPost).toHaveBeenCalledTimes(3);
    expect(matches.map((row) => row.id)).toEqual(["a"]);
  });

  it("returns the whole collection for an empty query so a filter-only search can narrow it", async () => {
    io.listMyRecoveries.mockResolvedValue([{ lostPostId: "a" }, { lostPostId: "b" }]);
    io.fetchPost.mockImplementation(async (id: string) => post({ id }));

    await expect(searchRecoveredReports("   ")).resolves.toHaveLength(2);
  });

  it("drops a genuinely missing report but flags a transient read as retryable", async () => {
    io.listMyRecoveries.mockResolvedValue([
      { lostPostId: "gone" },
      { lostPostId: "offline" },
      { lostPostId: "ok" },
    ]);
    io.fetchPost.mockImplementation(async (id: string) => {
      if (id === "gone") throw new ApiError("Post not found", 404);
      if (id === "offline") throw new Error("network down");
      return post({ id });
    });

    const collection = await loadRecoveredCollection();

    // The gone report is absent; the transient failure makes the read retryable
    // instead of silently claiming the collection is smaller than it is.
    expect(collection.posts.map((row) => row.id)).toEqual(["ok"]);
    expect(collection.retryable).toBe(true);
  });

  it("bounds how many recovered titles are read at once", async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `p${index}`);
    io.listMyRecoveries.mockResolvedValue(ids.map((lostPostId) => ({ lostPostId })));
    let inFlight = 0;
    let peak = 0;
    io.fetchPost.mockImplementation(async (id: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return post({ id });
    });

    const collection = await loadRecoveredCollection();

    expect(collection.posts).toHaveLength(10);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it("narrows a collection already in memory without another read", () => {
    const loaded = [
      post({ id: "a", title: "Blue wallet" }),
      // Category is one of the matched fields; a phone in the wallet category
      // would legitimately match "wallet", so keep the fixture unambiguous.
      post({ id: "b", title: "Red phone", category: "Phones & Tablets" }),
    ];
    expect(searchRecoveredPosts(loaded, "wallet").map((row) => row.id)).toEqual(["a"]);
    expect(searchRecoveredPosts(loaded, "   ").map((row) => row.id)).toEqual(["a", "b"]);
  });
});
