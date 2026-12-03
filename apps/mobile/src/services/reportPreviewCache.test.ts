// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostItem } from "@norfold/shared";
import { ApiError } from "./session";

const { fetchPost } = vi.hoisted(() => ({ fetchPost: vi.fn() }));
vi.mock("./posts", () => ({ fetchPost }));

import {
  clearReportPreviewCache,
  concealReportPreview,
  ensureReportPreview,
  readReportPreview,
  retryReportPreview,
  subscribeReportPreview,
  REPORT_PREVIEW_ENTRY_CAP,
  REPORT_PREVIEW_PASSIVE_GAP_MS,
  REPORT_PREVIEW_SCOPE_LIMIT,
  REPORT_PREVIEW_STALE_MS,
  REPORT_PREVIEW_TICK_MS,
} from "./reportPreviewCache";

function post(overrides: Partial<PostItem> = {}): PostItem {
  return {
    id: "r1",
    userId: "u2",
    author: {
      id: "u2",
      username: "owner",
      displayName: null,
      avatarUrl: null,
      emailVerified: false,
      phoneVerified: false,
      createdAt: "2026-01-02T00:00:00.000Z",
    },
    type: "FOUND",
    title: "Blue wallet",
    description: "",
    category: "Electronics",
    status: "OPEN",
    eventDate: "2026-09-01",
    latitude: null,
    longitude: null,
    locationLabel: null,
    youtubeUrl: null,
    attachments: [],
    likeCount: 0,
    dislikeCount: 0,
    ratingAvg: null,
    ratingCount: 0,
    commentCount: 0,
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides,
  };
}

const SCOPE = "u1:clear";

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

beforeEach(() => {
  clearReportPreviewCache();
  fetchPost.mockReset();
});

afterEach(() => {
  clearReportPreviewCache();
  Reflect.deleteProperty(document, "visibilityState");
  vi.useRealTimers();
});

describe("reportPreviewCache reads", () => {
  it("answers a cold id with loading and performs no request", () => {
    expect(readReportPreview(SCOPE, "r1")).toEqual({ status: "loading" });
    expect(fetchPost).not.toHaveBeenCalled();
  });

  it("dedupes an in-flight read to one request per (scope, id)", async () => {
    let resolve!: (value: PostItem) => void;
    fetchPost.mockReturnValue(new Promise<PostItem>((res) => { resolve = res; }));
    const first = ensureReportPreview(SCOPE, "r1");
    const second = ensureReportPreview(SCOPE, "r1");
    expect(fetchPost).toHaveBeenCalledTimes(1);
    resolve(post());
    await Promise.all([first, second]);
    expect(readReportPreview(SCOPE, "r1").status).toBe("ready");
  });

  it("never replaces a ready snapshot with loading while revalidating", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    fetchPost.mockReturnValue(new Promise<PostItem>(() => {}));
    void ensureReportPreview(SCOPE, "r1", { force: true });
    expect(readReportPreview(SCOPE, "r1").status).toBe("ready");
  });
});

