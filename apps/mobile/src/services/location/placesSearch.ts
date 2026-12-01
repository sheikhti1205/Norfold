/**
 * Unified place-search seam for the map picker (keyless MAP pivot).
 *
 * Nominatim explicit-submit ONLY: no Google Places SDK, no native bridge, no
 * provider ordering. The `PlaceResult` shape is preserved exactly, so callers
 * and the approximate-by-default commit path are untouched by the provider
 * switch.
 *
 * Policy preserved from `nominatimSearch.ts`: searches run ONLY on explicit
 * user submission — there is intentionally NO keystroke-autocomplete path
 * here. The Nominatim throttler floor (≤1 req/s) is honored on every call.
 */

import {
  NominatimThrottler,
  resolveNominatimConfig,
  searchPlaces as searchNominatim,
  type NominatimSearchOverride,
  type PlaceResult,
} from "./nominatimSearch";

/** The place row this seam returns; surfaces import it from the seam itself. */
export type { PlaceResult };

export type SearchSource = "nominatim";

export interface UnifiedSearchResult {
  places: PlaceResult[];
  /** Which provider answered (drives the attribution line). */
  source: SearchSource;
}

export interface UnifiedSearchOptions {
  /** Search-endpoint seam (the future controlled proxy plugs in here). */
  nominatimOverride?: NominatimSearchOverride;
  throttler?: NominatimThrottler;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  now?: number;
  maxResults?: number;
}

/** Attribution surfaces showing results must render. */
export function attributionForSource(): string {
  return resolveNominatimConfig().attribution;
}

/**
 * Run ONE explicit user-triggered search against Nominatim.
 * The Nominatim rate-limit error still surfaces so the UI can say "wait a
 * moment", exactly as before.
 */
export async function searchPlacesUnified(
  query: string,
  options: UnifiedSearchOptions = {},
): Promise<UnifiedSearchResult> {
  const trimmed = query.trim();
  if (!trimmed) return { places: [], source: "nominatim" };
  const places = await searchNominatim(trimmed, {
    config: resolveNominatimConfig(options.nominatimOverride),
    throttler: options.throttler,
    fetcher: options.fetcher,
    signal: options.signal,
    now: options.now,
    maxResults: options.maxResults ?? 5,
  });
  return { places, source: "nominatim" };
}

/* ------------------------------------------------------------------------- *
 * Explicit-submit suggestion session (the chat/report location field).
 *
 * Everything below is an ADDITION on top of the seam above: the exported
 * `searchPlacesUnified`/`attributionForSource` contract is unchanged. The
 * session exists so a field can offer suggestions without ever becoming a
 * client-side autocomplete:
 * - it is only asked on an explicit submit (Enter / search control);
 * - fewer than {@link PLACES_SEARCH_MIN_CHARS} characters never leave it;
 * - a client floor of {@link PLACES_SEARCH_MIN_INTERVAL_MS} keeps ≤1 req/s
 *   independent of the provider gate;
 * - settled rows are cached per normalised query for the session, as the
 *   Nominatim usage policy requires;
 * - a new submit cancels the previous in-flight request.
 * ------------------------------------------------------------------------- */

/** Fewer characters than this never reach the network. */
export const PLACES_SEARCH_MIN_CHARS = 3;

/** Client-side gap between two issued requests (Nominatim: ≤1 req/s). */
export const PLACES_SEARCH_MIN_INTERVAL_MS = 1_000;

/** Rows a suggestion list may show. */
export const PLACES_SEARCH_MAX_RESULTS = 6;

/** Cache key: case- and whitespace-insensitive, so " Mirpur " hits "mirpur". */
export function normalisePlaceQuery(query: string): string {
  return query.trim().replace(/\s+/g, " ").toLowerCase();
}

export interface PlacesSearchSessionOptions {
  nominatimOverride?: NominatimSearchOverride;
  throttler?: NominatimThrottler;
  fetcher?: typeof fetch;
  maxResults?: number;
  /** Injectable clock (tests); defaults to Date.now. */
  now?: () => number;
}

/**
 * One field's explicit-submit search state: the session cache, the ≤1 req/s
 * client floor and the single in-flight request. Create one per surface (it
 * lives in component state), never per keystroke.
 */
export class PlacesSearchSession {
  private readonly cache = new Map<string, PlaceResult[]>();
  private readonly now: () => number;
  private readonly maxResults: number;
  private lastIssuedAt: number | null = null;
  private inFlight: AbortController | null = null;

  constructor(private readonly options: PlacesSearchSessionOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.maxResults = options.maxResults ?? PLACES_SEARCH_MAX_RESULTS;
  }

  /** True when the field holds enough text to be worth one explicit request. */
  canSearch(query: string): boolean {
    return normalisePlaceQuery(query).length >= PLACES_SEARCH_MIN_CHARS;
  }

  /** Settled rows for this query, if this session already fetched them. */
  cached(query: string): PlaceResult[] | undefined {
    return this.cache.get(normalisePlaceQuery(query));
  }

  /**
   * Resolve ONE explicit submit.
   *
   * Returns null when the submit must not touch the network: the query is too
   * short, or it falls inside the client floor. A cached query resolves from
   * memory without a request. Cancelling a request rejects it with an
   * AbortError, so callers can tell it apart from a real failure.
   */
  search(query: string): Promise<PlaceResult[]> | null {
    if (!this.canSearch(query)) return null;
    const key = normalisePlaceQuery(query);
    const cached = this.cache.get(key);
    if (cached) return Promise.resolve(cached);
    const now = this.now();
    if (
      this.lastIssuedAt != null &&
      now - this.lastIssuedAt < PLACES_SEARCH_MIN_INTERVAL_MS
    ) {
      return null;
    }
    this.lastIssuedAt = now;
    this.cancel();
    const controller = new AbortController();
    this.inFlight = controller;
    return searchPlacesUnified(query, {
      nominatimOverride: this.options.nominatimOverride,
      throttler: this.options.throttler,
      fetcher: this.options.fetcher,
      signal: controller.signal,
      now,
      maxResults: this.maxResults,
    })
      .then(({ places }) => {
        // Never trust the provider to honour the row window it was asked for.
        const rows = places.slice(0, this.maxResults);
        if (!controller.signal.aborted) this.cache.set(key, rows);
        return rows;
      })
      .finally(() => {
        if (this.inFlight === controller) this.inFlight = null;
      });
  }

  /**
   * Milliseconds until the client floor lifts. 0 means a request may issue
   * now, so a retry control can wait out the remainder instead of doing
   * nothing when it is tapped in the same second as the failed attempt.
   */
  retryAfterMs(): number {
    if (this.lastIssuedAt == null) return 0;
    return Math.max(
      0,
      PLACES_SEARCH_MIN_INTERVAL_MS - (this.now() - this.lastIssuedAt),
    );
  }

  /** Drop the request in flight (typing, Escape, unmount, disable). */
  cancel(): void {
    this.inFlight?.abort();
    this.inFlight = null;
  }
}
