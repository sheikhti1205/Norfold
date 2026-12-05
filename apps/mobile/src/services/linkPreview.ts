import { PUBLIC_ORIGIN } from "../brand";
import { getSupabase } from "./supabaseClient";
import {
  PREVIEW_NEGATIVE_TTL_MS,
  PREVIEW_POSITIVE_TTL_MS,
  PREVIEW_THROTTLED_TTL_MS,
  clearDurablePreviewCache,
  clearMemoryPreviewCache,
  readDurablePreview,
  readMemoryPreview,
  storePreview,
  writeMemoryPreview,
} from "./linkPreviewCache";

/**
 * Automatic server metadata for ordinary chat links, beyond the fixed YouTube
 * provider and Norfold report cards.
 *
 * A chat link fetches its preview automatically when it becomes visible. The
 * app itself never contacts the linked site: it POSTs the normalized address to
 * the Norfold metadata service, which performs the bounded server-side fetch.
 * The URL therefore never appears in a GET query and this module never logs it.
 *
 * The contract is frozen for this client:
 *   POST https://findbackapp.social/api/link-preview
 *   content-type: text/plain;charset=UTF-8
 *   {"url":"<normalized https url>","token":"<current Supabase access token>"}
 *   -> 200 {"url":"<the same url>","resolvedUrl"?:string,"kind"?:string,
 *           "title"?:string|null,"description"?:string|null,
 *           "siteName"?:string|null,"imageUrl"?:string|null,
 *           "imageDataUrl"?:string|null,"imageWidth"?:number|null,
 *           "imageHeight"?:number|null,"iconUrl"?:string|null,
 *           "iconDataUrl"?:string|null,"fileName"?:string|null,
 *           "byteSize"?:number|null,"contentType"?:string|null}
 *
 * `text/plain;charset=UTF-8` is a CORS-safelisted content type, so the request
 * is a simple request and no preflight is sent. The managed function's OPTIONS
 * is answered by the platform without `Access-Control-Allow-*`; a preflighted
 * call therefore fails on the phone. This single body-token form is used on
 * every platform, including web, so there is one code path and no preflight
 * anywhere. The token must never travel in a header and is never logged.
 *
 * `resolvedUrl` is the destination the service actually read (for example a
 * `pin.it/...` short link and its Pinterest pin), while `url` stays the address
 * the caller asked about. `imageDataUrl`/`iconDataUrl` are bounded raster data
 * URLs; `imageUrl`/`iconUrl` are the service's source addresses.
 *
 * A payload is usable when its `kind` is present and not `"unknown"` and it
 * carries at least one content field. A null title is normal: the service
 * returns null for pages whose metadata it could not fully read, and the card
 * can still show the description, site, file name or picture. Only a payload
 * with no content at all is treated as unavailable.
 *
 * The token travels in the JSON body, not `Authorization`: Azure Static Web
 * Apps overwrites the caller's Authorization header when it proxies to managed
 * Functions, and the body is the preflight-free path.
 *
 * A non-2xx answer, a timeout and an abort all fall back to the same honest
 * result: no metadata. The caller still has the original safe link.
 */

export const LINK_PREVIEW_ENDPOINT = `${PUBLIC_ORIGIN}/api/link-preview`;
export const LINK_PREVIEW_MAX_URL_LENGTH = 2048;
export const LINK_PREVIEW_TIMEOUT_MS = 8_000;

/** At most this many flights touch the service at once. */
export const LINK_PREVIEW_MAX_IN_FLIGHT = 2;
/** Request starts are spaced so a long thread cannot burst the 5-token bucket. */
export const LINK_PREVIEW_MIN_START_GAP_MS = 300;
/** A 429 is retried at most this many times (five attempts in total). */
export const LINK_PREVIEW_MAX_RETRIES = 4;
/** A hostile `Retry-After` can never make one wait longer than this. */
export const LINK_PREVIEW_MAX_RETRY_WAIT_MS = 10_000;
/** The whole 429 chain is bounded to roughly this long, retries included. */
export const LINK_PREVIEW_MAX_TOTAL_MS = 45_000;
/** The `busy` concurrency refusal asks the caller to wait one second. */
export const LINK_PREVIEW_BUSY_WAIT_MS = 1_000;

