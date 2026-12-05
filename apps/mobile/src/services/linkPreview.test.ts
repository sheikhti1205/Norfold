import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { auth, sdk } = vi.hoisted(() => ({
  auth: { getSession: vi.fn(), onAuthStateChange: vi.fn() },
  sdk: { fails: false },
}));

let authHandler: ((event: string, session: { user: { id: string } } | null) => void) | undefined;
let authSubscriptions = 0;

auth.onAuthStateChange.mockImplementation(
  (callback: (event: string, session: { user: { id: string } } | null) => void) => {
    authSubscriptions += 1;
    authHandler = callback;
    return { data: { subscription: { unsubscribe: vi.fn() } } };
  },
);

vi.mock("./supabaseClient", () => ({
  getSupabase: () => {
    if (sdk.fails) throw new Error("Supabase is not configured");
    return { auth };
  },
}));

import {
  LINK_PREVIEW_ENDPOINT,
  LINK_PREVIEW_MAX_IN_FLIGHT,
  LINK_PREVIEW_MAX_RETRIES,
  LINK_PREVIEW_MAX_RETRY_WAIT_MS,
  LINK_PREVIEW_MAX_TOTAL_MS,
  LINK_PREVIEW_MAX_URL_LENGTH,
  LINK_PREVIEW_MIN_START_GAP_MS,
  LINK_PREVIEW_TIMEOUT_MS,
  fetchLinkPreview,
  isAllowedPreviewIcon,
  isAllowedPreviewImage,
  isPreviewableLink,
  normalizePreviewUrl,
  safeLinkHref,
} from "./linkPreview";
import { PREVIEW_CACHE_MAX_ENTRIES, PREVIEW_POSITIVE_TTL_MS, PREVIEW_THROTTLED_TTL_MS } from "./linkPreviewCache";

const session = (id: string, token = `token-${id}`) => ({
  data: { session: { user: { id }, access_token: token } },
  error: null,
});

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const normalized = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => normalized.get(name.toLowerCase()) ?? null },
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  } as unknown as Response;
}

/** The JSON object actually posted, so the token can be asserted out of a header. */
function sentBody(init: RequestInit | undefined): { url: string; token: string } {
  return JSON.parse(String(init?.body)) as { url: string; token: string };
}

interface FetchCall {
  init: RequestInit | undefined;
  resolve: (response: Response) => void;
  reject: (reason?: unknown) => void;
}

/** A fetch that stays pending until the test resolves it or its signal aborts. */
function pendingFetch() {
  const calls: FetchCall[] = [];
  const mock = vi.fn((_input: string, init?: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      calls.push({ init, resolve, reject });
      init?.signal?.addEventListener(
        "abort",
        () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        { once: true },
      );
    }));
  return { mock, calls };
}

async function flushMicrotasks(times = 32): Promise<void> {
  for (let index = 0; index < times; index += 1) await Promise.resolve();
}

/**
 * Fake timers with a large wall clock. The scheduler stores `lastStartAt = 0`
 * when it resets, so an epoch-sized `Date.now()` makes the very first request
 * start immediately instead of waiting one inter-request gap; the tests can then
 * assert the retry gaps from a known origin.
 */
function useFakeClock(): void {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
}

/** Advance fake time far enough for one paced preview to start and settle. */
async function settlePreview(url: string): Promise<unknown> {
  const pending = fetchLinkPreview(url);
  await flushMicrotasks();
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(LINK_PREVIEW_MIN_START_GAP_MS + 20);
  return pending;
}

class MemoryStorage {
  values = new Map<string, string>();
  get length() { return this.values.size; }
  clear() { this.values.clear(); }
  key(index: number) { return [...this.values.keys()][index] ?? null; }
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
  removeItem(key: string) { this.values.delete(key); }
}

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  sdk.fails = false;
  auth.getSession.mockReset();
  auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
  // The module keeps process-wide state. A sign-out is the production fence and
  // also resets pacing, so using it here purges the previous case without
  // exposing a reset hook that production code does not need.
  authHandler?.("SIGNED_OUT", null);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("frozen transport contract", () => {
  it("pins the endpoint and the client budget the backend was sized against", () => {
    expect(LINK_PREVIEW_ENDPOINT).toBe("https://findbackapp.social/api/link-preview");
    expect(LINK_PREVIEW_MAX_URL_LENGTH).toBe(2048);
    expect(LINK_PREVIEW_TIMEOUT_MS).toBe(8_000);
    expect(LINK_PREVIEW_MAX_IN_FLIGHT).toBe(2);
    expect(LINK_PREVIEW_MIN_START_GAP_MS).toBe(300);
    expect(LINK_PREVIEW_MAX_RETRIES).toBe(4);
    expect(LINK_PREVIEW_MAX_RETRY_WAIT_MS).toBe(10_000);
    expect(LINK_PREVIEW_MAX_TOTAL_MS).toBe(45_000);
  });
});

