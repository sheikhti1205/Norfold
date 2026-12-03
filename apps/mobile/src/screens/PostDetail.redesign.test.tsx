// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, RouterProvider, Routes, createMemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
  Plugins: {},
}));
vi.mock("@capacitor/app-launcher", () => ({
  AppLauncher: { openUrl: vi.fn() },
}));

const { postsMock, findMock, authState } = vi.hoisted(() => ({
  postsMock: {
    fetchPost: vi.fn(),
    fetchComments: vi.fn(),
    fetchSocialState: vi.fn(),
    addComment: vi.fn(),
    deleteComment: vi.fn(),
    reactToPost: vi.fn(),
    updatePostStatus: vi.fn(),
  },
  findMock: vi.fn(),
  authState: { user: { id: "u9", username: "reader" } as { id: string; username: string } | null },
}));

vi.mock("../services/posts", () => postsMock);
vi.mock("../services/realtime", () => ({
  joinPostRoom: vi.fn(),
  leavePostRoom: vi.fn(),
  onRealtime: vi.fn(() => () => {}),
}));
// This screen renders without the app shell, and the in-app share sheet it now
// opens reads the same `useAuth`. Override only that hook; every other auth
// export stays real so the mock can never be a partial module.
vi.mock("../auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth")>()),
  useAuth: () => ({ user: authState.user }),
}));
vi.mock("../services/possibleMatches", () => ({ findPossibleMatches: findMock, applyMatchesEngineToRuntime: () => true }));
// Owner rendering also loads match activity. Keep that adjacent service hermetic;
// a fake useAuth user is not a real SDK session and must never reach its RPC owner.
vi.mock("../services/matches", () => ({
  listMyMatches: vi.fn().mockResolvedValue([]),
  proposeMatch: vi.fn(),
  confirmMatch: vi.fn(),
  cancelMatch: vi.fn(),
  handoverMatch: vi.fn(),
}));

import { PostDetail } from "./PostDetail";
import { DEFAULT_APPEARANCE, saveAppearance } from "../appearance";

const LONG_DESC = `# Lost wallet\n\nThis is a **very long** description with [a link](https://example.com). `.repeat(30);

const basePost = {
  id: "p1",
  userId: "u2",
  author: { id: "u2", username: "owner" },
  type: "LOST",
  status: "OPEN",
  title: "Lost wallet",
  description: LONG_DESC,
  category: "Accessories",
  eventDate: "2026-09-01",
  latitude: 23.8,
  longitude: 90.4,
  locationLabel: "Central Park",
  youtubeUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  likeCount: 4,
  dislikeCount: 1,
  ratingAvg: 4.5,
  ratingCount: 2,
  commentCount: 7,
  attachments: [
    { id: "a1", mimeType: "image/jpeg", fileUrl: "https://cdn.example/a1.jpg", displayOrder: 1 },
    { id: "a2", mimeType: "image/jpeg", fileUrl: "https://cdn.example/a2.jpg", displayOrder: 2 },
  ],
};

function comment(i: number) {
  return {
    id: `c${i}`,
    postId: "p1",
    body: `comment body ${i}`,
    createdAt: "2026-09-02T00:00:00.000Z",
    updatedAt: "2026-09-02T00:00:00.000Z",
    author: { id: `u${i}`, username: `user${i}` },
  };
}

