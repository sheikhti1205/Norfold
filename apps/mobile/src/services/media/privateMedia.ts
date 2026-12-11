import { useEffect, useState } from "react";
import { getSupabase } from "../supabaseClient";

/**
 * Private report media addresses.
 *
 * P11 made report photos non-public: the object lives in the private
 * `norfold-report-media` bucket and Storage signs it only for a caller who can
 * read the owning report at that moment. The check happens at signing time: a
 * URL already issued keeps working until it expires, so a visibility change,
 * block or delete does not withdraw it early. Ten minutes is the outside bound.
 * New rows therefore carry a Storage *key* (for example `<uid>/<uuid>.jpg`)
 * where older rows carried a permanent public URL, and the UI resolves a
 * short-lived signed URL here.
 *
 * One cache, one in-flight promise per key: a feed page resolves every photo
 * once, and every consumer (card, carousel, viewer) reuses the same URL until
 * shortly before it expires.
 */

export const PRIVATE_MEDIA_BUCKET = "norfold-report-media";

/** Supabase Storage's maximum is one week. Ten minutes bounds how long an
 * already-issued link outlives a visibility change, and it covers a page view. */
const SIGNED_URL_TTL_SECONDS = 10 * 60;
/** Re-sign this long before the URL expires; never serve a stale one. */
const REFRESH_MARGIN_MS = 2 * 60 * 1000;

interface CachedMediaUrl {
  url: string;
  expiresAt: number;
}

const cache = new Map<string, CachedMediaUrl>();
const inFlight = new Map<string, Promise<string | null>>();
/**
 * Keys waiting for the next signing request.
 *
 * A feed page mounts all of its photos in one commit, and signing each key on
 * its own turned one page into one Storage round trip per photo — seven of them
 * on a measured Home navigation, around 1.2 s each on a phone network. Storage
 * signs a list in a single request, so every key that arrives inside one short
 * window rides the same call.
 */
interface PendingSignature {
  owner: string;
  generation: number;
  resolve: (url: string | null) => void;
}
const pending = new Map<string, PendingSignature>();
/** Long enough to collect one page's mounts, short enough to stay invisible. */
const SIGN_BATCH_WINDOW_MS = 20;
let flushHandle: ReturnType<typeof setTimeout> | null = null;
let account: string | undefined;
let authGeneration = 0;
let listening = false;

function scheduleFlush() {
  if (flushHandle !== null) return;
  flushHandle = setTimeout(() => {
    flushHandle = null;
    void flushPending();
  }, SIGN_BATCH_WINDOW_MS);
}

/** Settle every waiting key, then drop them so a later mount signs afresh. */
function abandonPending() {
  if (flushHandle !== null) {
    clearTimeout(flushHandle);
    flushHandle = null;
  }
  const waiting = [...pending.values()];
  pending.clear();
  for (const entry of waiting) entry.resolve(null);
}

async function flushPending() {
  if (pending.size === 0) return;
  const batch = new Map(pending);
  pending.clear();
  const keys = [...batch.keys()];
  try {
    const sdk = getSupabase();
    const bucket = sdk.storage.from(PRIVATE_MEDIA_BUCKET);
    const urls = new Map<string, string>();
    const single = keys.length === 1 ? keys[0] : undefined;
    if (single !== undefined) {
      const { data, error } = await bucket.createSignedUrl(single, SIGNED_URL_TTL_SECONDS);
      if (!error && data?.signedUrl) urls.set(single, data.signedUrl);
    } else if (typeof bucket.createSignedUrls === "function") {
      const { data, error } = await bucket.createSignedUrls(keys, SIGNED_URL_TTL_SECONDS);
      if (!error && data) {
        for (const item of data) {
          if (!item.error && item.path && item.signedUrl) urls.set(item.path, item.signedUrl);
        }
      }
    } else {
      // A client without the list call still settles every key, one request
      // each, rather than failing the whole page.
      await Promise.all(keys.map(async (key) => {
        const { data, error } = await bucket.createSignedUrl(key, SIGNED_URL_TTL_SECONDS);
        if (!error && data?.signedUrl) urls.set(key, data.signedUrl);
      }));
    }
    // Signing checks the caller's read authority at request time; the account
    // can still have changed while the request was out, and a URL signed for
    // one account must never be painted for another.
    const after = (await sdk.auth.getSession()).data.session?.user.id;
    for (const [key, entry] of batch) {
      const url = urls.get(key);
      if (!url || entry.owner !== after || entry.generation !== authGeneration) {
        entry.resolve(null);
        continue;
      }
      cache.set(key, {
        url,
        expiresAt: Date.now() + SIGNED_URL_TTL_SECONDS * 1000 - REFRESH_MARGIN_MS,
      });
      entry.resolve(url);
    }
  } catch {
    for (const entry of batch.values()) entry.resolve(null);
  }
}

function observeAuth() {
  if (listening) return;
  listening = true;
  getSupabase().auth.onAuthStateChange((_event, session) => {
    const next = session?.user.id;
    if (next !== account) {
      account = next;
      authGeneration += 1;
      cache.clear();
      inFlight.clear();
      abandonPending();
    }
  });
}

