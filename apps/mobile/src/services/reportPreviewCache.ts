/**
 * Shared report-preview cache — ONE memory-only owner for "this report id, as
 * this reader may see it".
 *
 * WHY THIS FILE EXISTS. Two surfaces read the same report through
 * `services/posts.fetchPost`: a report shared inside a chat bubble
 * (`screens/Messaging.tsx`) and a report referenced from a comment
 * (`components/CommentReportPreviews.tsx`). Both used to start from nothing on
 * every mount and both blanked a finished card whenever they re-read, so
 * leaving a thread and coming back painted "Loading report…" over a report the
 * reader had already seen. The fix is one cache that (a) survives a remount,
 * (b) revalidates silently, and (c) only republishes when what the cards render
 * actually changed.
 *
 * THE RULES THAT MATTER.
 *
 *   * `read(scope, id)` never touches the network. It answers from memory, so a
 *     remount can paint the finished card on its first frame.
 *   * A settled `ready` snapshot is NEVER replaced by `{ status: "loading" }`.
 *     `loading` exists only for a genuinely cold id (or while a cold read is in
 *     flight). That is the whole anti-flash rule.
 *   * `ensure(scope, id)` dedupes in flight: at most one request per
 *     (scope, id). A `force` read supersedes the in-flight one and fences the
 *     late payload, so a revocation can never be undone by a slower read.
 *   * Silent revalidation compares a signature of the fields the cards paint
 *     (`id`, `updatedAt`, `type`, `title`, `locationLabel`, author username,
 *     `blockedAuthor`, first image `fileUrl`). Equal → the previous `PostItem`
 *     object is kept and no listener is notified. Different → replace + notify.
 *   * `friendlyError(err).code === "NOT_FOUND"` is DEFINITIVE: it overwrites a
 *     ready snapshot with `unavailable`. Any other failure keeps the last good
 *     snapshot (a card never regresses because one refresh timed out); on a
 *     cold id it becomes `error`, which each caller already renders.
 *   * Scope is caller-supplied and always carries the reader: the chat uses
 *     `<accountId|anon>:<safetyKey>`, the comment store uses its existing
 *     `resetKey`. A different scope can never read another account's snapshot.
 *
 * MEMORY ONLY. Nothing here is written to `localStorage` or disk. A report
 * preview can be revoked by a block, a delete or a moderation decision, so a
 * durable copy would outlive the authority that allowed it.
 *
 * CADENCE. Realtime `feed:changed` is the fast lane: it is pushed by the server
 * the moment a report changes, so it is the only path that needs to react
 * within a second. The 60 s ticker is a FALLBACK for the case realtime cannot
 * cover — a missed broadcast, a reconnect gap, a change made while the socket
 * was asleep. It is one module-level interval, never one timer per card, and it
 * only revisits entries someone is currently showing.
 */
import type { PostItem } from "@norfold/shared";
import { fetchPost } from "./posts";
import { friendlyError } from "../utils/friendlyErrors";

export type ReportPreviewSnapshot =
  | { status: "loading" }
  | { status: "ready"; post: PostItem }
  | { status: "unavailable" }
  | { status: "error" };

type Listener = () => void;

interface CacheEntry {
  /** What `read` returns. Never `loading` once it has settled. */
  snapshot: ReportPreviewSnapshot;
  /** Signature of the rendered fields of the last ready post, or null. */
  signature: string | null;
  /** When the last read settled (success or failure). Drives the ticker gate. */
  fetchedAt: number;
  /** LRU stamp for eviction. */
  touchedAt: number;
  /** Per-entry ticket: a newer read fences an older one's payload. */
  generation: number;
  inFlight: boolean;
  /** Last focus/visibility revalidation start, for the stampede gap. */
  passiveAt: number;
}