const TITLE_MAX_LENGTH = 300;
const DESCRIPTION_MAX_LENGTH = 600;
const SITE_NAME_MAX_LENGTH = 80;
const FILE_NAME_MAX_LENGTH = 300;
const CONTENT_TYPE_MAX_LENGTH = 120;
/** Bounded data image; roughly 256 KiB of decoded bytes plus the header. */
const IMAGE_DATA_URL_MAX_LENGTH = 350_000;
/** The footer logo: at most 4096 base64 characters, matching the service cap. */
const ICON_DATA_URL_MAX_LENGTH = 4096;
const IMAGE_DIMENSION_MAX = 4096;
const RETRY_JITTER_MS = 250;

export type LinkPreviewKind =
  | "article"
  | "video"
  | "image"
  | "audio"
  | "file"
  | "profile"
  | "unknown";

const LINK_PREVIEW_KINDS: ReadonlySet<string> = new Set<LinkPreviewKind>([
  "article", "video", "image", "audio", "file", "profile", "unknown",
]);

export interface LinkPreview {
  /** Exactly the normalized request URL the service echoed back. */
  url: string;
  /** The destination the service resolved, when it differs from `url`. */
  resolvedUrl?: string | null;
  kind?: LinkPreviewKind;
  /** Null is the contract's honest "no title"; other fields may still exist. */
  title: string | null;
  description?: string | null;
  siteName?: string | null;
  /** Remote source address; the card may prefer the bounded `imageDataUrl`. */
  imageUrl?: string | null;
  imageDataUrl?: string | null;
  /**
   * Declared or measured pixel size, present only as a complete pair. A null
   * reading is normalized to "absent" rather than exposed, so a consumer can use
   * the number directly and never has to treat a known-unknown dimension as a
   * value.
   */
  imageWidth?: number;
  imageHeight?: number;
  iconUrl?: string | null;
  /** 16x16 footer logo; never used as the picture slot. */
  iconDataUrl?: string | null;
  fileName?: string | null;
  byteSize?: number | null;
  contentType?: string | null;
}

export interface FetchLinkPreviewOptions {
  /** Consumer cancellation. One consumer never cancels another's request. */
  signal?: AbortSignal;
  /** Rechecked when a network slot opens, so scrolling can reorder queued work. */
  isVisible?: () => boolean;
  /**
   * Explicit refresh: ignore both cache layers, still join a flight. The chat
   * card has no retry control; this survives for a caller-driven refresh.
   */
  force?: boolean;
}

interface InFlightRequest {
  key: string;
  generation: number;
  controller: AbortController;
  consumers: Set<() => boolean>;
  promise: Promise<LinkPreview | null>;
}

/**
 * The wire outcome, not just the preview. A 429 must be cached briefly and must
 * not be mistaken for the service's genuine "this URL has no metadata" answer.
 */
interface PreviewOutcome {
  preview: LinkPreview | null;
  /** The last answer was a bucket refusal, not a missing preview. */
  throttled: boolean;
}

type AuthSdk = ReturnType<typeof getSupabase>;

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home", ".lan", ".intranet", ".corp"];

const inFlight = new Map<string, InFlightRequest>();

let listening = false;
let accountOwner: string | null = null;
let authGeneration = 0;

/**
 * Observe the canonical SDK only. It never signs anyone in or out and never
 * becomes a second auth owner; it fences cached and pending metadata when the
 * SDK account changes or signs out.
 *
 * The first identity seen after a reload is adopted without clearing: that
 * identity is what the durable cache was written for. Only a later change, or
 * an explicit sign-out, fences the cache.
 */
function observeAuth(): void {
  if (listening) return;
  try {
    getSupabase().auth.onAuthStateChange((event, session) => {
      const next = session?.user.id ?? null;
      if (event === "SIGNED_OUT") {
        // A SIGNED_OUT event always fences, even when the next identity is the
        // same account: the prior session's pending work must not fill the cache.
        accountOwner = next;
        authGeneration += 1;
        clearPreviewState();
        return;
      }
      if (next === accountOwner) return;
      const initial = accountOwner === null;
      accountOwner = next;
      authGeneration += 1;
      if (!initial) clearPreviewState();
    });
    listening = true;
  } catch {
    // Unconfigured SDK: requests re-read the session and fail closed instead.
  }
}

