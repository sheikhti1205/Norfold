// @vitest-environment jsdom
import type { PostItem, PostStatus, PostType } from "@norfold/shared";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostCard } from "./PostCard";
import { PostCardContent } from "./PostCardContent";
import { PostNavigationProvider } from "./PostNavigation";
import { HoverLabelProvider } from "./HoverLabel";
import { FeedLoveProvider, type FeedPatchItem } from "../hooks/useFeedLove";

const { feedFetchMock, loveToggleMock } = vi.hoisted(() => ({
  feedFetchMock: vi.fn(),
  loveToggleMock: vi.fn(),
}));

vi.mock("../services/feedReactions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/feedReactions")>();
  return {
    ...actual,
    fetchFeedReactionState: feedFetchMock,
    toggleReaction: loveToggleMock,
  };
});

// The share sheet reads the signed-in account for its people list, and this
// file mounts cards without the app shell. Only `useAuth` is overridden; every
// other auth export (and `useOptionalAuth`) stays the real one.
vi.mock("../auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth")>()),
  useAuth: () => ({ user: { id: "u1", username: "alice" } }),
}));

function LocationProbe() {
  const loc = useLocation();
  return <><div data-testid="location">{`${loc.pathname}${loc.search}`}</div><output data-testid="navigation-state">{JSON.stringify(loc.state)}</output></>;
}

function post(overrides: Partial<PostItem> = {}): PostItem {
  const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
  return {
    id: "p1",
    userId: "u1",
    author: { id: "u1", username: "alice" },
    type: "LOST",
    status: "OPEN",
    title: "Golden Retriever near Riverside Park",
    description: "Our beloved dog Max went missing this morning near the park entrance.",
    category: "Pets",
    eventDate: "2026-09-29",
    latitude: null,
    longitude: null,
    locationLabel: "Riverside Park, Austin, TX",
    youtubeUrl: null,
    createdAt: twoHoursAgo,
    updatedAt: twoHoursAgo,
    likeCount: 24,
    dislikeCount: 1,
    ratingAvg: 4.5,
    ratingCount: 2,
    commentCount: 3,
    attachments: [],
    ...overrides,
  } as PostItem;
}

function imageAttachments(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `a${i + 1}`,
    fileUrl: `https://cdn.example/a${i + 1}.jpg`,
    mimeType: "image/jpeg",
    fileName: `a${i + 1}.jpg`,
    fileSize: 10,
    createdAt: "2026-09-29T00:00:00.000Z",
  }));
}

function imagePost(count = 1, overrides: Partial<PostItem> = {}) {
  return post({ attachments: imageAttachments(count), ...overrides } as Partial<PostItem>);
}

/** Home-feed content always renders inside the feed love provider (as Home does). */
function renderHomeFeed(
  target: PostItem,
  opts: {
    items?: PostItem[];
    patchItem?: (id: string, patch: Partial<PostItem>) => void;
    reactions?: Record<string, { myReaction: "LIKE" | "DISLIKE" | null; myRating: number | null }>;
  } = {},
) {
  feedFetchMock.mockResolvedValue(opts.reactions ?? {});
  const patchItem = (opts.patchItem ?? vi.fn()) as ReturnType<typeof vi.fn>;
  const view = render(
    <MemoryRouter>
      <FeedLoveProvider
        items={opts.items ?? [target]}
        patchItem={patchItem as unknown as FeedPatchItem}
      >
        <PostCardContent post={target} layout="home-feed" />
      </FeedLoveProvider>
    </MemoryRouter>,
  );
  return { ...view, patchItem };
}

beforeEach(() => {
  vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", "https://norfold.test");
  feedFetchMock.mockReset();
  loveToggleMock.mockReset();
  feedFetchMock.mockResolvedValue({});
  loveToggleMock.mockResolvedValue({
    postId: "p1",
    likeCount: 25,
    dislikeCount: 1,
    myReaction: "LIKE",
  });
});

afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

describe("PostCardContent home-feed (content-first Home layout)", () => {
  it("shows a Lost status chip with icon + text and keeps time as a separate element", () => {
    renderHomeFeed(imagePost());
    const chip = screen.getByTestId("post-status-chip");
    expect(chip.textContent).toMatch(/lost/i);
    // Icon + text redundancy: meaning must not be color-only.
    expect(chip.querySelector("svg")).toBeTruthy();
    const time = screen.getByTestId("post-time");
    expect(time.textContent).toMatch(/2h ago/);
    expect(time.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_CONTAINS).toBe(0);
    expect(chip.compareDocumentPosition(time) & Node.DOCUMENT_POSITION_CONTAINS).toBe(0);
  });

  it("shows a Found status chip with icon + text", () => {
    renderHomeFeed(imagePost(1, { type: "FOUND" as PostType }));
    const chip = screen.getByTestId("post-status-chip");
    expect(chip.textContent).toMatch(/found/i);
    expect(chip.querySelector("svg")).toBeTruthy();
  });

  it("uses a strong sans title, not the editorial serif", () => {
    renderHomeFeed(imagePost());
    const title = screen.getByRole("heading", { name: "Golden Retriever near Riverside Park" });
    expect(title.className).toContain("fb-feed-title");
    expect(title.className).not.toContain("fb-editorial-title");
    expect(title.className).toMatch(/line-clamp-2/);
  });

  it("renders a fitting description without exposing markdown syntax", () => {
    renderHomeFeed(post({ description: "**Urgent**: lost near the *river* `trail`." }));
    const body = screen.getByTestId("post-description");
    expect(body.textContent).toBe("Urgent: lost near the river trail.");
    expect(body.textContent).not.toContain("**");
  });

  it("omits the description element when empty", () => {
    renderHomeFeed(post({ description: "" }));
    expect(screen.queryByTestId("post-description")).toBeNull();
  });

  it("carries category and location as labelled controls, not a second text row", () => {
    const { rerender } = renderHomeFeed(post());
    expect(screen.queryByTestId("post-location")).toBeNull();
    expect(screen.queryByTestId("post-category")).toBeNull();
    const category = screen.getByRole("button", { name: "Category: Pets" });
    const location = screen.getByRole("button", { name: "Location: Riverside Park, Austin, TX" });
    expect(category.querySelector("svg")).toBeTruthy();
    expect(location.querySelector("svg")).toBeTruthy();
    rerender(
      <MemoryRouter>
        <FeedLoveProvider items={[post({ locationLabel: null })]} patchItem={vi.fn() as unknown as FeedPatchItem}>
          <PostCardContent post={post({ locationLabel: null })} layout="home-feed" />
        </FeedLoveProvider>
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Category: Pets" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Location: / })).toBeNull();
  });

  it("reveals a metadata label on focus and on touch tap, never a sheet", () => {
    render(
      <MemoryRouter>
        <HoverLabelProvider>
          <FeedLoveProvider items={[post()]} patchItem={vi.fn() as unknown as FeedPatchItem}>
            <PostCardContent post={post()} layout="home-feed" />
          </FeedLoveProvider>
        </HoverLabelProvider>
      </MemoryRouter>,
    );
    const category = screen.getByRole("button", { name: "Category: Pets" });
    fireEvent.focusIn(category);
    expect(document.querySelector(".fb-hover-label")?.textContent).toBe("Pets");
    fireEvent.focusOut(category);
    expect(document.querySelector(".fb-hover-label")).toBeNull();
    fireEvent.pointerUp(category, { pointerType: "touch" });
    expect(document.querySelector(".fb-hover-label")?.textContent).toBe("Pets");
    fireEvent.pointerDown(document.body);
    expect(document.querySelector(".fb-hover-label")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("maps the semantic status chip over the five allowed labels only", () => {
    const cases: Array<{ type: PostType; status: PostStatus; label: string }> = [
      { type: "LOST", status: "OPEN", label: "Lost" },
      { type: "FOUND", status: "OPEN", label: "Found" },
      { type: "LOST", status: "MATCHED", label: "Matched" },
      { type: "LOST", status: "RECOVERED", label: "Recovered" },
      { type: "FOUND", status: "CLOSED", label: "Closed" },
    ];
    for (const { type, status, label } of cases) {
      const target = post({ type, status });
      const { unmount } = renderHomeFeed(target);
      const chip = screen.getByTestId("post-status-chip");
      expect(chip.textContent).toBe(label);
      unmount();
    }
  });

  it("has separate Like, Comments and Share controls outside the report link", () => {
    renderHomeFeed(imagePost());
    const detail = screen.getByTestId("home-feed-detail-link");
    const love = screen.getByTestId("home-feed-love");
    const comments = screen.getByRole("link", { name: /comments, 3/i });
    const share = screen.getByRole("button", { name: /share report/i });
    for (const control of [love, comments, share]) expect(detail.contains(control)).toBe(false);
    expect(comments.getAttribute("href")).toBe("/posts/p1#detail-comments");
    expect(love.textContent).toContain("24");
    expect(screen.getAllByText("24")).toHaveLength(1);
    expect(screen.queryByText("4.5")).toBeNull();
  });

  it("opens the share sheet in the same tap, with no menu detour", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { configurable: true, value: share });
    renderHomeFeed(imagePost());
    fireEvent.click(screen.getByRole("button", { name: /share report/i }));

    // One tap reaches the app's own sheet: not a menu, and not the platform's
    // share sheet behind it.
    expect(screen.queryByRole("menu")).toBeNull();
    expect(await screen.findByRole("dialog", { name: "Share report" })).toBeTruthy();
    expect(share).not.toHaveBeenCalled();
  });

  it("copies the canonical link from the sheet's Copy link, and a second tap opens it again", async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "share", { configurable: true, value: share });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    renderHomeFeed(imagePost());
    fireEvent.click(screen.getByRole("button", { name: /share report/i }));
    const first = await screen.findByRole("dialog", { name: "Share report" });
    // The tap alone copies nothing; the sheet's own action is the copy.
    expect(writeText).not.toHaveBeenCalled();
    fireEvent.click(within(first).getByRole("button", { name: "Copy link" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(
      "https://norfold.test/api/share/p1",
    ));
    expect(share).not.toHaveBeenCalled();

    // Escape closes it (the focus trap listens on `document`), and the next
    // share tap opens the sheet again.
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Share report" })).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: /share report/i }));
    expect(await screen.findByRole("dialog", { name: "Share report" })).toBeTruthy();
  });

  it("names the author once, without competing with the title", () => {
    renderHomeFeed(imagePost());
    const identity = screen.getByRole("link", { name: "Open alice's profile" });
    expect(identity.textContent).toContain("alice");
    expect(screen.getByTestId("home-feed-content").textContent).not.toContain("@alice");
  });

  it("reserves image geometry while loading and falls back with a label on failure", () => {
    renderHomeFeed(imagePost());
    const frame = screen.getByTestId("post-image-state");
    expect(frame.getAttribute("data-state")).toBe("loading");
    expect(frame.className).toContain("fb-feed-img");
    fireEvent.error(screen.getByAltText("Photo for Golden Retriever near Riverside Park"));
    expect(screen.getByTestId("post-image-state").getAttribute("data-state")).toBe("failed");
    expect(screen.getByRole("img", { name: "Photo unavailable" })).toBeTruthy();
  });

  it("renders a compact text-first card with no media box when there is no photo", () => {
    renderHomeFeed(post());
    expect(screen.queryByTestId("home-feed-no-photo")).toBeNull();
    expect(screen.queryByTestId("post-image-state")).toBeNull();
    expect(screen.queryByTestId("feed-media-viewport")).toBeNull();
    expect(screen.queryByTestId("carousel-dot")).toBeNull();
    // The report still reads: status, title, body, actions.
    expect(screen.getByTestId("post-status-chip")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Golden Retriever near Riverside Park" })).toBeTruthy();
    expect(screen.getByTestId("home-feed-actions")).toBeTruthy();
  });

  it("shows swipe dots instead of a badge for multiple photos, and none for one", () => {
    const { unmount } = renderHomeFeed(imagePost(3));
    expect(screen.queryByTestId("photo-count")).toBeNull();
    expect(screen.getAllByTestId("carousel-dot")).toHaveLength(3);
    unmount();
    renderHomeFeed(imagePost(1));
    expect(screen.queryAllByTestId("carousel-dot")).toHaveLength(0);
  });

  it("carries the shared media + title ids when enableSharedMedia", () => {
    feedFetchMock.mockResolvedValue({});
    render(
      <MemoryRouter>
        <FeedLoveProvider items={[imagePost()]} patchItem={vi.fn() as unknown as FeedPatchItem}>
          <PostCardContent post={imagePost()} layout="home-feed" enableSharedMedia />
        </FeedLoveProvider>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("post-image-state").getAttribute("data-shared-media")).toBe(
      "fb-post-media-p1",
    );
    expect(
      screen
        .getByRole("heading", { name: "Golden Retriever near Riverside Park" })
        .getAttribute("data-shared-title"),
    ).toBe("fb-post-title-p1");
  });

  it("never conflates LOST/FOUND type with a resolved lifecycle state", () => {
    renderHomeFeed(
      imagePost(1, { type: "FOUND" as PostType, status: "RECOVERED" as PostStatus }),
    );
    // A recovered FOUND report reads as Recovered, never as the stale type.
    const chip = screen.getByTestId("post-status-chip");
    expect(chip.textContent).toBe("Recovered");
    expect(chip.getAttribute("data-status")).toBe("recovered");
  });

  it("keeps the card understandable to assistive tech in logical order", () => {
    renderHomeFeed(imagePost());
    const card = screen.getByTestId("home-feed-content");
    const order = within(card)
      .getAllByTestId(/post-status-chip|post-time|post-title|post-description|post-meta|post-footer/)
      .map((el) => el.getAttribute("data-testid"));
    expect(order[0]).toBe("post-time");
    expect(order).toContain("post-title");
    expect(order).toContain("post-meta");
    // The status is the title's right-hand fact, not a row above it.
    const titleRow = screen.getByTestId("post-title").parentElement!;
    expect(titleRow.contains(screen.getByTestId("post-status-chip"))).toBe(true);
    expect(order.indexOf("post-status-chip")).toBeGreaterThan(order.indexOf("post-title"));
    expect(order.indexOf("post-footer")).toBeGreaterThan(order.indexOf("post-title"));
    // The action row is the last interactive region.
    expect(order.indexOf("post-footer")).toBe(order.length - 1);
  });

  it("meets the 48px minimum touch target on the Like toggle", () => {
    renderHomeFeed(imagePost());
    const love = screen.getByTestId("home-feed-love");
    expect(love.className).toMatch(/min-h-\[48px\]/);
    expect(love.className).toMatch(/min-w-\[48px\]/);
  });

  it("shows and announces a failure message when a Like toggle fails", async () => {
    const heard: string[] = [];
    const handler = (e: Event) => {
      heard.push((e as CustomEvent<string>).detail ?? "");
    };
    window.addEventListener("norfold:announce", handler);
    try {
      renderHomeFeed(imagePost());
      loveToggleMock.mockRejectedValueOnce(new Error("offline"));
      fireEvent.click(screen.getByTestId("home-feed-love"));
      expect((await screen.findByTestId("home-feed-love-error")).textContent).toMatch(/try again/i);
      await waitFor(() => expect(heard.join(" ")).toMatch(/try again/i));
    } finally {
      window.removeEventListener("norfold:announce", handler);
    }
  });

  it("disables the Like toggle while a toggle is in flight", async () => {
    let release!: (value: unknown) => void;
    loveToggleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    renderHomeFeed(imagePost());
    const love = screen.getByTestId("home-feed-love") as HTMLButtonElement;
    expect(love.disabled).toBe(false);
    fireEvent.click(love);
    await waitFor(() => expect(love.disabled).toBe(true));
    release({ postId: "p1", likeCount: 25, dislikeCount: 1, myReaction: "LIKE" });
    await waitFor(() => expect(love.disabled).toBe(false));
  });

  it("exposes aria-busy while a Like toggle is in flight", async () => {
    let release!: (value: unknown) => void;
    loveToggleMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    renderHomeFeed(imagePost());
    const love = screen.getByTestId("home-feed-love");
    expect(love.getAttribute("aria-busy")).toBe("false");
    fireEvent.click(love);
    await waitFor(() => expect(love.getAttribute("aria-busy")).toBe("true"));
    release({ postId: "p1", likeCount: 25, dislikeCount: 1, myReaction: "LIKE" });
    await waitFor(() => expect(love.getAttribute("aria-busy")).toBe("false"));
  });

  it("treats a rapid second tap as a silent no-op, never a false failure", async () => {
    const heard: string[] = [];
    const handler = (e: Event) => {
      heard.push((e as CustomEvent<string>).detail ?? "");
    };
    window.addEventListener("norfold:announce", handler);
    try {
      let release!: (value: unknown) => void;
      loveToggleMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      );
      renderHomeFeed(imagePost());
      const love = screen.getByTestId("home-feed-love");
      fireEvent.click(love);
      await waitFor(() => expect(love.getAttribute("data-pending")).toBe("true"));
      // Second tap lands while the first request is still in flight.
      fireEvent.click(love);
      // Exactly one request leaves the device; the second tap sends nothing.
      expect(loveToggleMock).toHaveBeenCalledTimes(1);
      release({ postId: "p1", likeCount: 25, dislikeCount: 1, myReaction: "LIKE" });
      await waitFor(() => expect(love.getAttribute("data-pending")).toBe("false"));
      expect(screen.queryByTestId("home-feed-love-error")).toBeNull();
      // And nothing was announced: no false failure reached the user.
      expect(heard.join(" ")).not.toMatch(/try again/i);
    } finally {
      window.removeEventListener("norfold:announce", handler);
    }
  });
});

describe("home-feed detail link + Like action siblings (never nested)", () => {
  it("routes the card body through a detail link to the post", () => {
    renderHomeFeed(imagePost());
    const link = screen.getByTestId("home-feed-detail-link");
    expect(link.getAttribute("href")).toBe("/posts/p1");
    expect(link.textContent).toContain("Golden Retriever near Riverside Park");
  });

  it("renders the Like toggle as a sibling of the detail link, never inside it", () => {
    render(
      <MemoryRouter>
        <PostCard index={0} variant="home-feed">
          <FeedLoveProvider items={[imagePost()]} patchItem={vi.fn() as unknown as FeedPatchItem}>
            <PostCardContent post={imagePost()} layout="home-feed" />
          </FeedLoveProvider>
        </PostCard>
      </MemoryRouter>,
    );
    const card = screen.getByTestId("post-card");
    const link = screen.getByTestId("home-feed-detail-link");
    const like = screen.getByRole("button", { name: /^Like, \d+ likes?$/ });
    expect(card.contains(link)).toBe(true);
    expect(card.contains(like)).toBe(true);
    expect(link.contains(like)).toBe(false);
    expect(like.closest("a")).toBeNull();
    // No nested interactive controls anywhere in the card.
    expect(card.querySelector("a button")).toBeNull();
    expect(card.querySelector("button a")).toBeNull();
  });

  it("keeps the home-feed card shell free of a wrapping link (siblings own navigation)", () => {
    render(
      <MemoryRouter>
        <PostCard index={5} variant="home-feed">
          <FeedLoveProvider items={[imagePost()]} patchItem={vi.fn() as unknown as FeedPatchItem}>
            <PostCardContent post={imagePost()} layout="home-feed" />
          </FeedLoveProvider>
        </PostCard>
      </MemoryRouter>,
    );
    const card = screen.getByTestId("post-card");
    // No ancestor link wraps the card: identity, content and the comments
    // shortcut are separate destinations.
    expect(card.closest("a")).toBeNull();
    const links = [...card.querySelectorAll("a[href]")].map((link) => link.getAttribute("href"));
    // The identity link carries the report context so the profile can
    // revalidate where the person was opened from.
    expect(links).toEqual(["/u/alice?report=p1", "/posts/p1", "/posts/p1#detail-comments"]);
  });
});

describe("home-feed Like/Unlike", () => {
  it("offers an unpressed Like toggle showing the live like count", async () => {
    renderHomeFeed(imagePost());
    await waitFor(() => expect(feedFetchMock).toHaveBeenCalledTimes(1));
    const love = screen.getByRole("button", { name: /^Like, \d+ likes?$/ });
    expect(love.getAttribute("aria-pressed")).toBe("false");
    expect(love.textContent).toContain("24");
  });

  it("reflects a previously liked post as pressed after batch hydration", async () => {
    renderHomeFeed(imagePost(), {
      reactions: { p1: { myReaction: "LIKE", myRating: null } },
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Like, \d+ likes?$/ }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
  });

  it("likes optimistically through LIKE and patches the feed cache item", async () => {
    loveToggleMock.mockResolvedValue({
      postId: "p1",
      likeCount: 30,
      dislikeCount: 1,
      myReaction: "LIKE",
    });
    const { patchItem } = renderHomeFeed(imagePost());
    await waitFor(() => expect(feedFetchMock).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: /^Like, \d+ likes?$/ }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Like, \d+ likes?$/ }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    // Like goes through the existing LIKE reaction — never a canonical kind.
    expect(loveToggleMock).toHaveBeenCalledWith("p1", null, "LIKE");
    // Optimistic patch (+1) then server reconciliation land in the feed cache.
    expect(patchItem).toHaveBeenCalledWith("p1", { likeCount: 25, dislikeCount: 1 });
    await waitFor(() =>
      expect(patchItem).toHaveBeenCalledWith("p1", { likeCount: 30, dislikeCount: 1 }),
    );
  });

  it("unlikes a liked post through null", async () => {
    loveToggleMock.mockResolvedValue({
      postId: "p1",
      likeCount: 23,
      dislikeCount: 1,
      myReaction: null,
    });
    const { patchItem } = renderHomeFeed(imagePost(), {
      reactions: { p1: { myReaction: "LIKE", myRating: null } },
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Like, \d+ likes?$/ }).getAttribute("aria-pressed")).toBe(
        "true",
      ),
    );
    patchItem.mockClear();

    fireEvent.click(screen.getByRole("button", { name: /^Like, \d+ likes?$/ }));

    expect(loveToggleMock).toHaveBeenCalledWith("p1", "LIKE", "LIKE");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /^Like, \d+ likes?$/ }).getAttribute("aria-pressed"),
      ).toBe("false"),
    );
    expect(patchItem).toHaveBeenCalled();
  });
});