/** One tick of the shared fallback ticker. */
export const REPORT_PREVIEW_TICK_MS = 60_000;
/** An entry older than this is eligible for a fallback revalidation. */
export const REPORT_PREVIEW_STALE_MS = 60_000;
/**
 * Minimum gap between two focus/visibility revalidations of the SAME entry. A
 * tab switch fires `visibilitychange` and `focus` back to back; without this
 * the pair would issue two identical reads.
 */
export const REPORT_PREVIEW_PASSIVE_GAP_MS = 1_000;
/**
 * Per-scope LRU cap. An entry a card is currently showing is never evicted, so
 * an unusually long list may sit above the cap until its cards unmount.
 */
export const REPORT_PREVIEW_ENTRY_CAP = 100;
/**
 * Scope cap. A comment-list refetch starts a new `resetKey`, and the abandoned
 * one is never read again, so whole subscriber-free scopes are dropped LRU once
 * this many are alive.
 */
export const REPORT_PREVIEW_SCOPE_LIMIT = 16;

const COLD: ReportPreviewSnapshot = { status: "loading" };
const KEY_SEPARATOR = "\u0000";

const scopes = new Map<string, Map<string, CacheEntry>>();
const entryListeners = new Map<string, Set<Listener>>();
const scopeListeners = new Map<string, Set<Listener>>();
/** Global fence: a cache clear invalidates every read still in flight. */
let generationTicket = 0;
let ticker: ReturnType<typeof setInterval> | null = null;
let passiveBound = false;

const entryKey = (scope: string, postId: string) => `${scope}${KEY_SEPARATOR}${postId}`;

function scopeCache(scope: string): Map<string, CacheEntry> {
  let cache = scopes.get(scope);
  if (!cache) {
    cache = new Map();
    scopes.set(scope, cache);
    trimScopes(scope);
  }
  return cache;
}

function scopeHasSubscribers(scope: string): boolean {
  if ((scopeListeners.get(scope)?.size ?? 0) > 0) return true;
  const prefix = `${scope}${KEY_SEPARATOR}`;
  for (const [key, set] of entryListeners) {
    if (key.startsWith(prefix) && set.size > 0) return true;
  }
  return false;
}

function entryIsLive(scope: string, postId: string): boolean {
  return (entryListeners.get(entryKey(scope, postId))?.size ?? 0) > 0
    || (scopeListeners.get(scope)?.size ?? 0) > 0;
}

function notify(scope: string, postId: string): void {
  // Copy first: a listener may unsubscribe (or mount a sibling) while running.
  for (const listener of [...(entryListeners.get(entryKey(scope, postId)) ?? [])]) listener();
  for (const listener of [...(scopeListeners.get(scope) ?? [])]) listener();
}

function totalSubscribers(): number {
  let total = 0;
  for (const set of entryListeners.values()) total += set.size;
  for (const set of scopeListeners.values()) total += set.size;
  return total;
}

/** The fields a preview card paints. Anything not listed here must not repaint. */
function signatureOf(post: PostItem): string {
  return JSON.stringify([
    post.id,
    post.updatedAt,
    post.type,
    post.title,
    post.locationLabel ?? "",
    post.author?.username ?? "",
    post.blockedAuthor === true,
    post.attachments?.find((attachment) => attachment.mimeType.startsWith("image/"))?.fileUrl ?? "",
  ]);
}

/**
 * Drop the least-recently-used entries once a scope is over the cap. An entry a
 * card is showing is never evicted: blanking a visible card is the exact bug
 * this file exists to prevent, so the cap may be exceeded while every entry is
 * live (the next insert retries).
 */
function trimScope(cache: Map<string, CacheEntry>, scope: string): void {
  while (cache.size > REPORT_PREVIEW_ENTRY_CAP) {
    let victim: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [postId, entry] of cache) {
      if (entry.inFlight || entryIsLive(scope, postId)) continue;
      if (entry.touchedAt < oldest) {
        oldest = entry.touchedAt;
        victim = postId;
      }
    }
    if (victim === null) return;
    cache.delete(victim);
  }
}

