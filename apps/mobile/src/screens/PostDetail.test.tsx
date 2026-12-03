// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotionConfig } from "framer-motion";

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
const reportGate = vi.hoisted(() => ({ enabled: false }));
vi.mock("../services/commentAttachments", async (original) => ({
  ...await original<typeof import("../services/commentAttachments")>(),
  get COMMENT_REPORTS_ENABLED() { return reportGate.enabled; },
}));

vi.mock("../services/posts", () => postsMock);
vi.mock("../services/supabaseClient", () => ({ getSupabase: () => ({
  auth: { getSession: async () => ({ data: { session: authState.user ? { user: { id: authState.user.id } } : null } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }) },
  storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: "https://signed.test/comment.jpg" }, error: null }) }) },
}) }));
vi.mock("../services/realtime", () => ({
  joinPostRoom: vi.fn(),
  leavePostRoom: vi.fn(),
  onRealtime: vi.fn(() => () => {}),
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: authState.user }) }));
vi.mock("../services/possibleMatches", () => ({ findPossibleMatches: findMock, applyMatchesEngineToRuntime: () => true }));

// The recovery sheet has its own suite; this stand-in proves the detail
// screen opens it for a LOST report instead of writing a bare status.
const { recoverySheet, recoveryMode, recoveryService } = vi.hoisted(() => ({
  recoverySheet: { open: false, post: null as unknown },
  recoveryMode: { real: false },
  recoveryService: { markRecovered: vi.fn(), search: vi.fn() },
}));
vi.mock("../services/trust", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/trust")>(),
  markRecovered: (...args: unknown[]) => recoveryService.markRecovered(...args),
}));
vi.mock("../services/profile", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/profile")>(),
  searchProfilesByPrefix: (...args: unknown[]) => recoveryService.search(...args),
}));
vi.mock("../components/RecoverySheet", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/RecoverySheet")>();
  return {
    RecoverySheet: (props: {
      open: boolean;
      post: unknown;
      scopeKey?: string;
      onRecovered?: (id: string, post: unknown) => void;
    }) => {
      if (recoveryMode.real) {
        return <actual.RecoverySheet {...(props as React.ComponentProps<typeof actual.RecoverySheet>)} />;
      }
      recoverySheet.open = props.open;
      recoverySheet.post = props.post;
      if (!props.open) return null;
      return (
        <button type="button" onClick={() => props.onRecovered?.("ret-1", props.post)}>
          confirm recovery
        </button>
      );
    },
  };
});

import { PostDetail } from "./PostDetail";
import { mapCommentAttachmentRefs } from "../services/commentAttachments";
import { LiveRegion } from "../components/LiveRegion";
import { ApiError } from "../services/session";
import { clearReportPreviewCache } from "../services/reportPreviewCache";

beforeEach(() => {
  reportGate.enabled = false;
  authState.user = { id: "u9", username: "reader" };
});

// The report-preview cache is module-level memory. Without a per-test reset a
// referenced report id settled by an earlier `it` in this file is served from
// memory, so a later `it` that points several comments at it observes zero
// `fetchPost` calls instead of the single deduped read it asserts.
beforeEach(() => { clearReportPreviewCache(); });

const LONG = `a${"very".repeat(40)}longword`;

const basePost = {
  id: "p1",
  userId: "u2",
  author: { id: "u2", username: "owner" },
  type: "FOUND",
  status: "OPEN",
  title: LONG,
  description: "plain description",
  category: "Electronics",
  eventDate: "2026-09-01",
  latitude: 23.8,
  longitude: 90.4,
  locationLabel: LONG,
  youtubeUrl: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
  likeCount: 0,
  dislikeCount: 0,
  ratingAvg: null,
  ratingCount: 0,
  commentCount: 1,
  attachments: [],
};

const longComment = {
  id: "c1",
  postId: "p1",
  body: "plain comment",
  createdAt: "2026-09-02T00:00:00.000Z",
  updatedAt: "2026-09-02T00:00:00.000Z",
  author: { id: "u3", username: LONG },
};