describe("reportPreviewCache silent revalidation", () => {
  it("keeps the previous PostItem and stays silent when nothing rendered changed", async () => {
    const first = post();
    fetchPost.mockResolvedValueOnce(first);
    await ensureReportPreview(SCOPE, "r1");
    const listener = vi.fn();
    subscribeReportPreview(SCOPE, "r1", listener);

    // A fresh object with the same rendered fields: a different reaction count
    // must not repaint, and must not replace the object the card already holds.
    fetchPost.mockResolvedValueOnce(post({ likeCount: 99 }));
    await ensureReportPreview(SCOPE, "r1", { force: true });

    const snapshot = readReportPreview(SCOPE, "r1");
    expect(snapshot.status).toBe("ready");
    expect(snapshot.status === "ready" && snapshot.post).toBe(first);
    expect(listener).not.toHaveBeenCalled();
  });

  it("republishes when a rendered field changes", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    const listener = vi.fn();
    subscribeReportPreview(SCOPE, "r1", listener);

    fetchPost.mockResolvedValueOnce(post({ title: "Red wallet", updatedAt: "2026-09-02T00:00:00.000Z" }));
    await ensureReportPreview(SCOPE, "r1", { force: true });

    const snapshot = readReportPreview(SCOPE, "r1");
    expect(snapshot.status === "ready" && snapshot.post.title).toBe("Red wallet");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("notifies when only the first image changes", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    const listener = vi.fn();
    subscribeReportPreview(SCOPE, "r1", listener);

    fetchPost.mockResolvedValueOnce(post({
      attachments: [{ id: "a1", postId: "r1", fileUrl: "/new.jpg", mimeType: "image/jpeg", fileName: "new.jpg", fileSize: 10, createdAt: "2026-09-01T00:00:00.000Z" }],
    }));
    await ensureReportPreview(SCOPE, "r1", { force: true });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("reportPreviewCache failures", () => {
  it("keeps the last good snapshot on a transient failure", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    fetchPost.mockRejectedValueOnce(new ApiError("Server error", 500));
    await ensureReportPreview(SCOPE, "r1", { force: true });
    const snapshot = readReportPreview(SCOPE, "r1");
    expect(snapshot.status === "ready" && snapshot.post.title).toBe("Blue wallet");
  });

  it("treats NOT_FOUND as definitive and overwrites a ready snapshot", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    fetchPost.mockRejectedValueOnce(new ApiError("Post not found", 404));
    await ensureReportPreview(SCOPE, "r1", { force: true });
    expect(readReportPreview(SCOPE, "r1")).toEqual({ status: "unavailable" });
  });

  it("reports a cold transport failure as error, and retry re-reads it", async () => {
    fetchPost.mockRejectedValueOnce(new ApiError("Server error", 500));
    await ensureReportPreview(SCOPE, "r1");
    expect(readReportPreview(SCOPE, "r1")).toEqual({ status: "error" });

    fetchPost.mockResolvedValueOnce(post());
    await retryReportPreview(SCOPE, "r1");
    expect(readReportPreview(SCOPE, "r1").status).toBe("ready");
  });

  it("does not retry a settled ready entry", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    await retryReportPreview(SCOPE, "r1");
    expect(fetchPost).toHaveBeenCalledTimes(1);
  });

  it("conceals a ready card at once on a known deletion", async () => {
    fetchPost.mockResolvedValueOnce(post());
    await ensureReportPreview(SCOPE, "r1");
    const listener = vi.fn();
    subscribeReportPreview(SCOPE, "r1", listener);
    concealReportPreview(SCOPE, "r1");
    expect(readReportPreview(SCOPE, "r1")).toEqual({ status: "unavailable" });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("reportPreviewCache scope isolation", () => {
  it("never serves one scope's snapshot to another", async () => {
    fetchPost.mockResolvedValueOnce(post({ title: "Account one" }));
    await ensureReportPreview("u1:clear", "r1");
    expect(readReportPreview("u2:clear", "r1")).toEqual({ status: "loading" });
    expect(readReportPreview("u1:blocked", "r1")).toEqual({ status: "loading" });

    fetchPost.mockResolvedValueOnce(post({ title: "Account two" }));
    await ensureReportPreview("u2:clear", "r1");
    const other = readReportPreview("u2:clear", "r1");
    expect(other.status === "ready" && other.post.title).toBe("Account two");
    const first = readReportPreview("u1:clear", "r1");
    expect(first.status === "ready" && first.post.title).toBe("Account one");
  });
});

describe("reportPreviewCache cadence", () => {
  it("revalidates once on focus and skips the paired visibilitychange", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeReportPreview(SCOPE, "r1", () => {});
    fetchPost.mockResolvedValue(post());
    await ensureReportPreview(SCOPE, "r1");
    expect(fetchPost).toHaveBeenCalledTimes(1);

    // A tab switch fires both events back to back; the 1 s gap collapses them.
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchPost).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(REPORT_PREVIEW_PASSIVE_GAP_MS);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchPost).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it("does not revalidate a passive signal while the document is hidden", async () => {
    vi.useFakeTimers();
    setVisibility("hidden");
    const unsubscribe = subscribeReportPreview(SCOPE, "r1", () => {});
    fetchPost.mockResolvedValue(post());
    await ensureReportPreview(SCOPE, "r1");
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchPost).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("ticks past a fresh entry and refetches a stale one once", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeReportPreview(SCOPE, "r1", () => {});
    fetchPost.mockResolvedValue(post());

    // Resolve at t=10s so the first tick at t=60s finds it 50s old (fresh).
    await vi.advanceTimersByTimeAsync(10_000);
    await ensureReportPreview(SCOPE, "r1");
    expect(fetchPost).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(50_000);
    expect(fetchPost).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(REPORT_PREVIEW_TICK_MS);
    expect(fetchPost).toHaveBeenCalledTimes(2);

    // The refetch restamped it, so the next tick leaves it alone.
    await vi.advanceTimersByTimeAsync(REPORT_PREVIEW_STALE_MS - 1);
    expect(fetchPost).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("skips every tick while the document is hidden", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeReportPreview(SCOPE, "r1", () => {});
    fetchPost.mockResolvedValue(post());
    await ensureReportPreview(SCOPE, "r1");
    expect(fetchPost).toHaveBeenCalledTimes(1);

    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(REPORT_PREVIEW_TICK_MS * 3);
    expect(fetchPost).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(REPORT_PREVIEW_TICK_MS);
    expect(fetchPost).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it("stops the ticker when the last subscriber leaves", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeReportPreview(SCOPE, "r1", () => {});
    fetchPost.mockResolvedValue(post());
    await ensureReportPreview(SCOPE, "r1");
    unsubscribe();
    await vi.advanceTimersByTimeAsync(REPORT_PREVIEW_TICK_MS * 2);
    expect(fetchPost).toHaveBeenCalledTimes(1);
  });
});

describe("reportPreviewCache bounds", () => {
  it("states the caps it enforces", () => {
    expect(REPORT_PREVIEW_ENTRY_CAP).toBe(100);
    expect(REPORT_PREVIEW_SCOPE_LIMIT).toBe(16);
    expect(REPORT_PREVIEW_TICK_MS).toBe(60_000);
    expect(REPORT_PREVIEW_STALE_MS).toBe(60_000);
    expect(REPORT_PREVIEW_PASSIVE_GAP_MS).toBe(1_000);
  });

  it("drops a whole abandoned scope instead of growing without bound", async () => {
    fetchPost.mockResolvedValue(post());
    for (let index = 0; index < REPORT_PREVIEW_SCOPE_LIMIT + 1; index++) {
      await ensureReportPreview(`scope-${index}`, "r1");
    }
    // The oldest scope is gone; its id reads cold again with no request.
    expect(readReportPreview("scope-0", "r1")).toEqual({ status: "loading" });
    expect(readReportPreview(`scope-${REPORT_PREVIEW_SCOPE_LIMIT}`, "r1").status).toBe("ready");
  });

  it("never evicts an entry a card is subscribed to", async () => {
    fetchPost.mockResolvedValue(post());
    const unsubscribe = subscribeReportPreview(SCOPE, "live", () => {});
    await ensureReportPreview(SCOPE, "live");
    for (let index = 0; index < REPORT_PREVIEW_ENTRY_CAP + 5; index++) {
      await ensureReportPreview(SCOPE, `filler-${index}`);
    }
    expect(readReportPreview(SCOPE, "live").status).toBe("ready");
    unsubscribe();
  });
});
