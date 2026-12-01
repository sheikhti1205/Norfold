// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import {
  attributionForSource,
  PlacesSearchSession,
  PLACES_SEARCH_MAX_RESULTS,
  PLACES_SEARCH_MIN_CHARS,
  PLACES_SEARCH_MIN_INTERVAL_MS,
  searchPlacesUnified,
} from "./placesSearch";
import { NominatimRateLimitError, NominatimThrottler } from "./nominatimSearch";

const nominatimPayload = [
  { display_name: "Mirpur, Dhaka", lat: "23.8103", lon: "90.4125" },
  { display_name: "  ", lat: "1", lon: "2" },
  { display_name: "No coords", lat: "NaN", lon: "2" },
];

function nominatimFetch(): typeof fetch {
  return vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve(nominatimPayload),
  }) as unknown as typeof fetch;
}

/** Captures every request and the AbortSignal it was given. */
function sessionFetch() {
  const signals: Array<AbortSignal | undefined> = [];
  const urls: string[] = [];
  const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(String(input));
    signals.push(init?.signal ?? undefined);
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve(nominatimPayload),
    });
  });
  return { fetcher: fetcher as unknown as typeof fetch, calls: fetcher, signals, urls };
}

describe("placesSearch (unified, Nominatim-only)", () => {
  it("searches Nominatim directly with no native bridge involved", async () => {
    const fetcher = nominatimFetch();
    const result = await searchPlacesUnified("mirpur", { fetcher, throttler: new NominatimThrottler() });
    expect(result).toEqual({
      places: [{ displayName: "Mirpur, Dhaka", latitude: 23.8103, longitude: 90.4125 }],
      source: "nominatim",
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const calls = (fetcher as unknown as { mock: { calls: Array<[string]> } }).mock.calls;
    expect(calls[0]?.[0] ?? "").toContain("nominatim.openstreetmap.org");
  });

  it("caps results at maxResults", async () => {
    const fetcher = nominatimFetch();
    const result = await searchPlacesUnified("mirpur", { fetcher, maxResults: 1, throttler: new NominatimThrottler() });
    expect(result.places).toHaveLength(1);
  });

  it("surfaces the Nominatim rate limit so the UI can say 'wait a moment'", async () => {
    const throttler = new NominatimThrottler();
    const fetcher = nominatimFetch();
    await searchPlacesUnified("mirpur", { fetcher, throttler, now: 1_000 });
    await expect(
      searchPlacesUnified("mirpur", { fetcher, throttler, now: 1_000 }),
    ).rejects.toBeInstanceOf(NominatimRateLimitError);
  });

  it("returns empty without touching the network for blank queries", async () => {
    const fetcher = nominatimFetch();
    expect(await searchPlacesUnified("   ", { fetcher })).toEqual({
      places: [],
      source: "nominatim",
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("labels attribution for the answering source", () => {
    expect(attributionForSource()).toMatch(/openstreetmap/i);
  });
});

describe("PlacesSearchSession (explicit submit only)", () => {
  function session(options: {
    fetcher: typeof fetch;
    now?: () => number;
  }) {
    return new PlacesSearchSession({
      fetcher: options.fetcher,
      throttler: new NominatimThrottler(),
      now: options.now ?? (() => 5_000),
      maxResults: PLACES_SEARCH_MAX_RESULTS,
    });
  }

  it("never submits a query shorter than three characters", async () => {
    const { fetcher, calls } = sessionFetch();
    const field = session({ fetcher });
    expect(PLACES_SEARCH_MIN_CHARS).toBe(3);
    expect(field.canSearch("ab")).toBe(false);
    expect(field.canSearch("  ab  ")).toBe(false);
    expect(field.canSearch("abc")).toBe(true);
    expect(field.search("ab")).toBeNull();
    expect(calls).not.toHaveBeenCalled();
  });

  it("asks for the six-row window and caches settled rows per normalised query", async () => {
    const { fetcher, calls, urls } = sessionFetch();
    const field = session({ fetcher });
    const first = await field.search("Mirpur,  Dhaka");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(urls[0]).toContain("limit=6");
    expect(first).toHaveLength(1);

    // Same query, different case/whitespace: served from the session cache.
    const again = await field.search("  mirpur, dhaka ");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(again).toEqual(first);
    expect(field.cached("MIRPUR, DHAKA")).toEqual(first);
  });

  it("holds a 1000 ms client floor between two issued requests", async () => {
    let now = 10_000;
    const { fetcher, calls } = sessionFetch();
    const field = session({ fetcher, now: () => now });

    expect(PLACES_SEARCH_MIN_INTERVAL_MS).toBe(1_000);
    await field.search("mirpur");
    expect(calls).toHaveBeenCalledTimes(1);

    now = 10_500;
    // A different query is still refused inside the floor — no request.
    expect(field.search("dhaka")).toBeNull();
    expect(calls).toHaveBeenCalledTimes(1);
    expect(field.retryAfterMs()).toBe(500);

    now = 11_200;
    expect(field.retryAfterMs()).toBe(0);
    await field.search("dhaka");
    expect(calls).toHaveBeenCalledTimes(2);
  });

  it("aborts the previous in-flight request and never caches its answer", async () => {
    let now = 1_000;
    const { fetcher, signals } = sessionFetch();
    const field = session({ fetcher, now: () => now });

    const first = field.search("mirpur");
    now = 2_200;
    const second = field.search("dhaka");
    expect(signals[0]?.aborted).toBe(true);
    await second;
    await first;
    // The aborted answer is dropped: re-submitting it must ask again.
    expect(field.cached("mirpur")).toBeUndefined();
  });
});