/** The compact safety overflow is the ONE comment action surface. */
async function openCommentActions(author = "commenter") {
  fireEvent.click(await screen.findByRole("button", { name: `Actions for comment by ${author}` }));
  return screen.getByRole("menu", { name: `Actions for comment by ${author}` });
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

describe("PostDetail initial load", () => {
  beforeEach(() => {
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
  });
  afterEach(cleanup);

  it("retries a transient failure", async () => {
    postsMock.fetchPost.mockRejectedValueOnce(new Error("network failure")).mockResolvedValueOnce(basePost);
    renderDetail();
    expect(await screen.findByText("Could not load post")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByTestId("detail-like")).toBeTruthy();
  });

  it("does not retry a missing post", async () => {
    postsMock.fetchPost.mockRejectedValueOnce(new ApiError("private", 404));
    renderDetail();
    expect(await screen.findByText("Post unavailable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("PostDetail overflow", () => {
  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockResolvedValue([longComment]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("focuses the canonical matches section from an owner handover link", async () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    try {
      renderDetail("/posts/p1#detail-matches");
      const section = await screen.findByRole("region", { name: "Matches" });
      await waitFor(() => expect(document.activeElement).toBe(section));
      expect(section.tabIndex).toBe(-1);
      expect(scroll.mock.contexts).toContain(section);
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("breaks long titles and location labels instead of overflowing", async () => {
    const { container } = renderDetail();
    const heading = await screen.findByRole("heading", { level: 1 });
    // The heading is the title alone; type and lifecycle are sibling badges.
    expect(heading.textContent).toBe(LONG);
    expect(heading.className).toContain("break-words");
    const status = screen.getByTestId("post-title-status");
    expect(within(status).getByText("Found")).toBeTruthy();
    expect(within(status).getByText("Unrecovered")).toBeTruthy();
    expect([...status.querySelectorAll("[data-status]")].map(badge => badge.getAttribute("data-status")))
      .toEqual(["found", "unrecovered"]);
    const locationValue = container.querySelector(".col-span-2 dd");
    expect(locationValue?.textContent).toBe(LONG);
    expect(locationValue?.className).toContain("break-words");
  });

  it("keeps a readable author width while metadata can wrap at large text", async () => {
    renderDetail();
    await waitFor(() => expect(screen.getByText(/plain comment/)).toBeTruthy());
    const identity = screen.getByRole("link", { name: `Open ${LONG}'s profile` });
    expect(identity.textContent).toContain(`@${LONG}`);
    const header = identity.closest("header")!;
    expect(header.querySelector("time")?.getAttribute("dateTime")).toBe(longComment.createdAt);
    expect(header.querySelector("time")?.getAttribute("title")).toBeTruthy();
    expect(identity.getAttribute("href")).toBe(`/u/${LONG}`);
  });
});

describe("PostDetail comments", () => {
  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
    postsMock.addComment.mockResolvedValue({
      id: "c-new",
      postId: "p1",
      body: "new comment",
      createdAt: "2026-09-02T00:00:00.000Z",
      updatedAt: "2026-09-02T00:00:00.000Z",
      author: { id: "u9", username: "reader" },
    });
  });

  afterEach(cleanup);

  it("comment composer enforces the 1000-char budget on send (hint + disabled, never truncated)", async () => {
    renderDetail();
    const input = await screen.findByLabelText("Comment");
    // Deliberately no maxlength: IME composition and media-aware budgeting
    // stay intact; the budget is enforced at send time instead.
    expect(input.getAttribute("maxlength")).toBeNull();
    fireEvent.change(input, { target: { value: "x".repeat(1001) } });
    expect(await screen.findByTestId("comment-limit-hint")).toBeTruthy();
    expect(screen.getByTestId("comment-send")).toHaveProperty("disabled", true);
  });

  it("rejects submit when comment exceeds 1000 chars (defensive client-side)", async () => {
    renderDetail();
    const input = await screen.findByLabelText("Comment");
    const longText = "x".repeat(1001);
    fireEvent.change(input, { target: { value: longText } });
    const submitButton = screen.getByTestId("comment-send");
    expect(submitButton).toHaveProperty("disabled", true);
    fireEvent.click(submitButton);
    // addComment should NOT be called
    expect(postsMock.addComment).not.toHaveBeenCalled();
  });

  it("allows submit when comment is exactly 1000 chars", async () => {
    renderDetail();
    const input = await screen.findByLabelText("Comment");
    const exactText = "x".repeat(1000);
    fireEvent.change(input, { target: { value: exactText } });
    const submitButton = screen.getByRole("button", { name: "Send comment" });
    fireEvent.click(submitButton);
    await waitFor(() => expect(postsMock.addComment).toHaveBeenCalledTimes(1));
  });

  it("allows submit when comment is under 1000 chars", async () => {
    renderDetail();
    const input = await screen.findByLabelText("Comment");
    fireEvent.change(input, { target: { value: "valid comment" } });
    const submitButton = screen.getByRole("button", { name: "Send comment" });
    fireEvent.click(submitButton);
    await waitFor(() => expect(postsMock.addComment).toHaveBeenCalledTimes(1));
  });

  it("rejects empty comment submit", async () => {
    renderDetail();
    await waitFor(() => screen.getByTestId("comment-send"));
    const submitButton = screen.getByTestId("comment-send");
    expect(submitButton).toHaveProperty("disabled", true);
    fireEvent.click(submitButton);
    expect(postsMock.addComment).not.toHaveBeenCalled();
  });

  it("persists a report-only comment through the real composer callback and renders its reference", async () => {
    reportGate.enabled = true;
    vi.stubEnv("VITE_PUBLIC_SHARE_ORIGIN", "https://norfold.example");
    const id = "11111111-1111-4111-8111-111111111111";
    postsMock.fetchPost.mockImplementation(async (target: string) => target === id
      ? { ...basePost, id, title: "Found blue wallet" }
      : basePost);
    const sent = { ...longComment, id: "c-reference", body: "", author: { id: "u9", username: "reader" } };
    postsMock.addComment.mockImplementation(async () => {
      // The list is the attachment/visibility authority after creation.
      postsMock.fetchComments.mockResolvedValue([{ ...sent, attachments: [{ kind: "report", displayOrder: 1, reportPostId: id }] }]);
      return sent;
    });
    try {
      renderDetail();
      // The report reference is the tray's last shortcut; the removed "Report"
      // menu row used to sit in the old attachment popover.
      fireEvent.click(await screen.findByRole("button", { name: "Add attachment" }));
      fireEvent.click(await screen.findByRole("button", { name: "Reference a report" }));
      fireEvent.change(screen.getByLabelText("Report link"), { target: { value: `https://norfold.example/r/${id}` } });
      fireEvent.click(screen.getByRole("button", { name: "Add report" }));
      await screen.findByRole("button", { name: "Remove report: Found blue wallet" });
      fireEvent.click(screen.getByRole("button", { name: "Send comment" }));
      await waitFor(() => expect(postsMock.addComment).toHaveBeenCalledWith("p1", "", null, [
        { kind: "report", display_order: 1, report_post_id: id },
      ]));
      expect((await screen.findByTestId("report-reference")).textContent).toContain("Found blue wallet");
      expect(screen.queryByRole("button", { name: /Remove report:/ })).toBeNull();
    } finally { vi.unstubAllEnvs(); }
  });
});

describe("PostDetail comment delete visibility", () => {
  const otherComment = {
    id: "c2",
    postId: "p1",
    body: "someone else's comment",
    createdAt: "2026-09-02T00:00:00.000Z",
    updatedAt: "2026-09-02T00:00:00.000Z",
    author: { id: "u3", username: "commenter" },
  };

  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("shows Delete to the comment author", async () => {
    authState.user = { id: "u3", username: "commenter" };
    postsMock.fetchComments.mockResolvedValue([otherComment]);
    renderDetail();
    const menu = await openCommentActions();
    expect(within(menu).getByRole("menuitem", { name: /delete comment/i })).toBeTruthy();
  });

  it("shows Delete to the post owner moderating another user's comment", async () => {
    authState.user = { id: "u2", username: "owner" };
    postsMock.fetchComments.mockResolvedValue([otherComment]);
    renderDetail();
    const menu = await openCommentActions();
    expect(within(menu).getByRole("menuitem", { name: /delete comment/i })).toBeTruthy();
  });

  it("hides Delete from an unrelated third user", async () => {
    authState.user = { id: "u9", username: "reader" };
    postsMock.fetchComments.mockResolvedValue([otherComment]);
    renderDetail();
    await waitFor(() => expect(screen.getByText(/someone else's comment/)).toBeTruthy());
    const menu = await openCommentActions();
    expect(within(menu).getByRole("menuitem", { name: /report comment/i })).toBeTruthy();
    expect(within(menu).queryByRole("menuitem", { name: /delete comment/i })).toBeNull();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("PostDetail mutation locks", () => {
  let reaction: ReturnType<typeof deferred<{ postId: string; likeCount: number; dislikeCount: number; myReaction: "LIKE" | "DISLIKE" | null }>>;

  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });

    reaction = deferred();
    postsMock.reactToPost.mockImplementation(() => reaction.promise);
  });

  afterEach(cleanup);

  it("hydrates the summary from the row-derived reactionSummary, not legacy buckets", async () => {
    postsMock.fetchPost.mockResolvedValue({
      ...basePost,
      likeCount: 0,
      dislikeCount: 0,
      reactionSummary: { counts: { LOVE: 2, HELPFUL: 1 }, myReaction: "HELPFUL", total: 3 },
    });
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: "HELPFUL", myRating: null });
    renderDetail();
    // Row truth (3 positive reactions, one of them the caller's) wins over the
    // legacy-bucket seed, which would read 0.
    const likeButton = await screen.findByTestId("detail-like");
    expect(likeButton.getAttribute("aria-label")).toBe("Like, 3 likes");
    expect(likeButton.getAttribute("aria-pressed")).toBe("true");
  });

  it("sends one Like RPC on a rapid double tap and locks the control until it settles", async () => {
    renderDetail();
    const likeButton = await screen.findByTestId("detail-like");
    // Same React batch also exercises the synchronous ref guard.
    act(() => {
      fireEvent.click(likeButton);
      fireEvent.click(likeButton);
    });
    expect(postsMock.reactToPost).toHaveBeenCalledTimes(1);
    expect(postsMock.reactToPost).toHaveBeenCalledWith("p1", "LIKE");
    expect(likeButton.getAttribute("aria-pressed")).toBe("true");
    expect((likeButton as HTMLButtonElement).disabled).toBe(true);
    expect(likeButton.getAttribute("aria-busy")).toBe("true");
    await act(async () => reaction.resolve({ postId: "p1", likeCount: 1, dislikeCount: 0, myReaction: "LIKE" }));
    expect((likeButton as HTMLButtonElement).disabled).toBe(false);
    expect(likeButton.getAttribute("aria-busy")).toBe("false");
    fireEvent.click(likeButton);
    expect(postsMock.reactToPost).toHaveBeenLastCalledWith("p1", null);
  });

  it("offers Dislike with the existing count", async () => {
    postsMock.fetchPost.mockResolvedValue({ ...basePost, dislikeCount: 3 });
    renderDetail();
    await screen.findByTestId("detail-like");
    expect(screen.getByRole("button", { name: "Dislike, 3 dislikes" }).getAttribute("aria-pressed")).toBe("false");
    // And nothing was written.
    expect(postsMock.reactToPost).not.toHaveBeenCalled();
  });

  it("rolls a failed reaction back, announces it and allows retry", async () => {
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: "LIKE", myRating: null });
    render(<LiveRegion />);
    renderDetail();
    const likeButton = await screen.findByTestId("detail-like");
    await waitFor(() => expect(likeButton.getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(likeButton);
    expect(likeButton.getAttribute("aria-pressed")).toBe("false");
    await act(async () => reaction.reject(new Error("Reaction could not be saved")));
    expect(likeButton.getAttribute("aria-pressed")).toBe("true");
    expect((likeButton as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toBe("Reaction could not be saved");
    expect(screen.getByTestId("live-region-announcement").textContent).toBe("Reaction could not be saved");
    reaction = deferred();
    fireEvent.click(likeButton);
    expect(postsMock.reactToPost).toHaveBeenCalledTimes(2);
    await act(async () => reaction.resolve({ postId: "p1", likeCount: 0, dislikeCount: 0, myReaction: null }));
  });

  it("the report rating is read-only: no star control and no rating write (D1)", async () => {
    postsMock.fetchPost.mockResolvedValue({ ...basePost, ratingAvg: 4.5, ratingCount: 2 });
    renderDetail();
    await screen.findByTestId("detail-like");
    // The star control is gone: an arbitrary score on a report is never
    // written by the client any more.
    expect(screen.queryByRole("radiogroup", { name: /your rating/i })).toBeNull();
    expect(screen.queryByRole("radio", { name: /stars/i })).toBeNull();
    expect(screen.queryByText(/tap a star/i)).toBeNull();
    // The community average is still shown.
    expect(screen.getByText("4.5")).toBeTruthy();
    // Nothing in the screen offers a rating input (the writer is gone from
    // the service too — see services/posts.test.ts "exports no rating writer").
  });

  it("keeps the viewer's legacy rating readable without any write path (D1)", async () => {
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: 2 });
    renderDetail();
    await screen.findByTestId("detail-like");
    expect(screen.getByText("Your rating: 2 out of 5")).toBeTruthy();
    expect(screen.getByText(/Report ratings are read-only\./)).toBeTruthy();
  });

  it("never invites a rating the app can no longer write (D1)", async () => {
    postsMock.fetchPost.mockResolvedValue({ ...basePost, ratingAvg: null, ratingCount: 0 });
    renderDetail();
    await screen.findByTestId("detail-like");
    // The empty state must not tell the reader to rate a report: the rating
    // writer is gone, so "be the first to rate" would be a dead instruction
    // contradicting "Report ratings are read-only."
    expect(screen.getByText("No community ratings yet.")).toBeTruthy();
    expect(screen.queryByText(/be the first to rate/i)).toBeNull();
    expect(screen.getByText(/Report ratings are read-only\./)).toBeTruthy();
  });

  it("shows the viewer's existing Dislike and count", async () => {
    postsMock.fetchPost.mockResolvedValue({ ...basePost, dislikeCount: 2 });
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: "DISLIKE", myRating: null });
    renderDetail();
    await screen.findByTestId("detail-like");
    // The count is its own span; the emoji beside it is an aria-hidden glyph.
    expect(screen.getByTestId("detail-dislike").querySelector(".tabular-nums")?.textContent).toBe("2");
    expect(screen.getByRole("button", { name: "Dislike, 2 dislikes" }).getAttribute("aria-pressed")).toBe("true");
    expect(postsMock.reactToPost).not.toHaveBeenCalled();
  });

  it("keeps owner controls locked until the reaction settles", async () => {
    authState.user = { id: "u2", username: "owner" };
    renderDetail();
    const likeButton = await screen.findByTestId("detail-like");
    fireEvent.click(likeButton);
    const status = screen.getByRole("radio", { name: "Closed" });
    expect(status.getAttribute("aria-disabled")).toBe("true");
    await act(async () => reaction.resolve({ postId: "p1", likeCount: 1, dislikeCount: 0, myReaction: "LIKE" }));
    expect(status.getAttribute("aria-disabled")).toBe("false");
  });
});

describe("PostDetail retry sequencing", () => {
  const oldComment = {
    id: "c-old",
    postId: "p1",
    body: "older retry comment",
    createdAt: "2026-09-02T00:00:00.000Z",
    updatedAt: "2026-09-02T00:00:00.000Z",
    author: { id: "u3", username: "commenter" },
  };
  const newComment = {
    id: "c-new-retry",
    postId: "p1",
    body: "newer retry comment",
    createdAt: "2026-09-03T00:00:00.000Z",
    updatedAt: "2026-09-03T00:00:00.000Z",
    author: { id: "u4", username: "commenter2" },
  };

  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    postsMock.fetchComments.mockResolvedValue([]);
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("older in-flight comments retry cannot overwrite the newer retry result", async () => {
    postsMock.fetchComments.mockRejectedValueOnce(new Error("comments down"));
    renderDetail();
    const errorBox = await screen.findByText(/could not load comments/i);
    const retryButton = errorBox.parentElement!.querySelector("button")!;

    let resolveOlder!: (v: unknown) => void;
    let resolveNewer!: (v: unknown) => void;
    postsMock.fetchComments
      .mockImplementationOnce(() => new Promise((r) => { resolveOlder = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewer = r; }));

    // Two retries issued before either resolves (same generation).
    act(() => {
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(postsMock.fetchComments).toHaveBeenCalledTimes(3);

    // Newer retry resolves first, then the older one resolves late.
    await act(async () => { resolveNewer([newComment]); });
    expect(await screen.findByText(/newer retry comment/)).toBeTruthy();
    await act(async () => { resolveOlder([oldComment]); });

    expect(screen.getByText(/newer retry comment/)).toBeTruthy();
    expect(screen.queryByText(/older retry comment/)).toBeNull();
  });

  it("older in-flight social retry cannot overwrite the newer retry result", async () => {
    postsMock.fetchSocialState.mockRejectedValueOnce(new Error("social down"));
    renderDetail();
    const errorBox = await screen.findByText(/could not load reactions/i);
    const retryButton = errorBox.parentElement!.querySelector("button")!;

    let resolveOlder!: (v: unknown) => void;
    let resolveNewer!: (v: unknown) => void;
    postsMock.fetchSocialState
      .mockImplementationOnce(() => new Promise((r) => { resolveOlder = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveNewer = r; }));

    // Two retries issued before either resolves (same generation).
    act(() => {
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(postsMock.fetchSocialState).toHaveBeenCalledTimes(3);

    // Newer retry resolves first, then the older one resolves late.
    await act(async () => { resolveNewer({ myReaction: null, myRating: 5 }); });
    expect(await screen.findByText(/your rating: 5 out of 5/i)).toBeTruthy();
    await act(async () => { resolveOlder({ myReaction: null, myRating: 1 }); });

    expect(screen.getByText(/your rating: 5 out of 5/i)).toBeTruthy();
    expect(screen.queryByText(/your rating: 1 out of 5/i)).toBeNull();
  });

  it("older comments retry failure cannot overwrite newer retry success", async () => {
    postsMock.fetchComments.mockRejectedValueOnce(new Error("comments down"));
    renderDetail();
    const errorBox = await screen.findByText(/could not load comments/i);
    const retryButton = errorBox.parentElement!.querySelector("button")!;

    let rejectOlder!: (e: unknown) => void;
    let resolveNewer!: (v: unknown) => void;
    postsMock.fetchComments
      .mockImplementationOnce(() => new Promise((_, rej) => { rejectOlder = rej; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveNewer = res; }));

    // Two retries issued before either settles (same generation).
    act(() => {
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(postsMock.fetchComments).toHaveBeenCalledTimes(3);

    // Newer retry succeeds first...
    await act(async () => { resolveNewer([newComment]); });
    expect(await screen.findByText(/newer retry comment/)).toBeTruthy();

    // ...then the older retry fails late: no error may surface, content stays.
    await act(async () => { rejectOlder(new Error("stale comments failure")); });
    expect(screen.queryByText(/could not load comments/i)).toBeNull();
    expect(screen.getByText(/newer retry comment/)).toBeTruthy();
  });

  it("older social retry settling cannot clear loading while newer retry is pending", async () => {
    postsMock.fetchSocialState.mockRejectedValueOnce(new Error("social down"));
    renderDetail();
    const errorBox = await screen.findByText(/could not load reactions/i);
    const retryButton = errorBox.parentElement!.querySelector("button")!;

    let resolveOlder!: (v: unknown) => void;
    let resolveNewer!: (v: unknown) => void;
    postsMock.fetchSocialState
      .mockImplementationOnce(() => new Promise((res) => { resolveOlder = res; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveNewer = res; }));

    // Two retries issued before either settles (same generation).
    act(() => {
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      retryButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(postsMock.fetchSocialState).toHaveBeenCalledTimes(3);

    // Older retry settles while the newer one is still pending: loading stays.
    await act(async () => { resolveOlder({ myReaction: null, myRating: 1 }); });
    expect(screen.getByText(/loading reactions/i)).toBeTruthy();

    // Newer retry resolves: loading clears and its result applies.
    await act(async () => { resolveNewer({ myReaction: null, myRating: 5 }); });
    expect(await screen.findByText(/your rating: 5 out of 5/i)).toBeTruthy();
    expect(screen.queryByText(/loading reactions/i)).toBeNull();
  });
});

describe("PostDetail progressive loading", () => {
  beforeEach(() => {
    postsMock.addComment.mockReset();
    postsMock.deleteComment.mockReset();
    postsMock.reactToPost.mockReset();
    postsMock.updatePostStatus.mockReset();
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("renders the post immediately while delayed comments/social remain pending", async () => {
    let resolveComments: (v: unknown) => void = () => {};
    let resolveSocial: (v: unknown) => void = () => {};
    const commentsPromise = new Promise((r) => {
      resolveComments = r;
    });
    const socialPromise = new Promise((r) => {
      resolveSocial = r;
    });
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockImplementation(() => commentsPromise);
    postsMock.fetchSocialState.mockImplementation(() => socialPromise);

    renderDetail();

    // Fast post must not wait behind ~2s secondaries.
    const heading = await screen.findByRole("heading", { level: 1 }, { timeout: 3000 });
    expect(heading.textContent).toContain(LONG);
    // Secondary pending state is announced (stable skeleton rows hold the
    // shape); delayed comment is absent.
    expect(await screen.findByRole("status", { name: "Loading comments" })).toBeTruthy();
    expect(screen.queryByText(/plain comment/)).toBeNull();

    await act(async () => {
      resolveComments([longComment]);
      resolveSocial({ myReaction: null, myRating: null });
      await commentsPromise;
      await socialPromise;
    });
    expect(await screen.findByText(/plain comment/)).toBeTruthy();
  });

  it("shows an independent comments error without blocking the post", async () => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockRejectedValue(new Error("comments down"));
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });

    renderDetail();

    const heading = await screen.findByRole("heading", { level: 1 }, { timeout: 3000 });
    expect(heading.textContent).toContain(LONG);
    expect(await screen.findByText(/could not load comments/i)).toBeTruthy();
  });
});

describe("PostDetail shared card → detail element (Wave A)", () => {
  const photoPost = {
    ...basePost,
    title: "Lost camera",
    locationLabel: null,
    latitude: null,
    longitude: null,
    attachments: [
      {
        id: "a1",
        postId: "p1",
        fileUrl: "https://cdn.example/a1.jpg",
        mimeType: "image/jpeg",
        displayOrder: 1,
      },
    ],
  };

  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(photoPost);
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("carries the same shared media/title ids as the feed card", async () => {
    renderDetail();
    const heading = await screen.findByRole("heading", { level: 1 });
    expect(heading.getAttribute("data-shared-title")).toBe("fb-post-title-p1");
    const img = await screen.findByRole("img", { name: "Photo for Lost camera" });
    expect(img.getAttribute("data-shared-media")).toBe("fb-post-media-p1");
  });

  it("still renders content under forced reduced motion", async () => {
    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={["/posts/p1"]}>
          <Routes>
            <Route path="/posts/:id" element={<PostDetail />} />
          </Routes>
        </MemoryRouter>
      </MotionConfig>,
    );
    const heading = await screen.findByRole("heading", { level: 1 });
    expect(heading.textContent).toContain("Lost camera");
    expect(within(screen.getByTestId("post-title-status")).getByText("Found")).toBeTruthy();
    expect(await screen.findByRole("img", { name: "Photo for Lost camera" })).toBeTruthy();
  });
});

describe("PostDetail threaded replies", () => {
  const parent = {
    id: "c1",
    postId: "p1",
    parentId: null,
    depth: 0,
    body: "top level",
    createdAt: "2026-09-02T00:00:00.000Z",
    updatedAt: "2026-09-02T00:00:00.000Z",
    author: { id: "u9", username: "commenter" },
  };
  const child = {
    id: "c2",
    postId: "p1",
    parentId: "c1",
    depth: 1,
    body: "nested reply",
    createdAt: "2026-09-02T00:01:00.000Z",
    updatedAt: "2026-09-02T00:01:00.000Z",
    author: { id: "u4", username: "replier" },
  };

  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockResolvedValue([parent, child]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
    postsMock.deleteComment.mockResolvedValue(undefined);
  });

  afterEach(cleanup);

  it("nests a reply inside its parent", async () => {
    renderDetail();
    const nested = await screen.findByText("nested reply");
    const list = nested.closest("ul");
    expect(list?.className).toContain("border-l");
  });

  it("posts a reply with the parent id and clears the reply banner", async () => {
    postsMock.addComment.mockResolvedValue({
      id: "c3",
      postId: "p1",
      parentId: "c1",
      depth: 1,
      body: "me too",
      createdAt: "2026-09-02T00:02:00.000Z",
      updatedAt: "2026-09-02T00:02:00.000Z",
      author: { id: "u9", username: "reader" },
    });
    renderDetail();

    fireEvent.click(await screen.findByRole("button", { name: "Reply to commenter" }));
    expect(screen.getByText(/replying to/i)).toBeTruthy();

    const input = screen.getByRole("combobox", { name: "Reply to commenter" });
    fireEvent.change(input, { target: { value: "me too" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));

    await waitFor(() => expect(postsMock.addComment).toHaveBeenCalledWith("p1", "me too", "c1"));
    await waitFor(() => expect(screen.queryByText(/replying to/i)).toBeNull());
  });

  it("removes a deleted parent's replies locally", async () => {
    renderDetail();
    await screen.findByText("nested reply");
    postsMock.deleteComment.mockImplementation(async () => { postsMock.fetchComments.mockResolvedValue([]); });
    const menu = await openCommentActions();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /delete comment/i }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /delete comment/i }));

    await waitFor(() => expect(postsMock.deleteComment).toHaveBeenCalledWith("p1", "c1"));
    await waitFor(() => {
      expect(screen.queryByText("top level")).toBeNull();
      expect(screen.queryByText("nested reply")).toBeNull();
    });
  });
});

describe("PostDetail comment report references", () => {
  const MEDIA_URL = "https://abc.supabase.co/storage/v1/object/public/norfold-comment-media/u1/a.jpg";
  const referenced = {
    ...basePost,
    id: "r1",
    title: "Blue bike near the station",
    author: { id: "u7", username: "reporter" },
    locationLabel: null,
  };

  function commentWith(overrides: Record<string, unknown>) {
    return {
      ...longComment,
      id: "c-ref",
      body: "seen here",
      ...overrides,
    };
  }

  beforeEach(() => {
    // Page read vs referenced-report read are distinguishable by id.
    postsMock.fetchPost.mockImplementation((id: string) =>
      Promise.resolve(id === "p1" ? basePost : referenced),
    );
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("renders a descriptor card after the media gallery, in descriptor order", async () => {
    postsMock.fetchComments.mockResolvedValue([
      commentWith({
        body: `found it\n![photo](${MEDIA_URL})`,
        attachments: [
          { kind: "report", reportPostId: "r1", displayOrder: 1 },
          { kind: "report", reportPostId: null, displayOrder: 2 },
        ],
      }),
    ]);
    renderDetail();

    const gallery = await screen.findByTestId("comment-media-c-ref");
    const card = await screen.findByTestId("report-reference");
    expect(
      gallery.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(card.getAttribute("href")).toBe("/posts/r1");
    // The tombstone is a card too, never an empty comment.
    expect(screen.getByTestId("report-unavailable")).toBeTruthy();
  });

  it("reads one reference once when several comments point at it", async () => {
    postsMock.fetchComments.mockResolvedValue([
      commentWith({
        id: "c-a",
        attachments: [{ kind: "report", reportPostId: "r1", displayOrder: 1 }],
      }),
      commentWith({
        id: "c-b",
        attachments: [{ kind: "report", reportPostId: "r1", displayOrder: 1 }],
      }),
    ]);
    renderDetail();

    await waitFor(() => expect(screen.getAllByTestId("report-reference")).toHaveLength(2));
    const reportReads = postsMock.fetchPost.mock.calls.filter(([id]) => id === "r1");
    expect(reportReads).toHaveLength(1);
  });
});

describe("authorized-list reference projection (replaces writer forward-provisioning)", () => {
  it("projects only report descriptors, tombstones included", () => {
    const refs = mapCommentAttachmentRefs([
      { kind: "photo", display_order: 1, remote_url: "https://cdn.test/a.jpg" },
      { kind: "report", display_order: 2, report_post_id: "11111111-1111-4111-8111-111111111111" },
      { kind: "report", display_order: 3, report_post_id: null },
    ]);
    expect(refs).toEqual([
      {
        kind: "report",
        reportPostId: "11111111-1111-4111-8111-111111111111",
        displayOrder: 2,
      },
      { kind: "report", reportPostId: null, displayOrder: 3 },
    ]);
  });

  it("projects no report cards from media descriptors", () => {
    const refs = mapCommentAttachmentRefs([
      { kind: "photo", display_order: 1, remote_url: "https://cdn.test/a.jpg" },
    ]);
    expect(refs).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// CF-060 R10 — the two detail-surface mounts.
//
// The detail page hosts TWO of the four mounts, and they are different rows:
// the report region (the post's author) and each comment (its own author). These
// are real mounts, so deleting either shield fails here.
// ---------------------------------------------------------------------------
describe("blocked-by-viewer shields on a report detail", () => {
  const blockedPost = { ...basePost, title: "Blocked report title", blockedAuthor: true };

  beforeEach(() => {
    postsMock.fetchPost.mockResolvedValue(basePost);
    postsMock.fetchComments.mockResolvedValue([{ ...longComment, body: "ordinary comment" }]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("shields the report region and leaves the comment thread operable", async () => {
    postsMock.fetchPost.mockResolvedValue(blockedPost);
    renderDetail();

    // Exactly one shield: the report's own region.
    const shields = await screen.findAllByTestId("blocked-shield");
    expect(shields).toHaveLength(1);

    const content = shields[0]!;
    expect(content.textContent).toContain("Content hidden");

    // The comment thread is OUTSIDE the shield: its composer is reachable and
    // the comment text is not inside the inert subtree.
    const comments = screen.getByTestId("detail-comments");
    const shieldedContent = screen.getByTestId("blocked-shield-content");
    expect(shieldedContent.contains(comments)).toBe(false);
    expect(comments.textContent).toContain("ordinary comment");
    expect(screen.getByTestId("blocked-shield-content").getAttribute("inert")).not.toBeNull();

    // Reveal restores the report without remounting the page.
    fireEvent.click(screen.getByRole("button", { name: "Show content" }));
    expect(screen.queryByTestId("blocked-shield-warning")).toBeNull();
    expect(screen.getByText("Blocked report title")).toBeTruthy();
  });

  it("shields a blocked comment on its own and keeps an unblocked reply operable", async () => {
    // The room is grouped by parentId, so the reply is a flat row like the API's.
    postsMock.fetchComments.mockResolvedValue([
      { ...longComment, id: "c-blocked", body: "blocked comment body", blockedAuthor: true },
      {
        ...longComment,
        id: "c-reply",
        body: "ordinary reply body",
        parentId: "c-blocked",
        depth: 1,
        author: { id: "u5", username: "someone-else" },
      },
    ]);
    renderDetail();

    const shields = await screen.findAllByTestId("blocked-shield");
    expect(shields).toHaveLength(1);

    // The blocked comment's body is inert; the reply's is not.
    const inert = screen.getByTestId("blocked-shield-content");
    expect(inert.textContent).toContain("blocked comment body");
    expect(inert.textContent).not.toContain("ordinary reply body");
    expect(screen.getByText("ordinary reply body")).toBeTruthy();

    // Per-row reveal: the shielded comment alone is restored, and the reply was
    // never concealed in the first place.
    fireEvent.click(screen.getByRole("button", { name: "Show content" }));
    // Row mode: the warning stays in the cell but is invisible/inert.
    expect(screen.getByTestId("blocked-shield-warning").className).toContain("invisible");
    expect(screen.getByTestId("blocked-shield-content").getAttribute("inert")).toBeNull();
    expect(screen.getByText("blocked comment body")).toBeTruthy();
    expect(screen.getByText("ordinary reply body")).toBeTruthy();
  });

  it("never shields a detail page whose rows carry no bit", async () => {
    renderDetail();
    expect(await screen.findByText("Blocked report title").catch(() => null)).toBeNull();
    expect(screen.queryByTestId("blocked-shield")).toBeNull();
  });
});

describe("PostDetail recovery", () => {
  beforeEach(() => {
    recoverySheet.open = false;
    recoverySheet.post = null;
    authState.user = { id: "u2", username: "owner" };
    postsMock.fetchPost.mockResolvedValue({ ...basePost, type: "LOST" });
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    postsMock.updatePostStatus.mockReset();
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(cleanup);

  it("opens the recovery sheet for a LOST report and never writes a bare status", async () => {
    // The initial post read also schedules the report-boundary effect. Wait for
    // that render/effect turn, not just the first DOM mutation containing a
    // launcher that the pending boundary reset can immediately invalidate.
    await act(async () => { renderDetail(); });
    const recovered = screen.getByRole("button", { name: "Record recovery…" });
    expect(recovered.isConnected).toBe(true);
    expect(recovered).toHaveProperty("disabled", false);
    fireEvent.click(recovered);

    await waitFor(() => expect(recoverySheet.open).toBe(true));
    expect(recoverySheet.post).toMatchObject({ id: "p1", type: "LOST" });
    expect(postsMock.updatePostStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /confirm recovery/i }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Manage report" })).getByText("Recovered")).toBeTruthy());
    expect(screen.queryByRole("radio", { name: "Recovered" })).toBeNull();
    expect(postsMock.updatePostStatus).not.toHaveBeenCalled();
  });

  it("does not offer Recovered on a FOUND report", async () => {
    postsMock.fetchPost.mockResolvedValue({ ...basePost, type: "FOUND" });
    renderDetail();
    await screen.findByRole("radio", { name: "Closed" });
    expect(screen.queryByRole("radio", { name: "Recovered" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Record recovery…" })).toBeNull();
  });

  it.each(["MATCHED", "RECOVERED"] as const)("does not offer an unlinked recovery or owner lifecycle writes on %s reports", async (status) => {
    postsMock.fetchPost.mockResolvedValue({ ...basePost, type: "LOST", status });
    renderDetail();
    const closed = await screen.findByRole("radio", { name: "Closed" });
    expect(closed.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("button", { name: "Record recovery…" })).toBeNull();
  });
});

describe("PostDetail recovery route lifetime", () => {
  beforeEach(() => {
    recoveryMode.real = true;
    recoveryService.markRecovered.mockReset();
    recoveryService.search.mockReset();
    authState.user = { id: "u2", username: "owner" };
    postsMock.fetchPost.mockImplementation(async (target: string) =>
      target === "p1"
        ? { ...basePost, type: "LOST", title: "Lost wallet" }
        : { ...basePost, id: "p2", type: "FOUND", title: "Found p2" },
    );
    postsMock.fetchComments.mockResolvedValue([]);
    postsMock.fetchSocialState.mockResolvedValue({ myReaction: null, myRating: null });
    postsMock.updatePostStatus.mockReset();
    findMock.mockResolvedValue({ available: true, candidatesConsidered: 0, matches: [] });
  });

  afterEach(() => {
    recoveryMode.real = false;
    cleanup();
  });

  it("ends the old recovery lifetime when the route is replaced", async () => {
    let resolveMark: (value: string) => void = () => {};
    recoveryService.markRecovered.mockReturnValueOnce(
      new Promise<string>((resolve) => { resolveMark = resolve; }),
    );

    // The recovery task is a real modal: the screen behind it is inert, so the
    // route change is driven through the router rather than a hidden button.
    let goP2: () => void = () => {};
    function Nav() {
      const navigate = useNavigate();
      goP2 = () => navigate("/posts/p2");
      return null;
    }

    // The initial report read also schedules the recovery-boundary effect; a
    // click that lands before that effect commits is reset by it. Settle the
    // first async render before selecting the launcher, as the sibling
    // "opens the recovery sheet" case does.
    await act(async () => {
      render(
        <MemoryRouter initialEntries={["/posts/p1"]}>
          <Nav />
          <Routes>
            <Route path="/posts/:id" element={<PostDetail />} />
          </Routes>
        </MemoryRouter>,
      );
    });

    const recoveryLauncher = screen.getByRole("button", { name: "Record recovery…" });
    expect(recoveryLauncher.isConnected, "recovery launcher still mounted after async lookup").toBe(true);
    expect(recoveryLauncher).toHaveProperty("disabled", false);
    fireEvent.click(recoveryLauncher);
    let helperChoice: HTMLElement;
    try {
      helperChoice = await screen.findByRole("radio", { name: /someone outside norfold/i });
    } catch (error) {
      throw new Error(`RECOVERY_OPEN_DIAGNOSTIC ${JSON.stringify({
        launcherConnected: recoveryLauncher.isConnected,
        launcherDisabled: recoveryLauncher.getAttribute("disabled"),
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map((node) => node.outerHTML),
        radios: [...document.querySelectorAll('[role="radio"]')].map((node) => node.outerHTML),
        hiddenRoots: [...document.querySelectorAll('[aria-hidden="true"], [inert]')].filter((node) => node.querySelector('[role="radio"]')).map((node) => node.outerHTML),
      })}`, { cause: error });
    }
    fireEvent.click(helperChoice);
    fireEvent.click(screen.getByRole("button", { name: /mark recovered/i }));
    expect(recoveryService.markRecovered).toHaveBeenCalledWith(
      expect.objectContaining({ postId: "p1", helperKind: "OUTSIDE" }),
    );

    await act(async () => { goP2(); });
    await screen.findByText("Found p2");

    await act(async () => {
      resolveMark("ret-p1");
      await Promise.resolve();
    });

    // The old report's confirmed write must not paint a receipt, announce, or
    // patch anything on the new report's screen.
    expect(screen.queryByTestId("recovery-receipt")).toBeNull();
    expect(screen.queryByText("Recovery saved.")).toBeNull();
    expect(postsMock.updatePostStatus).not.toHaveBeenCalled();
  });
});
