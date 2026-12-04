import type { PostItem } from "@norfold/shared";
import { fetchPost } from "../services/posts";
import { ApiError } from "../services/session";
import { listMyRecoveries } from "../services/trust";

/**
 * Which search a page gets, and where its results may come from.
 *
 * The shared overlay is mounted once by the shell, so the page it was opened
 * from decides the eligible source. A page never widens another page's scope:
 * Home searches discoverable reports and discoverable people, Chats searches
 * its own history and its connected peers, My Reports searches only the
 * account's own reports, the People directory searches people only, Recovered
 * searches only the account's recovery collection, and Liked / Disliked
 * searches only the account's own reaction collection — never the public feed.
 */

export type SearchMode = "reports" | "people" | "messages";

export type SearchScopeKind =
  | "home"
  | "my"
  | "people"
  | "chats"
  | "reactions"
  | "recovered"
  | "reports";

export interface SearchScope {
  kind: SearchScopeKind;
  /** Selectable result types, in reading order. One entry means no selector. */
  modes: readonly SearchMode[];
  initialMode: SearchMode;
  /** The field's accessible name before a mode refines it. */
  label: string;
}

const REPORTS: readonly SearchMode[] = ["reports"];
const PEOPLE: readonly SearchMode[] = ["people"];

/**
 * Resolve the page's search contract. `scopeParam` is the `scope` query value
 * of the current location, because `/search` is one URL for three places.
 */
export function resolveSearchScope(pathname: string, scopeParam: string | null): SearchScope {
  if (pathname === "/my") return { kind: "my", modes: REPORTS, initialMode: "reports", label: "Search reports" };
  if (pathname === "/search" && scopeParam === "mine") {
    return { kind: "my", modes: REPORTS, initialMode: "reports", label: "Search reports" };
  }
  if (pathname === "/search" && scopeParam === "people") {
    return { kind: "people", modes: PEOPLE, initialMode: "people", label: "Search people" };
  }
  if (pathname === "/chats" || pathname.startsWith("/chats/")) {
    return { kind: "chats", modes: ["messages", "people"], initialMode: "messages", label: "Search chats" };
  }
  if (pathname === "/reactions") {
    return { kind: "reactions", modes: [], initialMode: "reports", label: "Search liked and disliked" };
  }
  if (pathname === "/recovered") {
    return { kind: "recovered", modes: [], initialMode: "reports", label: "Search recovered items" };
  }
  if (pathname === "/") {
    return { kind: "home", modes: ["reports", "people"], initialMode: "reports", label: "Search reports" };
  }
  // Every other page keeps the report search it has always had. People only
  // join Home / Feed, as the owner's correction said; unmentioned pages are not
  // widened.
  return { kind: "reports", modes: REPORTS, initialMode: "reports", label: "Search reports" };
}

/** Identity of one search surface: its page scope and its `scope` parameter. */
export function searchScopeKey(scope: SearchScope, scopeParam: string | null): string {
  return `${scope.kind}\u0001${scopeParam ?? ""}`;
}

/**
 * Which mode a search surface shows.
 *
 * A chosen mode belongs to the surface that chose it. When the page or its
 * `scope` parameter changes, the choice is discarded and the new scope starts
 * on its own first mode; a mode the scope does not offer is never selected.
 * This is what stops People chosen on Home from becoming the mode of a
 * reports-only page that kept the same mounted surface during an exit.
 */
export function resolveSearchMode(
  scope: SearchScope,
  choice: { key: string; mode: SearchMode } | null,
  scopeKey: string,
): SearchMode {
  return choice && choice.key === scopeKey && scope.modes.includes(choice.mode)
    ? choice.mode
    : scope.initialMode;
}

/** The fields My Reports has always matched, applied to one report. */
export function reportMatchesQuery(post: PostItem, needle: string): boolean {
  const term = needle.trim().toLowerCase();
  if (!term) return false;
  return [post.title, post.description, post.category, post.locationLabel]
    .some((value) => typeof value === "string" && value.toLowerCase().includes(term));
}

/** Report-like filters, as the overlay's pills carry them. */
export interface ReportFilterInput {
  type: string;
  category: string;
  status: string;
  sort: "newest" | "oldest";
  dateFrom: string;
  dateTo: string;
}