describe("link address policy", () => {
  it("normalizes HTTPS, drops the fragment and keeps the query", () => {
    expect(normalizePreviewUrl("https://news.example.org/story?id=42#section")).toBe(
      "https://news.example.org/story?id=42",
    );
    expect(normalizePreviewUrl("HTTPS://Example.COM/Path")).toBe("https://example.com/Path");
    expect(normalizePreviewUrl("https://example.com")).toBe("https://example.com/");
    expect(normalizePreviewUrl("https://example.com:443/a")).toBe("https://example.com/a");
    expect(isPreviewableLink("https://example.com:443/a")).toBe(true);
  });

  it.each([
    "http://example.com/a",
    "https://example.com:8443/a",
    "https://user:pass@example.com/a",
    "https://localhost/a",
    "https://foo.local/a",
    "https://service.internal/a",
    "https://intranet/a",
    "https://127.0.0.1/a",
    "https://10.1.2.3/a",
    "https://172.20.1.1/a",
    "https://192.168.0.1/a",
    "https://169.254.1.1/a",
    "https://[::1]/a",
    "https://[fd00::1]/a",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "",
  ])("does not preview %s", (href) => {
    expect(isPreviewableLink(href)).toBe(false);
    expect(normalizePreviewUrl(href)).toBeNull();
  });

  it("rejects an address beyond the maximum length and anything with whitespace", () => {
    expect(isPreviewableLink(`https://example.com/${"a".repeat(2048)}`)).toBe(false);
    expect(isPreviewableLink("https://example.com/a b")).toBe(false);
    expect(safeLinkHref("  https://example.com/a  ")).toBe("https://example.com/a");
  });
});