function clearPreviewState(): void {
  for (const request of inFlight.values()) request.controller.abort();
  inFlight.clear();
  resetStartScheduler();
  clearMemoryPreviewCache();
  // The durable wipe is queued; subsequent reads queue behind it. A different
  // account also has a different key, so isolation does not depend on the wipe.
  void clearDurablePreviewCache().catch(() => undefined);
}

function adoptOwner(accountId: string): number {
  if (accountId !== accountOwner) {
    const initial = accountOwner === null;
    accountOwner = accountId;
    authGeneration += 1;
    if (!initial) clearPreviewState();
  }
  return authGeneration;
}

function readSdk(): AuthSdk | null {
  try {
    return getSupabase();
  } catch {
    return null;
  }
}

async function readSession(sdk: AuthSdk): Promise<{ id: string; token: string } | null> {
  try {
    const { data, error } = await sdk.auth.getSession();
    const session = data.session;
    const id = session?.user.id;
    const token = session?.access_token?.trim();
    return !error && id && token ? { id, token } : null;
  } catch {
    return null;
  }
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : Number.NaN));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return false;
  const first = octets[0]!;
  const second = octets[1]!;
  return first === 0
    || first === 10
    || first === 127
    || first >= 224
    || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168)
    || (first === 100 && second >= 64 && second <= 127)
    || (first === 192 && second === 0)
    || (first === 198 && (second === 18 || second === 19));
}

function isPrivateIpv6(host: string): boolean {
  const raw = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!raw.includes(":")) return false;
  const value = raw.toLowerCase();
  if (value === "::" || value === "::1") return true;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (mapped) return isPrivateIpv4(mapped[1]!);
  return value.startsWith("fc") || value.startsWith("fd")
    || value.startsWith("fe8") || value.startsWith("fe9")
    || value.startsWith("fea") || value.startsWith("feb");
}

/** Obvious internal names are rejected here; the service stays authoritative. */
function isBlockedHost(host: string): boolean {
  const name = host.toLowerCase();
  if (name === "localhost" || name.endsWith(".localhost")) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;
  // A bare single label has no public DNS suffix; it is an intranet name.
  if (!name.includes(".") && !name.includes(":")) return true;
  return isPrivateIpv4(name) || isPrivateIpv6(name);
}

function hasControlOrSpace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * The original safe destination, preserved for the anchor. HTTP is not upgraded:
 * a server that accepts HTTPS only must not receive an automatic request for a
 * pasted HTTP address, and the reader keeps the link they were given.
 */