describe("home-feed media polish (edge-to-edge cover for loaded photos)", () => {
  it("marks a decoded photo loaded so the cover-crop style applies", () => {
    renderHomeFeed(imagePost());
    fireEvent.load(screen.getByAltText("Photo for Golden Retriever near Riverside Park"));
    const frame = screen.getByTestId("post-image-state");
    expect(frame.getAttribute("data-state")).toBe("loaded");
    expect(frame.className).toContain("fb-feed-img");
    // Loaded frames carry no placeholder/outline helper class.
    expect(frame.className).not.toContain("fb-feed-img-none");
  });

  it("keeps no-photo cards text-first with no fake image geometry", () => {
    renderHomeFeed(post());
    expect(screen.queryByTestId("home-feed-no-photo")).toBeNull();
    expect(screen.queryByTestId("feed-media-viewport")).toBeNull();
    expect(screen.getByRole("button", { name: /^Like, \d+ likes?$/ })).toBeTruthy();
  });
});

describe("home-feed content-first interactions", () => {
  it.each(["title", "comments"])("opens %s with its signed-in background context on wide screens", (target) => {
    vi.stubGlobal("innerWidth", 1024);
    try {
      render(<MemoryRouter initialEntries={["/search?q=wallet"]}>
        <PostNavigationProvider value="viewer">
          <FeedLoveProvider items={[imagePost()]} patchItem={vi.fn() as unknown as FeedPatchItem}>
            <PostCardContent post={imagePost()} layout="home-feed" />
          </FeedLoveProvider>
        </PostNavigationProvider>
        <LocationProbe />
      </MemoryRouter>);
      fireEvent.click(target === "title" ? screen.getByTestId("home-feed-detail-link") : screen.getByRole("link", { name: "Comments, 3" }));
      const state = JSON.parse(screen.getByTestId("navigation-state").textContent!);
      expect(state).toMatchObject({ postBackground: { viewerId: "viewer", location: { pathname: "/search", search: "?q=wallet" } } });
      expect(screen.getByTestId("location").textContent).toBe("/posts/p1");
    } finally { vi.unstubAllGlobals(); }
  });

  it("opens the report when a feed photo is tapped, not the fullscreen viewer", () => {
    const target = imagePost(4);
    render(<MemoryRouter initialEntries={["/"]}>
      <FeedLoveProvider items={[target]} patchItem={vi.fn() as unknown as FeedPatchItem}>
        <PostCardContent post={target} layout="home-feed" />
      </FeedLoveProvider>
      <LocationProbe />
    </MemoryRouter>);
    const track = screen.getByTestId("feed-media-track");
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 300 });
    track.scrollLeft = 2 * 300;
    fireEvent.scroll(track);
    fireEvent.click(screen.getAllByTestId("feed-slide")[2]!);
    expect(screen.getByTestId("location").textContent).toBe("/posts/p1");
    // The fullscreen viewer belongs to the report detail stage.
    expect(screen.queryByTestId("media-viewer")).toBeNull();
  });

  it("neither navigates nor opens the viewer when the carousel is swiped", () => {
    const target = imagePost(4);
    render(<MemoryRouter initialEntries={["/"]}>
      <FeedLoveProvider items={[target]} patchItem={vi.fn() as unknown as FeedPatchItem}>
        <PostCardContent post={target} layout="home-feed" />
      </FeedLoveProvider>
      <LocationProbe />
    </MemoryRouter>);
    const track = screen.getByTestId("feed-media-track");
    Object.defineProperty(track, "clientWidth", { configurable: true, value: 300 });
    track.scrollLeft = 300;
    fireEvent.scroll(track);
    const slide = screen.getAllByTestId("feed-slide")[1]!;
    fireEvent.mouseDown(slide, { clientX: 260, clientY: 30 });
    fireEvent.click(slide, { clientX: 30, clientY: 34 });
    expect(screen.getByTestId("location").textContent).toBe("/");
    expect(screen.queryByTestId("media-viewer")).toBeNull();
  });

  it("expands the full rich description inline without navigating, then collapses", async () => {
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight");
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, "clientHeight");
    // jsdom has no layout; drive a real truncation measurement.
    Object.defineProperty(Element.prototype, "scrollHeight", { configurable: true, get: () => 96 });
    Object.defineProperty(Element.prototype, "clientHeight", { configurable: true, get: () => 40 });
    try {
      const target = imagePost(1, { description: "**Identifying details**: blue collar.\n\n[Owner notes](https://example.test/notes)" });
      render(
        <MemoryRouter initialEntries={["/"]}>
          <FeedLoveProvider items={[target]} patchItem={vi.fn() as unknown as FeedPatchItem}>
            <PostCardContent post={target} layout="home-feed" />
          </FeedLoveProvider>
          <LocationProbe />
        </MemoryRouter>,
      );
      const more = await screen.findByTestId("post-description-more");
      expect(more.textContent).toMatch(/see more/i);
      expect(more.tagName).toBe("BUTTON");
      expect(more.closest("a")).toBeNull();
      expect(more.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(more);
      expect(screen.getByTestId("location").textContent).toBe("/");
      expect(screen.getByText("Identifying details").tagName).toBe("STRONG");
      expect(screen.getByRole("link", { name: "Owner notes" }).getAttribute("href")).toBe("https://example.test/notes");
      const less = screen.getByRole("button", { name: "Show less" });
      expect(less.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(less);
      expect(screen.queryByRole("link", { name: "Owner notes" })).toBeNull();
      expect(screen.getByRole("button", { name: "See more" }).getAttribute("aria-expanded")).toBe("false");
      expect(screen.getByTestId("location").textContent).toBe("/");
    } finally {
      if (scrollHeight) Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
      else delete (Element.prototype as { scrollHeight?: unknown }).scrollHeight;
      if (clientHeight) Object.defineProperty(Element.prototype, "clientHeight", clientHeight);
      else delete (Element.prototype as { clientHeight?: unknown }).clientHeight;
    }
  });

  it("omits See more when the description is not truncated", () => {
    renderHomeFeed(imagePost());
    expect(screen.queryByTestId("post-description-more")).toBeNull();
  });

  it("renders ONE flat action row of icon-only actions", () => {
    renderHomeFeed(imagePost());
    const row = screen.getByTestId("post-action-row");
    // One row, not a three-column grid of button cards.
    expect(row.className).toMatch(/flex/);
    expect(row.className).toMatch(/flex-nowrap/);
    expect(row.className).not.toMatch(/grid/);
    // The group semantics live on the row itself.
    expect(row.getAttribute("role")).toBe("group");
    expect(row.getAttribute("aria-label")).toBe("Report actions");
    // The old `!important` utility pile is gone: the flat look now comes from
    // one scoped rule in the row's own stylesheet.
    const actions = screen.getByTestId("home-feed-actions");
    expect(actions.className).not.toMatch(/!/);
    expect(actions.className).not.toMatch(/grid/);
    expect(screen.getByTestId("home-feed-love")).toBeTruthy();
    expect(screen.getByRole("link", { name: /comments, 3/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /share report/i })).toBeTruthy();
  });

  it("keeps identity time local and the metadata controls in the identity row", () => {
    renderHomeFeed(imagePost());
    const time = screen.getByTestId("post-time");
    const meta = screen.getByTestId("post-meta");
    const identity = screen.getByRole("link", { name: "Open alice's profile" }).closest("header")!;
    expect(identity.contains(time)).toBe(true);
    expect(identity.contains(meta)).toBe(true);
    // The separate category row is gone: the footer holds only the actions.
    expect(screen.queryByTestId("post-category")).toBeNull();
    const footer = screen.getByTestId("post-footer");
    expect(footer.contains(meta)).toBe(false);
    expect(footer.contains(screen.getByTestId("home-feed-actions"))).toBe(true);
  });

  it("keeps the content navigation independent from identity and actions", () => {
    renderHomeFeed(post());
    const link = screen.getByTestId("home-feed-detail-link");
    expect(link.contains(screen.getByRole("link", { name: "Open alice's profile" }))).toBe(false);
    expect(link.contains(screen.getByRole("group", { name: "Report actions" }))).toBe(false);
  });
});