function renderDetail(entry = "/posts/p1") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/posts/:id" element={<PostDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}
describe("PostDetail redesign (UXN-3)", () => {
  beforeEach(() => {
    // The share path builds a public link, which reads this var and throws when
    // it is unset. Stub it so the suite is hermetic (a fresh worktree has no
    // untracked .env.local) instead of depending on the developer's env file.
    vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", "https://norfold.test");
    authState.user = { id: "u9", username: "reader" };
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockResolvedValue([0, 1, 2, 3, 4, 5, 6].map(comment));
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 2, matches: [] });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("discloses visually overflowing description with See more/less and retains all text", async () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(300);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    renderDetail();
    const more = await screen.findByRole("button", { name: /see more/i });
    expect(screen.getByTestId("post-description").textContent?.length).toBeGreaterThan(280);
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    const less = await screen.findByRole("button", { name: /show less/i });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(less);
    expect(await screen.findByRole("button", { name: /see more/i })).toBeTruthy();
  });

  it("uses rendered overflow, not a 280-character budget, for disclosure", async () => {
    vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(180);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(100);
    postsMock.fetchPost.mockResolvedValue({ ...basePost, description: "Blue\nleather\nwallet\nwith\na\nsmall\nzip." });
    renderDetail();
    expect(await screen.findByRole("button", { name: "See more" })).toBeTruthy();
  });

  it("comments action scrolls to the Comments section", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
    renderDetail();
    const action = await screen.findByRole("button", { name: /comments, 7/i });
    fireEvent.click(action);
    expect(scrollSpy).toHaveBeenCalled();
  });

  it("uses shared identity before content, inline description before media, and Save in overflow", async () => {
    renderDetail();
    const summary = await screen.findByRole("region", { name: "Report summary" });
    const identity = within(summary).getByRole("link", { name: "Open owner's profile" });
    const title = within(summary).getByRole("heading", { level: 1, name: /Lost wallet/ });
    expect(identity.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const description = screen.getByTestId("post-description");
    const photo = screen.getByRole("button", { name: "Open photo 1 of 2 fullscreen" });
    expect(description.compareDocumentPosition(photo) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(identity.getAttribute("href")).toMatch(/^\/u\/owner\?report=/);
    expect(within(screen.getByRole("group", { name: "Report actions" })).queryByRole("button", { name: "Save report" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More report actions" }));
    expect(await screen.findByRole("menuitem", { name: "Save report" })).toBeTruthy();
  });

  it("clears a pending Close confirmation when the report is replaced in place", async () => {
    // The contextual desktop modal reuses this component for a different
    // report. A confirmation asked about report A must never write to B. The
    // modal layer makes the rest of the page inert, so the replacement arrives
    // as route delivery (Back/history/deep link), not as a click in the tree.
    authState.user = { id: "u2", username: "owner" };
    postsMock.fetchPost.mockImplementation(async (id: string) => ({
      ...basePost,
      id,
      title: id === "p2" ? "Second report" : "Lost wallet",
    }));
    const router = createMemoryRouter([{ path: "/posts/:id", element: <PostDetail /> }], { initialEntries: ["/posts/p1"] });
    render(<RouterProvider router={router} />);
    const group = await screen.findByRole("radiogroup", { name: "Post status" });
    fireEvent.click(within(group).getByRole("radio", { name: "Closed" }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    await act(async () => { await router.navigate("/posts/p2"); });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("heading", { level: 1, name: /Second report/ })).toBeTruthy();
    expect(postsMock.updatePostStatus).not.toHaveBeenCalled();
  });

  it("uses instant scroll under reduced motion", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
    const previousMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: () => ({
        matches: true,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
    try {
      renderDetail();
      const anchor = await screen.findByRole("button", { name: /comments, 7/i });
      fireEvent.click(anchor);
      expect(scrollSpy).toHaveBeenCalledWith(
        expect.objectContaining({ behavior: "instant" }),
      );
    } finally {
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: previousMatchMedia,
      });
    }
  });

  it("honors the Norfold Reduce Motion override even when the OS reports full motion", async () => {
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy as unknown as typeof Element.prototype.scrollIntoView;
    const previousMatchMedia = window.matchMedia;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      // OS reports FULL motion — the app-level override must still win.
      value: () => ({
        matches: false,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      }),
    });
    saveAppearance({ ...DEFAULT_APPEARANCE, reduceMotion: "reduce" });
    try {
      renderDetail();
      const anchor = await screen.findByRole("button", { name: /comments, 7/i });
      fireEvent.click(anchor);
      expect(scrollSpy).toHaveBeenCalledWith(
        expect.objectContaining({ behavior: "instant" }),
      );
    } finally {
      saveAppearance({ ...DEFAULT_APPEARANCE, reduceMotion: "system" });
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        writable: true,
        value: previousMatchMedia,
      });
    }
  });

  it("map and YouTube are absent until their disclosures open", async () => {
    renderDetail();
    await screen.findByRole("heading", { level: 1 });
    // MapLibre pivot: the native map's jsdom surface is the raster fallback
    // (`interactive-fallback-map`), not the pre-pivot `interactive-location-map`.
    expect(screen.queryByTestId("interactive-fallback-map")).toBeNull();
    expect(screen.queryByTestId("youtube-poster")).toBeNull();
    expect(screen.queryByTestId("youtube-player")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /view map/i }));
    expect(await screen.findByTestId("interactive-fallback-map")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /video attached/i }));
    expect(await screen.findByTestId("youtube-poster")).toBeTruthy();
  });

  it("shows >5 comments collapsed with View all N comments", async () => {
    renderDetail();
    await screen.findByText("comment body 0");
    expect(screen.queryByText("comment body 6")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /view all 7 comments/i }));
    expect(await screen.findByText("comment body 6")).toBeTruthy();
  });

  it("owner Manage report card renders near the top and only for the owner", async () => {
    authState.user = { id: "u2", username: "owner" };
    const { container } = renderDetail();
    const manage = await screen.findByRole("region", { name: /manage report/i });
    const article = container.querySelector("article")!;
    // Manage card must be inside the top article flow, before the overview section.
    expect(article.contains(manage)).toBe(true);
    const overview = await screen.findByTestId("detail-overview");
    expect(manage.compareDocumentPosition(overview) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("disables status changes on an already-recovered report without a write", async () => {
    authState.user = { id: "u2", username: "owner" };
    postsMock.fetchPost.mockResolvedValue({ ...basePost, status: "RECOVERED" });
    renderDetail();
    const picker = await screen.findByRole("radiogroup", { name: /post status/i });
    // Recovery is terminal: the canonical control is disabled before a click,
    // rather than promising a click-triggered error from an inactive control.
    const statuses = within(picker).getAllByRole("radio");
    expect(statuses).toHaveLength(2);
    expect(picker.getAttribute("aria-disabled")).toBe("true");
    for (const status of statuses) {
      expect(status.getAttribute("aria-disabled")).toBe("true");
      expect(status.getAttribute("tabindex")).toBe("-1");
    }
    fireEvent.click(within(picker).getByRole("radio", { name: /^open/i }));
    fireEvent.keyDown(picker, { key: "ArrowRight" });
    expect(postsMock.updatePostStatus).not.toHaveBeenCalled();
  });

  it("hides owner controls from non-owners", async () => {
    authState.user = { id: "u9", username: "reader" };
    renderDetail();
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("region", { name: /manage report/i })).toBeNull();
    expect(screen.queryByTestId("detail-edit-link")).toBeNull();
  });

  it("gives the owner an Edit details link in the manage card, outside the action row", async () => {
    authState.user = { id: "u2", username: "owner" };
    const { container } = renderDetail();
    const link = await screen.findByTestId("detail-edit-link");
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("/my/p1/edit");
    expect(link.textContent).toMatch(/edit details/i);
    // A native anchor is keyboard reachable without a custom tabindex.
    expect(link.getAttribute("tabindex")).toBeNull();
    const manage = screen.getByRole("region", { name: /manage report/i });
    expect(manage.contains(link)).toBe(true);
    // The compact four-slot action row keeps its shape: no fifth entry.
    const activity = container.querySelector("#detail-activity")!;
    expect(activity.contains(link)).toBe(false);
    expect(activity.querySelectorAll("[data-testid='detail-edit-link']").length).toBe(0);
  });

  it("social row keeps Like with count, and Share opens the sheet whose Copy link copies", async () => {
    postsMock.reactToPost.mockResolvedValue({ likeCount: 5, dislikeCount: 1 });
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    const nativeShare = vi.fn();
    // Install both explicitly: `Object.assign(navigator, …)` silently no-ops
    // when a clipboard/share property already exists on the object, which made
    // this assertion environment-order dependent. Same style as the other
    // clipboard tests in this suite.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    Object.defineProperty(navigator, "share", { configurable: true, value: nativeShare });
    renderDetail();
    const love = await screen.findByRole("button", { name: /like, 4 likes/i });
    fireEvent.click(love);
    await waitFor(() => expect(postsMock.reactToPost).toHaveBeenCalledWith("p1", "LIKE"));
    const share = screen.getByRole("button", { name: /share report/i });
    expect(share.textContent).not.toMatch(/\d/);

    // Share opens the in-app sheet. The tap itself copies and shares nothing;
    // copying is the sheet's own action, with the canonical report URL.
    fireEvent.click(share);
    const dialog = await screen.findByRole("dialog", { name: "Share report" });
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(nativeShare).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Copy link" }));
    await waitFor(() => expect(clipboard.writeText).toHaveBeenCalledWith(
      "https://norfold.test/api/share/p1",
    ));
    // Nothing is sent from any of this; the sheet only offers or copies a link.
    expect(nativeShare).not.toHaveBeenCalled();
  });

  it("feed comment links scroll and move focus to the existing comments section", async () => {
    const targets: Element[] = [];
    Element.prototype.scrollIntoView = function () { targets.push(this); };
    renderDetail("/posts/p1#detail-comments");
    const comments = await screen.findByTestId("detail-comments");
    await waitFor(() => expect(targets).toContain(comments));
    expect(document.activeElement).toBe(comments);
  });

  it("uses vertical sections, with the community average and a read-only personal rating", async () => {
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: 3 });
    renderDetail();
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryByRole("navigation", { name: /report sections/i })).toBeNull();
    const rating = screen.getByRole("region", { name: /community rating/i });
    expect(rating.textContent).toContain("4.5");
    // The personal rating is still readable, but it is no longer a control:
    // the client writes no arbitrary report score (D1).
    expect(rating.textContent).toContain("Your rating: 3 out of 5");
    expect(screen.queryByRole("radiogroup", { name: /your rating/i })).toBeNull();
    const summary = screen.getByRole("region", { name: /report summary/i });
    const hero = screen.getByTestId("detail-hero-track");
    expect(summary.compareDocumentPosition(hero) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(rating.compareDocumentPosition(screen.getByTestId("detail-overview")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("expands and focuses an exact linked comment beyond the preview", async () => {
    const linkedId = "5b6f7c8d-1234-4abc-8def-123456789012";
    postsMock.fetchComments.mockResolvedValue([0, 1, 2, 3, 4, 5].map(comment).concat({...comment(6), id:linkedId}));
    Element.prototype.scrollIntoView = () => {};
    renderDetail(`/posts/p1?comment=${linkedId}#detail-comments`);
    const body = await screen.findByText("comment body 6");
    await waitFor(() => expect(document.activeElement).toBe(body.closest("li")));
  });

  it("matches carry one local disclaimer rather than a duplicate footer landmark", async () => {
    findMock.mockResolvedValue({
      available: true,
      candidatesConsidered: 1,
      matches: [{
        post: { id: "p2", title: "Found wallet", category: "Accessories", photoUrl: null },
        similarity: 0.8,
        reasons: ["Same category"],
      }],
    });
    renderDetail();
    const disclaimers = await screen.findAllByText(/they are not confirmed matches/i);
    expect(disclaimers).toHaveLength(1);
    expect(disclaimers[0]?.getAttribute("role")).toBe("note");
    expect(screen.queryByRole("contentinfo")).toBeNull();
  });
});