/**
 * Apply report filters to an already-loaded collection.
 *
 * Recovered is the one report collection the feed cannot query for us: its
 * membership lives in the trust records, so its type/category/status/date pills
 * are applied here. The date bound is the report's event date, the same field
 * the feed search has always supported.
 */
export function filterAndOrderReports(
  posts: readonly PostItem[],
  filters: ReportFilterInput,
): PostItem[] {
  const kept = posts.filter((post) => {
    if (filters.type && post.type !== filters.type) return false;
    if (filters.category && post.category !== filters.category) return false;
    if (filters.status && post.status !== filters.status) return false;
    const day = post.eventDate ? post.eventDate.slice(0, 10) : "";
    if (filters.dateFrom && day < filters.dateFrom) return false;
    if (filters.dateTo && day > filters.dateTo) return false;
    return true;
  });
  return kept.sort((left, right) => filters.sort === "oldest"
    ? left.createdAt.localeCompare(right.createdAt)
    : right.createdAt.localeCompare(left.createdAt));
}

/**
 * The account's complete Recovered collection, read once.
 *
 * `posts` holds the readable recovered reports deduplicated by id: the same
 * report can back more than one recovery row and must never be fetched or
 * shown twice. `retryable` reports a read that failed for a reason that may
 * clear on retry (network or server), as distinct from a report that is
 * genuinely gone or forbidden. A retryable read must not be cached or presented
 * as "no matches"; the caller shows the failure and offers another read.
 */
export interface RecoveredCollection {
  posts: PostItem[];
  /** True when at least one membership row failed transiently. */
  retryable: boolean;
}

/**
 * How many recovered titles are read at once. The membership read is complete
 * but can be long, so the title lookups are bounded instead of opening every
 * request together.
 */
const RECOVERED_READ_CONCURRENCY = 4;

/** Run `run` over `values` with at most `limit` promises in flight. */
async function mapWithConcurrency<T, R>(
  values: readonly T[],
  limit: number,
  run: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const index = next++;
      if (index >= values.length) return;
      results[index] = await run(values[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
  return results;
}

/** A report that no longer exists, or that this account may not read. */
function isGoneReport(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/**
 * Read the account's full Recovered collection.
 *
 * The membership read (`listMyRecoveries`) is not paginated, so this is the
 * complete set: a match past the first rendered row is still found. Membership
 * ids are deduplicated before any title is fetched, so two recovery rows for
 * the same report cost one read. Titles are read through the same `fetchPost`
 * the screen uses. A gone/forbidden report is dropped; any other failure makes
 * the read retryable.
 */
export async function loadRecoveredCollection(): Promise<RecoveredCollection> {
  const rows = await listMyRecoveries();
  const ids = [...new Set(rows.map((row) => row.lostPostId).filter((id) => id !== ""))];
  let retryable = false;
  const loaded = await mapWithConcurrency(ids, RECOVERED_READ_CONCURRENCY, async (id) => {
    try {
      return await fetchPost(id);
    } catch (error) {
      if (!isGoneReport(error)) retryable = true;
      return null;
    }
  });
  const posts = loaded.filter((post): post is PostItem => post !== null);
  return { posts, retryable };
}

/** Search a collection already read: only its own rows, never a wider feed. */
export function searchRecoveredPosts(posts: readonly PostItem[], query: string): PostItem[] {
  const needle = query.trim();
  const seen = new Set<string>();
  const matches: PostItem[] = [];
  for (const post of posts) {
    if (seen.has(post.id)) continue;
    seen.add(post.id);
    if (needle && !reportMatchesQuery(post, needle)) continue;
    matches.push(post);
  }
  return matches;
}

/**
 * Search the account's Recovered collection in one call.
 *
 * Kept for callers that need one answer and do not hold the collection. The
 * overlay reads the collection once through `loadRecoveredCollection` and then
 * narrows it with `searchRecoveredPosts`, so typing never re-reads membership.
 * An empty query returns the whole collection, so a filter-only search still
 * narrows the reader's own recoveries instead of claiming none match.
 */
export async function searchRecoveredReports(query: string): Promise<PostItem[]> {
  const { posts } = await loadRecoveredCollection();
  return searchRecoveredPosts(posts, query);
}

/** The query that opens the People directory seeded with `query`. */
export function peopleDirectoryHref(query: string): string {
  const params = new URLSearchParams({ scope: "people" });
  const trimmed = query.trim();
  if (trimmed) params.set("people", trimmed);
  return `/search?${params.toString()}`;
}