describe("fetchLinkPreview", () => {
  it("never contacts the service or auth for an unsupported address", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    await expect(fetchLinkPreview("http://example.com/a")).resolves.toBeNull();
    await expect(fetchLinkPreview("https://10.0.0.1/a")).resolves.toBeNull();
    await expect(fetchLinkPreview("javascript:alert(1)")).resolves.toBeNull();

    expect(mock).not.toHaveBeenCalled();
    expect(auth.getSession).not.toHaveBeenCalled();
  });

  it("fails closed without a session, a token, or a configured SDK", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    await expect(fetchLinkPreview("https://session.example.com/a")).resolves.toBeNull();

    auth.getSession.mockResolvedValue({ data: { session: { user: { id: "acct-a" } } }, error: null });
    await expect(fetchLinkPreview("https://session.example.com/b")).resolves.toBeNull();

    sdk.fails = true;
    await expect(fetchLinkPreview("https://session.example.com/c")).resolves.toBeNull();

    expect(mock).not.toHaveBeenCalled();
  });

  it("POSTs a CORS-simple text/plain body with the token inside it and no custom header", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = "https://news.example.org/story?id=42";
    mock.mockResolvedValue(jsonResponse({
      url: target,
      kind: "article",
      title: "A real story",
      description: "The description",
      siteName: "News",
      imageDataUrl: "data:image/png;base64,AAAA",
    }));

    await expect(fetchLinkPreview("https://news.example.org/story?id=42#top")).resolves.toEqual({
      url: target,
      kind: "article",
      title: "A real story",
      description: "The description",
      siteName: "News",
      imageDataUrl: "data:image/png;base64,AAAA",
    });

    expect(mock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = mock.mock.calls[0]!;
    expect(endpoint).toBe(LINK_PREVIEW_ENDPOINT);
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("omit");
    expect(init?.referrerPolicy).toBe("no-referrer");
    expect(init?.cache).toBe("no-store");
    expect(init?.redirect).toBe("error");
    // The frozen contract: exactly one CORS-safelisted header, so no preflight.
    expect(init?.headers).toEqual({ "content-type": "text/plain;charset=UTF-8" });
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    expect(headers["x-norfold-authorization"]).toBeUndefined();
    expect(headers.accept).toBeUndefined();
    expect(sentBody(init)).toEqual({ url: target, token: "token-a" });
  });

  it("accepts a null title when the payload carries another content field", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    const described = "https://wikipedia.example.org/a";
    mock.mockResolvedValueOnce(jsonResponse({
      url: described,
      kind: "article",
      title: null,
      description: "A page with no lead title",
      siteName: "Example",
    }));
    await expect(fetchLinkPreview(described)).resolves.toMatchObject({
      url: described,
      kind: "article",
      title: null,
      description: "A page with no lead title",
      siteName: "Example",
    });

    const pictured = "https://reddit.example.com/r/x";
    mock.mockResolvedValueOnce(jsonResponse({
      url: pictured,
      kind: "article",
      title: null,
      imageDataUrl: "data:image/png;base64,AAAA",
    }));
    const picturedPreview = await fetchLinkPreview(pictured);
    expect(picturedPreview?.title).toBeNull();
    expect(picturedPreview?.imageDataUrl).toBe("data:image/png;base64,AAAA");

    const named = "https://medium.example.com/post";
    mock.mockResolvedValueOnce(jsonResponse({ url: named, kind: "article", title: null, siteName: "Medium" }));
    await expect(fetchLinkPreview(named)).resolves.toMatchObject({ title: null, siteName: "Medium" });
  });

  it("still treats an empty payload, an unknown kind and a mismatched echo as unavailable", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    const empty = "https://unavailable.example.com/empty";
    mock.mockResolvedValueOnce(jsonResponse({ url: empty, title: null }));
    await expect(fetchLinkPreview(empty)).resolves.toBeNull();

    const unknown = "https://unavailable.example.com/unknown";
    mock.mockResolvedValueOnce(jsonResponse({ url: unknown, kind: "unknown", title: "Should be dropped" }));
    await expect(fetchLinkPreview(unknown)).resolves.toBeNull();

    const mismatched = "https://unavailable.example.com/two";
    mock.mockResolvedValueOnce(jsonResponse({ url: "https://evil.test/", kind: "article", title: "Wrong host" }));
    await expect(fetchLinkPreview(mismatched)).resolves.toBeNull();

    const noEcho = "https://unavailable.example.com/three";
    mock.mockResolvedValueOnce(jsonResponse({ kind: "article", title: "No echo" }));
    await expect(fetchLinkPreview(noEcho)).resolves.toBeNull();

    const html = "https://unavailable.example.com/four";
    mock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "<html>not json</html>",
    } as unknown as Response);
    await expect(fetchLinkPreview(html)).resolves.toBeNull();

    const serverError = "https://unavailable.example.com/five";
    mock.mockResolvedValueOnce(jsonResponse({ url: serverError, kind: "article", title: "Server error" }, 503));
    await expect(fetchLinkPreview(serverError)).resolves.toBeNull();
  });

  it("accepts a file payload identified by fileName, byteSize and contentType", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = "https://files.example.com/report.pdf";
    mock.mockResolvedValue(jsonResponse({
      url: target,
      kind: "file",
      title: null,
      fileName: "report.pdf",
      byteSize: 12345,
      contentType: "application/pdf",
    }));

    await expect(fetchLinkPreview(target)).resolves.toMatchObject({
      url: target,
      kind: "file",
      title: null,
      fileName: "report.pdf",
      byteSize: 12345,
      contentType: "application/pdf",
    });
  });

  it("exposes the resolved destination and refuses a non-https one", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    const short = "https://pin.it/5EGLc0Tkq";
    mock.mockResolvedValueOnce(jsonResponse({
      url: short,
      resolvedUrl: "https://www.pinterest.com/pin/1234567890/",
      kind: "image",
      title: "A pin",
    }));
    await expect(fetchLinkPreview(short)).resolves.toMatchObject({
      url: short,
      resolvedUrl: "https://www.pinterest.com/pin/1234567890/",
      kind: "image",
      title: "A pin",
    });

    const unsafe = "https://pin.it/unsafe";
    mock.mockResolvedValueOnce(jsonResponse({
      url: unsafe,
      resolvedUrl: "javascript:alert(1)",
      kind: "image",
      title: "No resolved",
    }));
    const preview = await fetchLinkPreview(unsafe);
    expect(preview?.resolvedUrl).toBeUndefined();
    expect(preview?.title).toBe("No resolved");
  });

  it("keeps provider text as text and bounds every field", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    const markup = `<img src=x onerror="alert(1)">`;
    const first = "https://bounds.example.com/markup";
    mock.mockResolvedValueOnce(jsonResponse({ url: first, kind: "article", title: markup }));
    const preview = await fetchLinkPreview(first);
    expect(preview?.title).toBe(markup);
    expect(typeof preview?.title).toBe("string");

    const second = "https://bounds.example.com/title";
    mock.mockResolvedValueOnce(jsonResponse({ url: second, kind: "article", title: "t".repeat(301) }));
    // An over-long title is dropped, but the payload is not: there is no other
    // content, so it still resolves to the honest unavailable.
    await expect(fetchLinkPreview(second)).resolves.toBeNull();

    const third = "https://bounds.example.com/description";
    mock.mockResolvedValueOnce(jsonResponse({
      url: third,
      kind: "article",
      title: "Kept",
      description: "d".repeat(601),
      siteName: "s".repeat(81),
    }));
    const thirdPreview = await fetchLinkPreview(third);
    expect(thirdPreview).toMatchObject({ url: third, title: "Kept" });
    expect(thirdPreview?.description).toBeUndefined();
    expect(thirdPreview?.siteName).toBeUndefined();

    const fourth = "https://bounds.example.com/body";
    mock.mockResolvedValueOnce(jsonResponse({
      url: fourth,
      kind: "article",
      title: "x",
      description: "d".repeat(400_000),
    }));
    await expect(fetchLinkPreview(fourth)).resolves.toBeNull();
  });

  const imageCases: Array<[string, boolean]> = [
    ["data:image/jpeg;base64,/9j/AA==", true],
    ["data:image/png;base64,AAAA", true],
    ["data:image/webp;base64,AAAA", true],
    ["data:image/gif;base64,AAAA", false],
    ["data:image/svg+xml;base64,AAAA", false],
    ["https://evil.test/pixel.png", false],
    ["data:text/html;base64,AAAA", false],
    ["data:image/png;base64,", false],
  ];
  it.each(imageCases)("accepts only a strict raster data image (%s)", async (image, accepted) => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = `https://images.example.com/${encodeURIComponent(image)}`;
    mock.mockResolvedValue(jsonResponse({ url: target, kind: "article", title: "Image", imageDataUrl: image }));

    const preview = await fetchLinkPreview(target);
    expect(preview?.title).toBe("Image");
    expect(preview?.imageDataUrl).toBe(accepted ? image : undefined);
  });

  it("drops an oversized data image", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = "https://images.example.com/huge";
    const image = `data:image/png;base64,${"A".repeat(350_000)}`;
    expect(isAllowedPreviewImage(image)).toBe(false);
    mock.mockResolvedValue(jsonResponse({ url: target, kind: "article", title: "Huge", imageDataUrl: image }));

    const preview = await fetchLinkPreview(target);
    expect(preview?.imageDataUrl).toBeUndefined();
  });

  it("keeps the declared pixel pair and drops a half-written one", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    const paired = "https://size.example.com/pair";
    mock.mockResolvedValueOnce(jsonResponse({
      url: paired, kind: "article", title: "Pair", imageWidth: 1200, imageHeight: 630,
    }));
    await expect(fetchLinkPreview(paired)).resolves.toMatchObject({ imageWidth: 1200, imageHeight: 630 });

    const half = "https://size.example.com/half";
    mock.mockResolvedValueOnce(jsonResponse({ url: half, kind: "article", title: "Half", imageWidth: 1200 }));
    const halfPreview = await fetchLinkPreview(half);
    expect(halfPreview?.imageWidth).toBeUndefined();
    expect(halfPreview?.imageHeight).toBeUndefined();

    const bogus = "https://size.example.com/bogus";
    mock.mockResolvedValueOnce(jsonResponse({
      url: bogus, kind: "article", title: "Bogus", imageWidth: -1, imageHeight: 0,
    }));
    const bogusPreview = await fetchLinkPreview(bogus);
    expect(bogusPreview?.imageWidth).toBeUndefined();
    expect(bogusPreview?.imageHeight).toBeUndefined();
  });

  it("accepts only a small raster logo in the footer icon channel", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);

    const small = `data:image/png;base64,${"A".repeat(4000)}`;
    const ico = `data:image/x-icon;base64,${"A".repeat(1000)}`;
    expect(isAllowedPreviewIcon(small)).toBe(true);
    expect(isAllowedPreviewIcon(ico)).toBe(true);

    const target = "https://logo.example.com/a";
    mock.mockResolvedValue(jsonResponse({ url: target, kind: "article", title: "Logo", iconDataUrl: small }));
    await expect(fetchLinkPreview(target)).resolves.toMatchObject({ iconDataUrl: small });

    const oversized = `data:image/png;base64,${"A".repeat(4100)}`;
    expect(isAllowedPreviewIcon(oversized)).toBe(false);
    const over = "https://logo.example.com/over";
    mock.mockResolvedValueOnce(jsonResponse({ url: over, kind: "article", title: "Over", iconDataUrl: oversized }));
    const overPreview = await fetchLinkPreview(over);
    expect(overPreview?.iconDataUrl).toBeUndefined();
    expect(overPreview?.title).toBe("Over");

    for (const rejected of [
      "data:image/svg+xml;base64,AAAA",
      "data:image/gif;base64,AAAA",
      "https://evil.test/favicon.png",
      "",
    ]) {
      expect(isAllowedPreviewIcon(rejected)).toBe(false);
    }
  });

  it("previews the project's own origin instead of refusing it", () => {
    // The service owns the SSRF policy; the client already treats its own page
    // as an ordinary previewable HTTPS destination.
    expect(normalizePreviewUrl("https://findbackapp.social/chats")).toBe("https://findbackapp.social/chats");
    expect(isPreviewableLink("https://findbackapp.social/chats")).toBe(true);
  });

  it("serves a repeated read from the account cache", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = "https://cache.example.com/repeated";
    mock.mockResolvedValue(jsonResponse({ url: target, kind: "article", title: "Cached" }));

    const first = await fetchLinkPreview(target);
    const second = await fetchLinkPreview(target);

    expect(second).toEqual(first);
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it("caches a negative answer, and only an explicit refresh bypasses it", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = "https://cache.example.com/negative";
    mock.mockResolvedValue(jsonResponse({ url: target, title: null }));

    await expect(fetchLinkPreview(target)).resolves.toBeNull();
    await expect(fetchLinkPreview(target)).resolves.toBeNull();
    expect(mock).toHaveBeenCalledTimes(1);

    mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "Recovered" }));
    await expect(fetchLinkPreview(target, { force: true })).resolves.toMatchObject({ title: "Recovered" });
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("expires a negative answer after ten minutes", async () => {
    useFakeClock();
    try {
      const mock = vi.fn();
      vi.stubGlobal("fetch", mock);
      const target = "https://cache.example.com/ttl";
      mock.mockResolvedValue(jsonResponse({ url: target, title: null }));

      await expect(settlePreview(target)).resolves.toBeNull();
      await expect(settlePreview(target)).resolves.toBeNull();
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + 1);
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "Later" }));
      await expect(settlePreview(target)).resolves.toMatchObject({ title: "Later" });
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a positive answer for half a year and then refreshes it", async () => {
    useFakeClock();
    try {
      const mock = vi.fn();
      vi.stubGlobal("fetch", mock);
      const target = "https://cache.example.com/positive-ttl";
      mock.mockResolvedValue(jsonResponse({ url: target, kind: "article", title: "Fresh" }));

      await expect(settlePreview(target)).resolves.toMatchObject({ title: "Fresh" });
      await expect(settlePreview(target)).resolves.toMatchObject({ title: "Fresh" });
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(PREVIEW_POSITIVE_TTL_MS + 1);
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "Updated" }));
      await expect(settlePreview(target)).resolves.toMatchObject({ title: "Updated" });
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the cache at two hundred entries so the oldest is evicted", async () => {
    useFakeClock();
    try {
      const mock = vi.fn(async (_input: string, init?: RequestInit) => {
        const target = sentBody(init).url;
        return jsonResponse({ url: target, kind: "article", title: "T" });
      });
      vi.stubGlobal("fetch", mock);

      for (let index = 0; index < PREVIEW_CACHE_MAX_ENTRIES; index += 1) {
        await settlePreview(`https://limit.example.com/${index}`);
      }
      expect(mock).toHaveBeenCalledTimes(PREVIEW_CACHE_MAX_ENTRIES);

      // The 201st entry crosses the cap and evicts the least-recently-used one.
      await settlePreview(`https://limit.example.com/${PREVIEW_CACHE_MAX_ENTRIES}`);
      expect(mock).toHaveBeenCalledTimes(PREVIEW_CACHE_MAX_ENTRIES + 1);

      // The newest entry is still a hit.
      await expect(settlePreview(`https://limit.example.com/${PREVIEW_CACHE_MAX_ENTRIES - 1}`))
        .resolves.toMatchObject({ title: "T" });
      expect(mock).toHaveBeenCalledTimes(PREVIEW_CACHE_MAX_ENTRIES + 1);

      // The oldest entry was evicted, so this is a refetch.
      await expect(settlePreview("https://limit.example.com/0")).resolves.toMatchObject({ title: "T" });
      expect(mock).toHaveBeenCalledTimes(PREVIEW_CACHE_MAX_ENTRIES + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the auth fence working at the two-hundred-entry cap", async () => {
    useFakeClock();
    try {
      const mock = vi.fn(async (_input: string, init?: RequestInit) => {
        const target = sentBody(init).url;
        return jsonResponse({ url: target, kind: "article", title: "T" });
      });
      vi.stubGlobal("fetch", mock);

      for (let index = 0; index < PREVIEW_CACHE_MAX_ENTRIES; index += 1) {
        await settlePreview(`https://reset.example.com/${index}`);
      }
      expect(mock).toHaveBeenCalledTimes(PREVIEW_CACHE_MAX_ENTRIES);

      authHandler?.("SIGNED_OUT", null);

      // The whole cache, not just the pre-200 tail, is fenced by a sign-out.
      await expect(settlePreview("https://reset.example.com/0")).resolves.toMatchObject({ title: "T" });
      expect(mock).toHaveBeenCalledTimes(PREVIEW_CACHE_MAX_ENTRIES + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one flight between two consumers of the same link", async () => {
    const { mock, calls } = pendingFetch();
    vi.stubGlobal("fetch", mock);
    const target = "https://dedup.example.com/shared";

    const first = fetchLinkPreview(target);
    const second = fetchLinkPreview(target);
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    expect(mock).toHaveBeenCalledTimes(1);

    calls[0]!.resolve(jsonResponse({ url: target, kind: "article", title: "Shared" }));
    await expect(first).resolves.toMatchObject({ title: "Shared" });
    await expect(second).resolves.toMatchObject({ title: "Shared" });
  });

  it("caps concurrent flights at two and spaces request starts", async () => {
    const { mock, calls } = pendingFetch();
    vi.stubGlobal("fetch", mock);
    const firstUrl = "https://pace.example.com/a";
    const secondUrl = "https://pace.example.com/b";
    const thirdUrl = "https://pace.example.com/c";

    const first = fetchLinkPreview(firstUrl);
    const second = fetchLinkPreview(secondUrl);
    const third = fetchLinkPreview(thirdUrl);

    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(LINK_PREVIEW_MAX_IN_FLIGHT));
    // The third URL cannot start while both slots are held.
    expect(mock).toHaveBeenCalledTimes(LINK_PREVIEW_MAX_IN_FLIGHT);

    calls[0]!.resolve(jsonResponse({ url: firstUrl, kind: "article", title: "A" }));
    await expect(first).resolves.toMatchObject({ title: "A" });

    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(3));
    calls[1]!.resolve(jsonResponse({ url: secondUrl, kind: "article", title: "B" }));
    calls[2]!.resolve(jsonResponse({ url: thirdUrl, kind: "article", title: "C" }));
    await expect(second).resolves.toMatchObject({ title: "B" });
    await expect(third).resolves.toMatchObject({ title: "C" });
  });

  it("starts the preview scrolled into view before an older offscreen preview", async () => {
    const { mock, calls } = pendingFetch();
    vi.stubGlobal("fetch", mock);
    const urls = ["first", "second", "offscreen", "visible"].map(
      (name) => `https://priority.example.com/${name}`,
    );
    const first = fetchLinkPreview(urls[0]!);
    const second = fetchLinkPreview(urls[1]!);
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(2));

    let visible = false;
    const background = fetchLinkPreview(urls[2]!, { isVisible: () => false });
    const foreground = fetchLinkPreview(urls[3]!, { isVisible: () => visible });
    await flushMicrotasks();
    visible = true;
    calls[0]!.resolve(jsonResponse({ url: urls[0], kind: "article", title: "First" }));
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(3));
    const startedThird = JSON.parse(String(calls[2]!.init?.body)).url;
    calls[1]!.resolve(jsonResponse({ url: urls[1], kind: "article", title: "Second" }));
    calls[2]!.resolve(jsonResponse({ url: startedThird, kind: "article", title: "Third" }));
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(4));
    const startedFourth = JSON.parse(String(calls[3]!.init?.body)).url;
    calls[3]!.resolve(jsonResponse({ url: startedFourth, kind: "article", title: "Fourth" }));
    await Promise.all([first, second, background, foreground]);

    expect([startedThird, startedFourth]).toEqual([urls[3], urls[2]]);
  });

  it("a consumer abort does not cancel another consumer's request", async () => {
    const { mock, calls } = pendingFetch();
    vi.stubGlobal("fetch", mock);
    const target = "https://dedup.example.com/abort-one";

    const controller = new AbortController();
    const aborted = fetchLinkPreview(target, { signal: controller.signal });
    const kept = fetchLinkPreview(target);
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));

    await flushMicrotasks();
    controller.abort();
    await expect(aborted).resolves.toBeNull();
    expect(calls[0]!.init?.signal?.aborted).toBe(false);

    calls[0]!.resolve(jsonResponse({ url: target, kind: "article", title: "Still here" }));
    await expect(kept).resolves.toMatchObject({ title: "Still here" });
  });

  it("aborts the network when the last consumer leaves", async () => {
    const { mock, calls } = pendingFetch();
    vi.stubGlobal("fetch", mock);
    const target = "https://dedup.example.com/abort-last";
    const controller = new AbortController();

    const pending = fetchLinkPreview(target, { signal: controller.signal });
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(pending).resolves.toBeNull();
    expect(calls[0]!.init?.signal?.aborted).toBe(true);
  });

  it("discards a late result after a sign-out and same-account sign-in", async () => {
    const { mock, calls } = pendingFetch();
    vi.stubGlobal("fetch", mock);
    const target = "https://fence.example.com/same-account";

    auth.getSession.mockResolvedValue(session("acct-a", "token-old"));
    const old = fetchLinkPreview(target);
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(1));

    auth.getSession.mockResolvedValue(session("acct-a", "token-new"));
    authHandler?.("SIGNED_OUT", null);

    const fresh = fetchLinkPreview(target);
    await vi.waitFor(() => expect(mock).toHaveBeenCalledTimes(2));
    expect(sentBody(calls[1]!.init)).toEqual({ url: target, token: "token-new" });

    calls[0]!.resolve(jsonResponse({ url: target, kind: "article", title: "Old" }));
    await expect(old).resolves.toBeNull();

    // The old request's `finally` must not delete the newer flight it found in
    // the map after an account fence.
    const joined = fetchLinkPreview(target);
    await flushMicrotasks();
    expect(mock).toHaveBeenCalledTimes(2);

    calls[1]!.resolve(jsonResponse({ url: target, kind: "article", title: "New" }));
    await expect(fresh).resolves.toMatchObject({ title: "New" });
    await expect(joined).resolves.toMatchObject({ title: "New" });
  });

  it("isolates A, B and a returning A through the same cache key", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    const target = "https://fence.example.com/cross-account";

    auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
    mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "A first" }));
    await expect(fetchLinkPreview(target)).resolves.toMatchObject({ title: "A first" });
    expect(mock).toHaveBeenCalledTimes(1);

    auth.getSession.mockResolvedValue(session("acct-b", "token-b"));
    mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "B" }));
    await expect(fetchLinkPreview(target)).resolves.toMatchObject({ title: "B" });
    expect(mock).toHaveBeenCalledTimes(2);
    expect(sentBody(mock.mock.calls[1]![1]).token).toBe("token-b");

    auth.getSession.mockResolvedValue(session("acct-a", "token-a2"));
    mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "A again" }));
    await expect(fetchLinkPreview(target)).resolves.toMatchObject({ title: "A again" });
    expect(mock).toHaveBeenCalledTimes(3);
    expect(sentBody(mock.mock.calls[2]![1]).token).toBe("token-a2");
  });

  it("times out at the client budget and records an honest unavailable", async () => {
    useFakeClock();
    try {
      const { mock, calls } = pendingFetch();
      vi.stubGlobal("fetch", mock);
      const target = "https://timeout.example.com/a";

      const pending = fetchLinkPreview(target);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(LINK_PREVIEW_TIMEOUT_MS);
      await expect(pending).resolves.toBeNull();
      expect(calls[0]!.init?.signal?.aborted).toBe(true);

      // The timeout is cached as unavailable, so a later mount does not start
      // an automatic retry loop against a dead provider.
      await expect(fetchLinkPreview(target)).resolves.toBeNull();
      expect(mock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honours Retry-After on a 429 and retries the request", async () => {
    useFakeClock();
    try {
      const target = "https://retry.example.com/after";
      const mock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "2" }))
        .mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "After wait" }));
      vi.stubGlobal("fetch", mock);

      const pending = fetchLinkPreview(target);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).resolves.toMatchObject({ title: "After wait" });
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits one second for a busy refusal before retrying", async () => {
    useFakeClock();
    try {
      const target = "https://retry.example.com/busy";
      const mock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ error: "busy" }, 429))
        .mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "Slot free" }));
      vi.stubGlobal("fetch", mock);

      const pending = fetchLinkPreview(target);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(900);
      expect(mock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(400);
      await expect(pending).resolves.toMatchObject({ title: "Slot free" });
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after four 429 retries and stores only a short bucket negative", async () => {
    useFakeClock();
    try {
      const target = "https://retry.example.com/exhausted";
      const mock = vi.fn().mockResolvedValue(
        jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "6" }),
      );
      vi.stubGlobal("fetch", mock);

      const pending = fetchLinkPreview(target);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(1);

      // Four Retry-After waits of ~6 s each, then the fifth attempt 429s.
      for (let index = 0; index < LINK_PREVIEW_MAX_RETRIES; index += 1) {
        await vi.advanceTimersByTimeAsync(6_500);
      }
      await expect(pending).resolves.toBeNull();
      expect(mock).toHaveBeenCalledTimes(1 + LINK_PREVIEW_MAX_RETRIES);

      // A 429 is not "no metadata": the immediate re-read is a short cache hit...
      await expect(fetchLinkPreview(target)).resolves.toBeNull();
      expect(mock).toHaveBeenCalledTimes(1 + LINK_PREVIEW_MAX_RETRIES);

      // ...and it expires in about a minute, not ten, so the wire is retried.
      await vi.advanceTimersByTimeAsync(PREVIEW_THROTTLED_TTL_MS + 10_000);
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "Later" }));
      await expect(fetchLinkPreview(target)).resolves.toMatchObject({ title: "Later" });
      expect(mock).toHaveBeenCalledTimes(2 + LINK_PREVIEW_MAX_RETRIES);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a retry after Retry-After is not killed by the transfer timeout", async () => {
    useFakeClock();
    try {
      const target = "https://retry.example.com/after-timeout";
      let resolveSecond!: (response: Response) => void;
      let secondSignal: AbortSignal | undefined;
      const secondCall = new Promise<Response>((resolve) => {
        resolveSecond = resolve;
      });
      const mock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "6" }))
        .mockImplementationOnce((_input: string, init?: RequestInit) => {
          secondSignal = init?.signal ?? undefined;
          return secondCall;
        });
      vi.stubGlobal("fetch", mock);

      const pending = fetchLinkPreview(target);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(mock).toHaveBeenCalledTimes(1);

      // The server asked for 6 s; the retry is allowed to start on that clock,
      // outside the first attempt's 8 s transfer budget.
      await vi.advanceTimersByTimeAsync(6_500);
      expect(mock).toHaveBeenCalledTimes(2);
      expect(secondSignal?.aborted).toBe(false);

      // Even past the old single 8 s wall the retry is still a live transfer.
      await vi.advanceTimersByTimeAsync(2_500);
      expect(secondSignal?.aborted).toBe(false);

      resolveSecond(jsonResponse({ url: target, kind: "article", title: "Survived" }));
      await expect(pending).resolves.toMatchObject({ title: "Survived" });
      expect(mock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an exhausted bucket refusal does not poison the ten-minute negative cache", async () => {
    useFakeClock();
    try {
      const target = "https://retry.example.com/throttled-window";
      const mock = vi.fn().mockResolvedValue(
        jsonResponse({ error: "rate_limited" }, 429, { "retry-after": "1" }),
      );
      vi.stubGlobal("fetch", mock);

      const pending = fetchLinkPreview(target);
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(0);
      for (let index = 0; index < LINK_PREVIEW_MAX_RETRIES; index += 1) {
        await vi.advanceTimersByTimeAsync(1_500);
      }
      await expect(pending).resolves.toBeNull();
      expect(mock).toHaveBeenCalledTimes(1 + LINK_PREVIEW_MAX_RETRIES);

      // Well inside the short window a re-read is served from cache.
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(fetchLinkPreview(target)).resolves.toBeNull();
      expect(mock).toHaveBeenCalledTimes(1 + LINK_PREVIEW_MAX_RETRIES);

      // But it is a minute, not ten: after the short window the wire is retried.
      await vi.advanceTimersByTimeAsync(40_000);
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "article", title: "Recovered" }));
      await expect(fetchLinkPreview(target)).resolves.toMatchObject({ title: "Recovered" });
      expect(mock).toHaveBeenCalledTimes(2 + LINK_PREVIEW_MAX_RETRIES);
    } finally {
      vi.useRealTimers();
    }
  });

  it("warms a batch of durable entries into the synchronous layer", async () => {
    const savedHandler = authHandler;
    vi.resetModules();
    vi.stubGlobal("indexedDB", new IDBFactory());
    try {
      const first = await import("./linkPreview");
      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
      const one = "https://hydrate.example.com/one";
      const two = "https://hydrate.example.com/two";
      const mock = vi.fn()
        .mockResolvedValueOnce(jsonResponse({ url: one, kind: "article", title: "One" }))
        .mockResolvedValueOnce(jsonResponse({ url: two, kind: "article", title: "Two" }));
      vi.stubGlobal("fetch", mock);
      await expect(first.fetchLinkPreview(one)).resolves.toMatchObject({ title: "One" });
      await expect(first.fetchLinkPreview(two)).resolves.toMatchObject({ title: "Two" });

      // A reload keeps IndexedDB and drops the module-scope memory layer. The
      // batch warm-up is the step that makes a whole old thread synchronous
      // again without a single request.
      vi.resetModules();
      const cache = await import("./linkPreviewCache");
      const now = Date.now();
      expect(cache.readMemoryPreview("acct-a", one, now)).toBeNull();
      await expect(cache.hydratePreviewCache("acct-a", [one, two])).resolves.toBe(2);
      expect(cache.readMemoryPreview("acct-a", one, Date.now())?.preview)
        .toMatchObject({ title: "One" });
      expect(cache.readMemoryPreview("acct-a", two, Date.now())?.preview)
        .toMatchObject({ title: "Two" });
    } finally {
      authHandler = savedHandler;
    }
  });

  it("serves a durable hit after a simulated reload with zero fetches", async () => {
    const savedHandler = authHandler;
    vi.resetModules();
    vi.stubGlobal("indexedDB", new IDBFactory());
    try {
      const first = await import("./linkPreview");
      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
      const target = "https://persist.example.com/story";
      const firstFetch = vi.fn().mockResolvedValue(jsonResponse({
        url: target,
        kind: "article",
        title: "Persisted",
        description: "Stored",
      }));
      vi.stubGlobal("fetch", firstFetch);

      await expect(first.fetchLinkPreview(target)).resolves.toMatchObject({ title: "Persisted" });
      expect(firstFetch).toHaveBeenCalledTimes(1);

      // A reload drops every module-scope Map but keeps IndexedDB.
      vi.resetModules();
      const second = await import("./linkPreview");
      const secondFetch = vi.fn();
      vi.stubGlobal("fetch", secondFetch);
      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));

      await expect(second.fetchLinkPreview(target)).resolves.toMatchObject({
        title: "Persisted",
        description: "Stored",
      });
      expect(secondFetch).not.toHaveBeenCalled();
    } finally {
      authHandler = savedHandler;
    }
  });

  it("falls back to localStorage when IndexedDB is unavailable", async () => {
    const savedHandler = authHandler;
    vi.resetModules();
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("localStorage", new MemoryStorage());
    try {
      const first = await import("./linkPreview");
      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
      const target = "https://fallback.example.com/a";
      const firstFetch = vi.fn().mockResolvedValue(jsonResponse({
        url: target,
        kind: "file",
        title: null,
        fileName: "archive.zip",
        byteSize: 10,
      }));
      vi.stubGlobal("fetch", firstFetch);

      await expect(first.fetchLinkPreview(target)).resolves.toMatchObject({ fileName: "archive.zip" });
      expect(firstFetch).toHaveBeenCalledTimes(1);

      vi.resetModules();
      const second = await import("./linkPreview");
      const secondFetch = vi.fn();
      vi.stubGlobal("fetch", secondFetch);
      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));

      await expect(second.fetchLinkPreview(target)).resolves.toMatchObject({
        fileName: "archive.zip",
        byteSize: 10,
      });
      expect(secondFetch).not.toHaveBeenCalled();
    } finally {
      authHandler = savedHandler;
    }
  });

  it("never serves one account's durable entry to another", async () => {
    const savedHandler = authHandler;
    vi.resetModules();
    vi.stubGlobal("indexedDB", new IDBFactory());
    try {
      const module = await import("./linkPreview");
      const target = "https://isolation.example.com/pin";
      const mock = vi.fn();
      vi.stubGlobal("fetch", mock);

      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "image", title: "A's pin" }));
      await expect(module.fetchLinkPreview(target)).resolves.toMatchObject({ title: "A's pin" });
      expect(mock).toHaveBeenCalledTimes(1);

      auth.getSession.mockResolvedValue(session("acct-b", "token-b"));
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "image", title: "B's pin" }));
      await expect(module.fetchLinkPreview(target)).resolves.toMatchObject({ title: "B's pin" });
      expect(mock).toHaveBeenCalledTimes(2);
      expect(sentBody(mock.mock.calls[1]![1]).token).toBe("token-b");

      // Returning to A must not read B's durable entry, and the account fence
      // has wiped A's old one too.
      auth.getSession.mockResolvedValue(session("acct-a", "token-a"));
      mock.mockResolvedValueOnce(jsonResponse({ url: target, kind: "image", title: "A again" }));
      await expect(module.fetchLinkPreview(target)).resolves.toMatchObject({ title: "A again" });
      expect(mock).toHaveBeenCalledTimes(3);
    } finally {
      authHandler = savedHandler;
    }
  });

  it("observes the canonical auth SDK and never assumes a second session owner", async () => {
    const mock = vi.fn();
    vi.stubGlobal("fetch", mock);
    mock.mockImplementation(async (_input: string, init?: RequestInit) => {
      const target = sentBody(init).url;
      return jsonResponse({ url: target, kind: "article", title: "Owned" });
    });

    await fetchLinkPreview("https://owner.example.com/a");
    await fetchLinkPreview("https://owner.example.com/b");

    expect(authSubscriptions).toBeGreaterThanOrEqual(1);
    expect(auth.getSession).toHaveBeenCalled();
  });
});