function mostRecentTouch(cache: Map<string, CacheEntry>): number {
  let newest = 0;
  for (const entry of cache.values()) if (entry.touchedAt > newest) newest = entry.touchedAt;
  return newest;
}

/** Drop whole abandoned scopes LRU. A scope with any subscriber is never dropped. */
function trimScopes(keep: string): void {
  while (scopes.size > REPORT_PREVIEW_SCOPE_LIMIT) {
    let victim: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [scope, cache] of scopes) {
      if (scope === keep || scopeHasSubscribers(scope)) continue;
      const stamp = mostRecentTouch(cache);
      if (stamp < oldest) {
        oldest = stamp;
        victim = scope;
      }
    }
    if (victim === null) return;
    scopes.delete(victim);
    for (const key of [...entryListeners.keys()]) {
      if (key.startsWith(`${victim}${KEY_SEPARATOR}`)) entryListeners.delete(key);
    }
  }
}

function settlePost(scope: string, postId: string, entry: CacheEntry, post: PostItem): void {
  const signature = signatureOf(post);
  entry.fetchedAt = Date.now();
  entry.touchedAt = entry.fetchedAt;
  if (entry.snapshot.status === "ready" && entry.signature === signature) {
    // Same rendered content: keep the previous PostItem object and stay silent.
    return;
  }
  entry.snapshot = { status: "ready", post };
  entry.signature = signature;
  notify(scope, postId);
}

function settleError(scope: string, postId: string, entry: CacheEntry, err: unknown): void {
  entry.fetchedAt = Date.now();
  if (friendlyError(err).code === "NOT_FOUND") {
    // Definitive: the report is gone or no longer readable by this reader.
    entry.signature = null;
    if (entry.snapshot.status !== "unavailable") {
      entry.snapshot = { status: "unavailable" };
      notify(scope, postId);
    }
    return;
  }
  // Everything else is a wait, not a fact: a ready card keeps its content.
  if (entry.snapshot.status === "ready" || entry.snapshot.status === "unavailable") return;
  if (entry.snapshot.status !== "error") {
    entry.snapshot = { status: "error" };
    notify(scope, postId);
  }
}

function start(scope: string, postId: string, entry: CacheEntry): Promise<void> {
  const ticket = generationTicket;
  const request = ++entry.generation;
  entry.inFlight = true;
  return (async () => {
    try {
      const post = await fetchPost(postId);
      if (ticket !== generationTicket || request !== entry.generation) return;
      settlePost(scope, postId, entry, post);
    } catch (err) {
      if (ticket !== generationTicket || request !== entry.generation) return;
      settleError(scope, postId, entry, err);
    } finally {
      if (ticket === generationTicket && request === entry.generation) entry.inFlight = false;
    }
  })();
}

/** The current snapshot for (scope, postId). Never performs a request. */
export function readReportPreview(scope: string, postId: string): ReportPreviewSnapshot {
  const entry = scopes.get(scope)?.get(postId);
  if (!entry) return COLD;
  entry.touchedAt = Date.now();
  return entry.snapshot;
}

export interface EnsureReportPreviewOptions {
  /** Re-read even when the entry is settled, superseding any in-flight read. */
  force?: boolean;
  /** A focus/visibility revalidation: forced, but rate-limited per entry. */
  passive?: boolean;
}

/**
 * Read `postId` once per (scope, id). A settled entry is left alone unless
 * `force`/`passive` asks for a silent revalidation; an in-flight read is joined
 * instead of duplicated.
 */