export function safeLinkHref(href: string): string | null {
  if (typeof href !== "string") return null;
  const candidate = href.trim();
  if (candidate === "" || candidate.length > LINK_PREVIEW_MAX_URL_LENGTH) return null;
  if (hasControlOrSpace(candidate)) return null;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    if (url.hostname === "" || isBlockedHost(url.hostname)) return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * What may be sent to the service: HTTPS on the default port, no credentials,
 * no fragment, query preserved. `null` means no request at all.
 */
export function normalizePreviewUrl(href: string): string | null {
  const safe = safeLinkHref(href);
  if (!safe) return null;
  try {
    const url = new URL(safe);
    if (url.protocol !== "https:") return null;
    // WHATWG already drops `:443`; any remaining port is a different service.
    if (url.port !== "") return null;
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

export function isPreviewableLink(href: string): boolean {
  return normalizePreviewUrl(href) !== null;
}

/**
 * The synchronous one-frame answer for a card that kept its address across a
 * remount. The account is the one already adopted by this session; when no
 * account has been adopted yet there is nothing to peek at and the async path
 * takes over. This never triggers a request and never touches storage.
 */
export function readCachedLinkPreview(href: string): LinkPreview | null {
  const target = normalizePreviewUrl(href);
  if (!target || accountOwner === null) return null;
  return readMemoryPreview(accountOwner, target, Date.now())?.preview ?? null;
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s+/g, " ").trim();
  if (text === "" || text.length > maxLength) return null;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return text;
}

function optionalText(value: unknown, maxLength: number): string | undefined {
  return cleanText(value, maxLength) ?? undefined;
}

/**
 * Strict data URL only: no remote image URL, no SVG, no HTML, no markup.
 * Exported so the view can re-apply the same rule before it touches `src`; a
 * second layer matters because the type alone cannot stop a future caller from
 * passing an unvalidated string through.
 */
const DATA_IMAGE_PATTERN = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export function isAllowedPreviewImage(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= IMAGE_DATA_URL_MAX_LENGTH
    && DATA_IMAGE_PATTERN.test(value);
}

function cleanImage(value: unknown): string | undefined {
  return isAllowedPreviewImage(value) ? value : undefined;
}

/**
 * The footer logo travels as a data URL too, and it is raster-only as well.
 * `image/x-icon` is an ICO container of raster entries; it is accepted for the
 * 16x16 logo and never for the picture slot. The 4 KiB cap is the whole point:
 * an oversized logo is dropped, not shrunk on the client.
 */
const DATA_ICON_PATTERN = /^data:image\/(?:jpeg|png|webp|x-icon|vnd\.microsoft\.icon);base64,[A-Za-z0-9+/]+={0,2}$/;

export function isAllowedPreviewIcon(value: unknown): value is string {
  return typeof value === "string"
    && value.length <= ICON_DATA_URL_MAX_LENGTH
    && DATA_ICON_PATTERN.test(value);
}

function cleanIcon(value: unknown): string | undefined {
  return isAllowedPreviewIcon(value) ? value : undefined;
}

function cleanDimension(value: unknown): number | undefined {
  return Number.isInteger(value) && (value as number) > 0 && (value as number) <= IMAGE_DIMENSION_MAX
    ? (value as number)
    : undefined;
}

function cleanByteSize(value: unknown): number | undefined {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 0
    && value <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

function cleanContentType(value: unknown): string | undefined {
  const text = cleanText(value, CONTENT_TYPE_MAX_LENGTH);
  if (text === null) return undefined;
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(text) ? text : undefined;
}

/** A remote source address, https only; the card only ever gets validated data. */
function cleanRemoteUrl(value: unknown): string | undefined {
  const safe = safeLinkHref(typeof value === "string" ? value : "");
  if (!safe) return undefined;
  try {
    return new URL(safe).protocol === "https:" ? safe : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Validate the service answer as data. React escapes every string; nothing here
 * is ever treated as markup, and the service-returned URL is never used for
 * navigation. A null title is allowed when another content field is present.
 */
function parsePreviewPayload(payload: unknown, target: string): LinkPreview | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if (record.url !== target) return null;

  const rawKind = typeof record.kind === "string" ? record.kind : undefined;
  if (rawKind === "unknown") return null;
  const kind = rawKind && LINK_PREVIEW_KINDS.has(rawKind) ? (rawKind as LinkPreviewKind) : undefined;

  const title = cleanText(record.title, TITLE_MAX_LENGTH);
  const description = optionalText(record.description, DESCRIPTION_MAX_LENGTH);
  const siteName = optionalText(record.siteName, SITE_NAME_MAX_LENGTH);
  const fileName = optionalText(record.fileName, FILE_NAME_MAX_LENGTH);
  const imageUrl = cleanRemoteUrl(record.imageUrl);
  const imageDataUrl = cleanImage(record.imageDataUrl);
  const resolvedUrl = cleanRemoteUrl(record.resolvedUrl);

  // A payload is usable when it carries at least one real content field. This
  // is the fix for the HTTP 200 with `title:null` answers that used to reject
  // the whole preview and leave a bare host chip.
  const usable = title !== null
    || description !== undefined
    || siteName !== undefined
    || fileName !== undefined
    || imageUrl !== undefined
    || imageDataUrl !== undefined;
  if (!usable) return null;

  const preview: LinkPreview = { url: target, title };
  if (kind) preview.kind = kind;
  if (resolvedUrl) preview.resolvedUrl = resolvedUrl;
  if (description !== undefined) preview.description = description;
  if (siteName !== undefined) preview.siteName = siteName;
  if (imageUrl !== undefined) preview.imageUrl = imageUrl;
  if (imageDataUrl !== undefined) preview.imageDataUrl = imageDataUrl;
  if (fileName !== undefined) preview.fileName = fileName;

  // Only a complete, in-budget pair is usable as an aspect ratio.
  const imageWidth = cleanDimension(record.imageWidth);
  const imageHeight = cleanDimension(record.imageHeight);
  if (imageWidth !== undefined && imageHeight !== undefined) {
    preview.imageWidth = imageWidth;
    preview.imageHeight = imageHeight;
  }

  const iconUrl = cleanRemoteUrl(record.iconUrl);
  if (iconUrl !== undefined) preview.iconUrl = iconUrl;
  const iconDataUrl = cleanIcon(record.iconDataUrl);
  if (iconDataUrl !== undefined) preview.iconDataUrl = iconDataUrl;

  const byteSize = cleanByteSize(record.byteSize);
  if (byteSize !== undefined) preview.byteSize = byteSize;
  const contentType = cleanContentType(record.contentType);
  if (contentType !== undefined) preview.contentType = contentType;

  return preview;
}

/* ------------------------------------------------------------------------- */
/* Request pacing                                                            */
/* ------------------------------------------------------------------------- */

const startQueue: Array<{ resolve: (granted: boolean) => void; request: InFlightRequest }> = [];
let activeFlights = 0;
let lastStartAt = 0;
let startTimer: ReturnType<typeof setTimeout> | null = null;
/** Bumped on an account fence so a pre-fence flight cannot release a new slot. */
let pacingGeneration = 0;

function pumpStartQueue(): void {
  if (startTimer !== null) return;
  if (startQueue.length === 0) return;
  if (activeFlights >= LINK_PREVIEW_MAX_IN_FLIGHT) return;
  const now = Date.now();
  const wait = Math.max(0, lastStartAt + LINK_PREVIEW_MIN_START_GAP_MS - now);
  if (wait > 0) {
    startTimer = setTimeout(() => {
      startTimer = null;
      pumpStartQueue();
    }, wait);
    return;
  }
  const visible = startQueue.findIndex(({ request }) => {
    for (const isVisible of request.consumers) {
      if (isVisible()) return true;
    }
    return false;
  });
  const [next] = startQueue.splice(Math.max(0, visible), 1);
  if (!next) return;
  activeFlights += 1;
  lastStartAt = Date.now();
  next.resolve(true);
  pumpStartQueue();
}

/**
 * Resolves `false` when an account fence cancelled the wait: the request was
 * never granted a slot, so its `finally` must not release someone else's.
 */
function acquireStartSlot(request: InFlightRequest): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    startQueue.push({ resolve, request });
    pumpStartQueue();
  });
}

function releaseStartSlot(): void {
  activeFlights = Math.max(0, activeFlights - 1);
  pumpStartQueue();
}

/** An account fence resets pacing; the old waiters are aborted by the fence. */
function resetStartScheduler(): void {
  if (startTimer !== null) {
    clearTimeout(startTimer);
    startTimer = null;
  }
  activeFlights = 0;
  lastStartAt = 0;
  pacingGeneration += 1;
  const waiting = startQueue.splice(0, startQueue.length);
  for (const { resolve } of waiting) resolve(false);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (timer !== null) clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function readResponseText(response: Response): Promise<string | null> {
  try {
    return await response.text();
  } catch {
    return null;
  }
}

/** `Retry-After` is in seconds; `busy` is the concurrency refusal. */
function retryDelayMs(response: Response, body: string | null): number {
  const jitter = Math.floor(Math.random() * RETRY_JITTER_MS);
  if (body !== null) {
    try {
      const parsed = JSON.parse(body) as { error?: unknown };
      if (parsed && parsed.error === "busy") return LINK_PREVIEW_BUSY_WAIT_MS + jitter;
    } catch {
      // Not JSON; fall through to the header.
    }
  }
  let seconds: number | null = null;
  try {
    const raw = response.headers?.get?.("retry-after") ?? null;
    if (raw !== null) {
      const value = Number(raw.trim());
      if (Number.isFinite(value) && value >= 0) seconds = value;
    }
  } catch {
    seconds = null;
  }
  const wait = seconds === null ? LINK_PREVIEW_BUSY_WAIT_MS : seconds * 1000;
  // Jitter spreads retries, but one wait can never exceed the hard per-wait cap.
  return Math.min(
    Math.max(wait, LINK_PREVIEW_MIN_START_GAP_MS) + jitter,
    LINK_PREVIEW_MAX_RETRY_WAIT_MS,
  );
}

/**
 * One attempt's transfer budget, then the server-driven backoff outside it.
 *
 * The 8 s timer covers only a single attempt's transfer (request, headers and
 * body). A `Retry-After` wait is the server asking us to pause, not a transfer
 * that hung, so it must not be charged against that attempt's timer — otherwise
 * a 6 s bucket refill plus the retry transfer aborts at 8 s even though a token
 * became available. The chain is bounded separately: at most
 * `LINK_PREVIEW_MAX_RETRIES` retries, a single wait capped at
 * `LINK_PREVIEW_MAX_RETRY_WAIT_MS`, and the whole chain at
 * `LINK_PREVIEW_MAX_TOTAL_MS`.
 */
async function requestPreview(
  target: string,
  token: string,
  signal: AbortSignal,
): Promise<PreviewOutcome> {
  const deadline = Date.now() + LINK_PREVIEW_MAX_TOTAL_MS;
  let retries = 0;
  while (!signal.aborted) {
    // The chain ceiling is hard: no attempt may start or run past it, so a
    // hostile `Retry-After` can never pin the request beyond ~45 s in total.
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { preview: null, throttled: retries > 0 };

    const attempt = new AbortController();
    const forwardAbort = () => attempt.abort();
    signal.addEventListener("abort", forwardAbort, { once: true });
    let timedOut = false;
    const transferTimer = setTimeout(() => {
      timedOut = true;
      attempt.abort();
    }, Math.min(LINK_PREVIEW_TIMEOUT_MS, remaining));

    let throttledResponse: Response | null = null;
    let throttledBody: string | null = null;
    try {
      const response = await fetch(LINK_PREVIEW_ENDPOINT, {
        method: "POST",
        // CORS-safelisted, so no preflight; no custom headers.
        headers: { "content-type": "text/plain;charset=UTF-8" },
        body: JSON.stringify({ url: target, token }),
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        // A redirect could hand the token and the pasted address to a different
        // origin. The endpoint is the final HTTPS address; a redirect is a
        // failure, not something to follow.
        redirect: "error",
        signal: attempt.signal,
      });

      if (response.status === 429) {
        throttledResponse = response;
        throttledBody = await readResponseText(response);
      } else if (!response.ok) {
        // 4xx/5xx, an unsafe redirect and an offline error are all the same
        // consumer outcome: the host-only link stays, with no retry loop.
        return { preview: null, throttled: false };
      } else {
        // The whole answer is one bounded metadata object plus an optional 350k
        // data image; anything larger is not a response this client accepts.
        const raw = await readResponseText(response);
        if (raw === null || raw.length > IMAGE_DATA_URL_MAX_LENGTH + 8_000) {
          return { preview: null, throttled: false };
        }
        let payload: unknown;
        try {
          payload = JSON.parse(raw) as unknown;
        } catch {
          return { preview: null, throttled: false };
        }
        return { preview: parsePreviewPayload(payload, target), throttled: false };
      }
    } catch {
      // Offline, a DNS/TLS failure, an unsafe redirect or this attempt's timeout.
      return { preview: null, throttled: false };
    } finally {
      clearTimeout(transferTimer);
      signal.removeEventListener("abort", forwardAbort);
    }

    // Only a 429 reaches here; the transfer timer is already cleared.
    if (timedOut || !throttledResponse) return { preview: null, throttled: false };
    const delay = retryDelayMs(throttledResponse, throttledBody);
    // Stop at the retry ceiling or before a wait that would pass the deadline.
    if (retries >= LINK_PREVIEW_MAX_RETRIES || Date.now() + delay >= deadline) {
      return { preview: null, throttled: true };
    }
    retries += 1;
    await sleep(delay, signal);
  }
  return { preview: null, throttled: false };
}

/**
 * One shared flight per account+URL. A consumer's abort only removes that
 * consumer; the request is aborted when the last one leaves. Cache fill is
 * fenced by the account and generation captured when the request started.
 */
function consume(request: InFlightRequest, { signal, isVisible }: FetchLinkPreviewOptions): Promise<LinkPreview | null> {
  if (signal?.aborted) return Promise.resolve(null);
  const consumerIsVisible = () => {
    try {
      return isVisible?.() ?? true;
    } catch {
      return false;
    }
  };
  request.consumers.add(consumerIsVisible);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: LinkPreview | null) => {
      if (settled) return;
      settled = true;
      request.consumers.delete(consumerIsVisible);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      if (settled) return;
      finish(null);
      if (request.consumers.size === 0) {
        if (inFlight.get(request.key) === request) inFlight.delete(request.key);
        request.controller.abort();
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    request.promise.then(finish, () => finish(null));
  });
}

async function startRequest(
  sdk: AuthSdk,
  owner: string,
  token: string,
  generation: number,
  target: string,
  options: FetchLinkPreviewOptions,
): Promise<LinkPreview | null> {
  const key = `${owner}\u0000${target}`;
  const controller = new AbortController();
  const request: InFlightRequest = {
    key,
    generation,
    controller,
    consumers: new Set(),
    promise: Promise.resolve(null),
  };
  inFlight.set(key, request);

  request.promise = Promise.resolve().then(async () => {
    let acquired = false;
    const acquiredGeneration = pacingGeneration;
    try {
      if (controller.signal.aborted) return null;
      acquired = await acquireStartSlot(request);
      // An account fence cancelled the wait; never release a slot we did not get.
      if (!acquired) return null;
      // Every consumer may have left while this flight waited for a slot.
      if (controller.signal.aborted) return null;

      const outcome = await requestPreview(target, token, controller.signal);
      // A request cancelled because its last consumer left is not a provider
      // failure and must not seed the negative cache.
      if (controller.signal.aborted) return null;
      const finished = await readSession(sdk);
      if (!finished || finished.id !== owner || generation !== authGeneration) return null;
      const ttl = outcome.preview
        ? PREVIEW_POSITIVE_TTL_MS
        : outcome.throttled
          // A bucket refusal is not "this URL has no metadata"; make the retry
          // cheap on a later mount instead of poisoning the ten-minute negative.
          ? PREVIEW_THROTTLED_TTL_MS
          : PREVIEW_NEGATIVE_TTL_MS;
      const expiresAt = Date.now() + ttl;
      await storePreview(owner, target, outcome.preview, expiresAt);
      return outcome.preview;
    } catch {
      return null;
    } finally {
      if (acquired && pacingGeneration === acquiredGeneration) releaseStartSlot();
      // A late finish from an older request must never delete the current flight
      // for the same key (for example after an account switch and a new request).
      if (inFlight.get(key) === request) inFlight.delete(key);
    }
  });

  return consume(request, options);
}

/**
 * Read or request metadata for one link. Resolves to `null` for every
 * non-preview outcome: invalid/unsupported address, no session, cancellation,
 * timeout, provider failure or malformed answer. It never throws and never
 * touches storage, the network for display, or the DOM.
 */
export async function fetchLinkPreview(
  href: string,
  options: FetchLinkPreviewOptions = {},
): Promise<LinkPreview | null> {
  const target = normalizePreviewUrl(href);
  if (!target) return null;
  const signal = options.signal;
  if (signal?.aborted) return null;

  observeAuth();
  const sdk = readSdk();
  if (!sdk) return null;
  const started = await readSession(sdk);
  if (!started) return null;
  if (signal?.aborted) return null;

  const generation = adoptOwner(started.id);
  const key = `${started.id}\u0000${target}`;
  const now = Date.now();
  if (!options.force) {
    const hit = readMemoryPreview(started.id, target, now);
    if (hit) return hit.preview;
    const durable = await readDurablePreview(started.id, target, now);
    if (signal?.aborted) return null;
    if (durable) {
      // A durable hit becomes the memory fast path for the rest of the session.
      writeMemoryPreview(started.id, target, durable.preview, durable.expiresAt);
      return durable.preview;
    }
    if (signal?.aborted) return null;
  }

  const shared = inFlight.get(key);
  if (shared && shared.generation === authGeneration) return consume(shared, options);

  return startRequest(sdk, started.id, started.token, generation, target, options);
}