/** Stable new addresses and legacy public addresses in the now-private bucket. */
export function privateCommentMediaKey(value?: string | null): string | undefined {
  const match = /^https:\/\/[a-zA-Z0-9-]+\.supabase\.co\/storage\/v1\/object\/(?:public|authenticated)\/norfold-comment-media\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)$/.exec(value ?? "");
  return match?.[1] && !match[1].includes("..") ? match[1] : undefined;
}

/** A report-media key is exactly what the staging RPC derives: `<uid>/<file>`. */
const PRIVATE_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[^/]+$/i;

/**
 * True when the value is a private Storage key rather than a ready-to-use URL.
 *
 * Legacy rows keep absolute `https://` URLs, provider GIFs are `https://`, local
 * previews are `blob:`, fixtures use their own scheme, and an older row may
 * still hold a root-relative path — all of those are returned unchanged. Only
 * the exact `<uuid>/<file>` shape the server derives is signed, so an app-local
 * path can never be mistaken for a bucket object.
 */
export function isPrivateMediaKey(value: string | null | undefined): value is string {
  return typeof value === "string" && (PRIVATE_KEY_RE.test(value) || !!privateCommentMediaKey(value));
}

/** Synchronous cache read: a URL only when one is already fresh. */
export function peekMediaUrl(value?: string | null): string | undefined {
  if (!value) return undefined;
  // Never share comment authority through the process-wide report cache.
  if (privateCommentMediaKey(value)) return undefined;
  if (!isPrivateMediaKey(value)) return value;
  const hit = cache.get(value);
  return hit && hit.expiresAt > Date.now() ? hit.url : undefined;
}

async function signOne(key: string, owner: string, generation: number): Promise<string | null> {
  const shared = inFlight.get(key);
  if (shared) return shared;
  const task = new Promise<string | null>((resolve) => {
    pending.set(key, { owner, generation, resolve });
    scheduleFlush();
  });
  inFlight.set(key, task);
  void task.then(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  return task;
}

/** Resolve a stored address to something an `<img>` can load. */
export async function resolveMediaUrl(value?: string | null): Promise<string | undefined> {
  if (!value) return undefined;
  const commentKey = privateCommentMediaKey(value);
  if (commentKey) {
    try {
      const sdk = getSupabase();
      const before = (await sdk.auth.getSession()).data.session?.user.id;
      if (!before) return undefined;
      const { data, error } = await sdk.storage.from("norfold-comment-media").createSignedUrl(commentKey, 60);
      const after = (await sdk.auth.getSession()).data.session?.user.id;
      return !error && before === after ? data?.signedUrl : undefined;
    } catch { return undefined; }
  }
  if (!isPrivateMediaKey(value)) return value;
  observeAuth();
  const generation = authGeneration;
  const owner = (await getSupabase().auth.getSession()).data.session?.user.id;
  // A sibling adopting this same owner bumps the generation; only a change
  // that leaves the owner we read disagreeing with the module's account means
  // the session moved under us and the read may be stale.
  if (!owner || (generation !== authGeneration && owner !== account)) return undefined;
  if (owner !== account) {
    account = owner;
    authGeneration += 1;
    cache.clear();
    inFlight.clear();
    abandonPending();
  }
  // A fresh cached URL is the answer: re-signing per consumer would turn one
  // page of photos into one Storage round trip each.
  const cached = peekMediaUrl(value);
  if (cached) return cached;
  return (await signOne(value, owner, authGeneration)) ?? undefined;
}

/**
 * React view of {@link resolveMediaUrl}.
 *
 * A non-key value is returned during the very first render (no extra commit and
 * no loading flicker for legacy rows or a cover that arrives with its row); an
 * already-cached key is returned the same way. Only a key that has never been
 * signed costs one extra render, and it falls back to the raw key when signing
 * fails, so the element's own error state (and the existing "Photo
 * unavailable" surface) still runs instead of shimmering forever.
 */
export function useMediaUrl(value?: string | null): string | undefined {
  // Remembers WHICH key was signed: a resolved URL must never be painted for a
  // later, different value (a report card re-used for another report).
  const [signed, setSigned] = useState<{ key: string; url: string | undefined } | null>(null);

  useEffect(() => {
    if (!value || !isPrivateMediaKey(value)) return;
    const key = value;
    let live = true;
    let generation = 0;
    const comment = !!privateCommentMediaKey(key);
    const refresh = () => {
      const current = ++generation;
      void resolveMediaUrl(key).then((url) => {
        if (live && current === generation) setSigned({ key, url: url ?? (comment ? undefined : key) });
      });
    };
    refresh();
    const timer = window.setInterval(refresh, comment ? 45_000 : REFRESH_MARGIN_MS);
    const subscription = getSupabase().auth.onAuthStateChange(() => {
      ++generation;
      setSigned(null);
      // Do not make SDK calls inside its synchronous auth callback lock.
      queueMicrotask(() => { if (live) refresh(); });
    }).data.subscription;
    return () => {
      live = false;
      ++generation;
      window.clearInterval(timer);
      subscription?.unsubscribe();
    };
  }, [value]);

  if (!value) return undefined;
  if (!isPrivateMediaKey(value)) return value;
  return peekMediaUrl(value) ?? (signed?.key === value ? signed.url : undefined);
}