export function ensureReportPreview(
  scope: string,
  postId: string,
  options: EnsureReportPreviewOptions = {},
): Promise<void> {
  const cache = scopeCache(scope);
  const now = Date.now();
  let entry = cache.get(postId);
  if (!entry) {
    entry = {
      snapshot: COLD,
      signature: null,
      fetchedAt: 0,
      touchedAt: now,
      generation: 0,
      inFlight: false,
      passiveAt: Number.NEGATIVE_INFINITY,
    };
    cache.set(postId, entry);
    trimScope(cache, scope);
  }
  entry.touchedAt = now;

  if (options.passive) {
    if (entry.inFlight) return Promise.resolve();
    if (now - entry.passiveAt < REPORT_PREVIEW_PASSIVE_GAP_MS) return Promise.resolve();
    entry.passiveAt = now;
    return start(scope, postId, entry);
  }
  if (options.force) return start(scope, postId, entry);
  if (entry.inFlight) return Promise.resolve();
  if (entry.snapshot.status !== "loading") return Promise.resolve();
  return start(scope, postId, entry);
}

/** Re-read only a failed entry, matching the comment card's Retry affordance. */
export function retryReportPreview(scope: string, postId: string): Promise<void> {
  const entry = scopes.get(scope)?.get(postId);
  if (!entry || entry.snapshot.status !== "error") return Promise.resolve();
  return start(scope, postId, entry);
}

/**
 * Conceal a ready card at once, before any read settles. Used for a realtime
 * DELETE, where the content is known to be gone: the reader must not keep
 * reading a title or a photo while the confirming read is in flight.
 */
export function concealReportPreview(scope: string, postId: string): void {
  const entry = scopes.get(scope)?.get(postId);
  if (!entry || entry.snapshot.status !== "ready") return;
  entry.snapshot = { status: "unavailable" };
  entry.signature = null;
  notify(scope, postId);
}

/**
 * Subscribe to changes of one entry, or of a whole scope when `postId` is null.
 * The shared ticker and the focus/visibility listeners exist only while at
 * least one subscription is alive.
 */
export function subscribeReportPreview(
  scope: string,
  postId: string | null,
  listener: Listener,
): () => void {
  const target = postId === null ? scopeListeners : entryListeners;
  const key = postId === null ? scope : entryKey(scope, postId);
  let set = target.get(key);
  if (!set) {
    set = new Set();
    target.set(key, set);
  }
  set.add(listener);
  startTicker();
  bindPassiveListeners();
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    set.delete(listener);
    if (set.size === 0) target.delete(key);
    if (totalSubscribers() === 0) {
      stopTicker();
      unbindPassiveListeners();
    }
  };
}

/** Test/teardown reset: drops every snapshot, listener and the shared ticker. */
export function clearReportPreviewCache(): void {
  generationTicket++;
  scopes.clear();
  entryListeners.clear();
  scopeListeners.clear();
  stopTicker();
  unbindPassiveListeners();
}

function revalidateLiveEntries(): void {
  for (const [scope, cache] of scopes) {
    for (const [postId, entry] of cache) {
      if (entry.inFlight) continue;
      if (!entryIsLive(scope, postId)) continue;
      void ensureReportPreview(scope, postId, { passive: true });
    }
  }
}

function onPassiveSignal(): void {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
  revalidateLiveEntries();
}

function bindPassiveListeners(): void {
  if (passiveBound || typeof window === "undefined") return;
  passiveBound = true;
  window.addEventListener("focus", onPassiveSignal);
  document.addEventListener("visibilitychange", onPassiveSignal);
}

function unbindPassiveListeners(): void {
  if (!passiveBound || typeof window === "undefined") return;
  passiveBound = false;
  window.removeEventListener("focus", onPassiveSignal);
  document.removeEventListener("visibilitychange", onPassiveSignal);
}

function startTicker(): void {
  if (ticker !== null) return;
  ticker = setInterval(() => {
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const now = Date.now();
    for (const [scope, cache] of scopes) {
      for (const [postId, entry] of cache) {
        if (entry.inFlight) continue;
        if (now - entry.fetchedAt < REPORT_PREVIEW_STALE_MS) continue;
        if (!entryIsLive(scope, postId)) continue;
        void start(scope, postId, entry);
      }
    }
  }, REPORT_PREVIEW_TICK_MS);
}

function stopTicker(): void {
  if (ticker === null) return;
  clearInterval(ticker);
  ticker = null;
}
