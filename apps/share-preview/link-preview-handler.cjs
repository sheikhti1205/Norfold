/* global AbortController, URL, setTimeout, clearTimeout */
'use strict';

// Automatic link metadata service. It accepts one HTTPS URL with a Supabase
// access token in either of two transports:
//
//   - `x-norfold-authorization: Bearer <token>`, the contract header. A plain
//     `Authorization` is accepted only as a last resort for a direct local
//     call, because Azure Static Web Apps injects its own `Authorization` when
//     it proxies to managed Functions;
//   - a CORS-safelisted `Content-Type: text/plain` body `{ "url", "token" }`,
//     which a native webview can POST without an OPTIONS preflight.
//
// Precedence is the custom header, then `body.token`, then the plain header. A
// custom header that is present but malformed fails closed: it never falls
// back to the body.
//
// The service performs its own bounded fetch and answers with a small preview
// payload plus an optional bounded data image. A shared link that is not HTML is
// classified from its response headers only (image, audio, video or file) and is
// never buffered. Plaintext only: it never runs page JavaScript, never forwards
// caller headers, never logs or reflects a token, and never echoes a URL in an
// error body.

const { Buffer } = require('node:buffer');
const { createHash } = require('node:crypto');
const {
  AUTH_TIMEOUT_MS,
  DNS_TIMEOUT_MS,
  HTML_TIMEOUT_MS,
  IMAGE_TIMEOUT_MS,
  MAX_REDIRECTS,
  REDIRECT_STATUS,
  WALL_TIMEOUT_MS,
  createLinkFetcher,
  normalizeTarget,
} = require('./lib/link-fetch.cjs');
const { validConfig } = require('./handler.cjs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTH_HEADER = 'x-norfold-authorization';
const ALLOWED_ORIGINS = new Set([
  'https://findbackapp.social',
  'https://localhost',
  'http://localhost',
  'capacitor://localhost',
]);
const ALLOWED_IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ALLOWED_ICON_MIME = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/x-icon']);

const MAX_BODY_BYTES = 4096;
const AUTH_MAX_BYTES = 16 * 1024;
const TITLE_MAX_LENGTH = 300;
const DESCRIPTION_MAX_LENGTH = 600;
const SITE_NAME_MAX_LENGTH = 80;
const IMAGE_DATA_URL_MAX_LENGTH = 350000;
const IMAGE_MAX_DIMENSION = 4096;
const IMAGE_MAX_PIXELS = 16 * 1024 * 1024;
// The footer logo: one tiny raster, never the picture slot. 4096 base64
// characters is the client's cap, and an icon directory entry is at most 256px.
const ICON_DATA_URL_MAX_LENGTH = 4096;
const ICON_MAX_DIMENSION = 256;
const FILE_NAME_MAX_LENGTH = 200;

const POSITIVE_TTL_MS = 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 10 * 60 * 1000;

// The preflight-free transport is a plain-text body carrying JSON. The same
// JSON is still accepted as `application/json`; every other type is 415.
const BODY_CONTENT_TYPE = /^(?:application\/json|text\/plain)(?:\s*;|$)/i;
const TOKEN = /^[A-Za-z0-9\-._~+/]+=*$/;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{5,32}$/;

const HTML_CONTENT_TYPES = new Set(['text/html', 'application/xhtml+xml']);
// The classes a direct media/file URL can land in. The value is the preview
// `kind`; anything outside these is a `file` (the honest catch-all).
const IMAGE_CONTENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif']);
const PROFILE_HOSTS = new Set(['chat.whatsapp.com', 'wa.me', 't.me', 'telegram.me']);
const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be',
]);

// Hosts whose media URLs are signed, expiring or referer-guarded, so an <img>
// pointing at them can stop working after the payload is cached. These keep the
// inline data URL in the lean (body-token) response. Everything else gets the
// source URL only; the installed app (header auth) still receives an inline copy
// for every host exactly as it did before.
//
// Deliberately NOT on the list: pinimg.com (Pinterest), ytimg.com (YouTube),
// googleusercontent.com and ordinary favicon hosts. Those serve stable,
// hotlink-friendly bytes.
const INLINE_DATA_HOSTS = [
  'cdninstagram.com',
  'fbcdn.net',
  'tiktokcdn.com',
  'tiktokcdn-us.com',
  'tiktokcdn-eu.com',
  'twimg.com',
  'licdn.com',
];

// The cache stores one canonical payload per account+URL, computed with the
// inline data URLs the installed app needs. `all` (header transport) serves it
// unchanged; `blocked` (preflight-free body-token transport) serves source URLs
// only, keeping the inline copy just for INLINE_DATA_HOSTS. The two transports
// therefore share one cache entry and one in-flight fetch.
const INLINE_ALL = 'all';
const INLINE_BLOCKED = 'blocked';

const DEFAULT_LIMITS = {
  wallMs: WALL_TIMEOUT_MS,
  authMs: AUTH_TIMEOUT_MS,
  dnsMs: DNS_TIMEOUT_MS,
  htmlMs: HTML_TIMEOUT_MS,
  imageMs: IMAGE_TIMEOUT_MS,
  iconMs: 1500,
  maxConcurrent: 6,
  rateCapacity: 5,
  rateRefillPerMs: 10 / 60000,
  rateIdleMs: 10 * 60 * 1000,
  rateUsers: 500,
  cachePerAccount: 40,
  cacheBytes: 16 * 1024 * 1024,
  cacheEntries: 20000,
};

function readHeader(request, name) {
  const headers = request && request.headers ? request.headers : {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = headers[key];
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

/** The token from a `Bearer <token>` header value, or null when malformed. */
function bearerToken(value) {
  if (typeof value !== 'string') return null;
  const match = /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)$/i.exec(value.trim());
  return match ? match[1] : null;
}

/** The same lookup for a target response's headers, always as a string. */
function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return null;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== wanted) continue;
    const value = headers[key];
    if (Array.isArray(value)) return value.length > 0 && value[0] !== undefined ? String(value[0]) : null;
    return value === undefined || value === null ? null : String(value);
  }
  return null;
}

function baseHeaders() {
  return {
    'Cache-Control': 'no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-norfold-authorization, sentry-trace, baggage',
    // A cross-origin caller can read a response header only when it is
    // exposed. The native app's 429 backoff reads `retry-after`; without this
    // it is invisible to JS and the client falls back to a blind one-second
    // wait. Emitted everywhere a CORS grant is, never on the origin-null path.
    'Access-Control-Expose-Headers': 'Retry-After',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };
}

function jsonResponse(status, payload, origin, extra) {
  const headers = { ...baseHeaders(), 'Content-Type': 'application/json; charset=utf-8' };
  if (origin !== null) Object.assign(headers, corsHeaders(origin));
  if (extra) Object.assign(headers, extra);
  return { status, headers, body: JSON.stringify(payload) };
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  if (text === '' || text.length > maxLength) return null;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return text;
}

/** Drop C0 controls and DEL, keeping every other character. */
function stripControlCharacters(value) {
  let kept = '';
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) continue;
    kept += value[index];
  }
  return kept;
}

function cacheKey(accountId, url) {
  return createHash('sha256')
    .update(accountId)
    .update('\n')
    .update(url)
    .digest('hex');
}

/** A declared pixel dimension the picture budget can carry. */
function cleanDimension(value) {
  return Number.isInteger(value) && value > 0 && value <= IMAGE_MAX_DIMENSION ? value : null;
}

function hostOf(value) {
  if (typeof value !== 'string' || value === '') return null;
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isInlineDataHost(hostname) {
  if (typeof hostname !== 'string' || hostname === '') return false;
  for (const host of INLINE_DATA_HOSTS) {
    if (hostname === host || hostname.endsWith(`.${host}`)) return true;
  }
  return false;
}

function isYouTubeHost(hostname) {
  return typeof hostname === 'string' && YOUTUBE_HOSTS.has(hostname);
}

function isProfileHost(hostname) {
  return typeof hostname === 'string' && PROFILE_HOSTS.has(hostname);
}

/** Canonical form for a YouTube link, used only as `resolvedUrl`. */
function normalizeYouTubeUrl(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return href;
  }
  if (url.hostname.toLowerCase() === 'youtu.be') {
    const id = url.pathname.replace(/^\/+/, '').split('/')[0];
    return YOUTUBE_ID.test(id) ? `https://www.youtube.com/watch?v=${id}` : url.href;
  }
  if (url.pathname === '/watch') {
    const id = url.searchParams.get('v');
    if (id && YOUTUBE_ID.test(id)) return `https://www.youtube.com/watch?v=${id}`;
  }
  // Shorts and live keep their path; tracking query and hash are dropped.
  url.search = '';
  url.hash = '';
  return url.href;
}

/** The frozen payload skeleton. Every response carries every field. */
function emptyPayload(url) {
  return {
    url,
    resolvedUrl: url,
    kind: 'unknown',
    title: null,
    description: null,
    siteName: null,
    imageUrl: null,
    imageDataUrl: null,
    imageWidth: null,
    imageHeight: null,
    iconUrl: null,
    iconDataUrl: null,
    fileName: null,
    byteSize: null,
    contentType: null,
  };
}

/** A failed fetch still classifies by host: an invite is an invite, a video a video. */
function fallbackPayload(url) {
  const payload = emptyPayload(url);
  const host = hostOf(url);
  if (isProfileHost(host)) {
    payload.kind = 'profile';
  } else if (isYouTubeHost(host)) {
    payload.kind = 'video';
    payload.resolvedUrl = normalizeYouTubeUrl(url);
  }
  return payload;
}

function kindFromContentType(contentType) {
  if (IMAGE_CONTENT_TYPES.has(contentType)) return 'image';
  if (contentType.startsWith('audio/')) return 'audio';
  if (contentType.startsWith('video/')) return 'video';
  return 'file';
}

function decodePercent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cleanFileName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = stripControlCharacters(value).trim();
  if (trimmed === '') return null;
  const segment = trimmed.split(/[\\/]/).pop().trim();
  if (segment === '') return null;
  return segment.length > FILE_NAME_MAX_LENGTH ? segment.slice(0, FILE_NAME_MAX_LENGTH) : segment;
}

/** Split a header value on `;` while respecting a quoted parameter value. */
function dispositionParams(value) {
  const params = [];
  let current = '';
  let quoted = false;
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === '"') {
      quoted = !quoted;
      current += character;
      continue;
    }
    if (character === ';' && !quoted) {
      params.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  params.push(current);
  return params;
}

/** RFC 5987 `filename*=charset'lang'value` first, then `filename=`. */
function fileNameFromDisposition(value) {
  if (typeof value !== 'string' || value === '') return null;
  let extended = null;
  let plain = null;
  for (const param of dispositionParams(value).slice(1)) {
    const equals = param.indexOf('=');
    if (equals < 0) continue;
    const key = param.slice(0, equals).trim().toLowerCase();
    let raw = param.slice(equals + 1).trim();
    if (key === 'filename*') {
      const first = raw.indexOf("'");
      const second = first < 0 ? -1 : raw.indexOf("'", first + 1);
      if (first >= 0 && second > first) raw = raw.slice(second + 1);
      extended = decodePercent(raw);
    } else if (key === 'filename') {
      if (raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')) {
        raw = raw.slice(1, -1).replace(/\\(.)/g, '$1');
      }
      plain = raw;
    }
  }
  return cleanFileName(extended) || cleanFileName(plain);
}

function lastPathSegment(href) {
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const segments = url.pathname.split('/').filter((segment) => segment !== '');
  if (segments.length === 0) return null;
  return cleanFileName(decodePercent(segments[segments.length - 1]));
}

function byteSizeOf(headers) {
  const raw = headerValue(headers, 'content-length');
  if (raw === null || !/^\d+$/.test(raw)) return null;
  const size = Number(raw);
  return Number.isSafeInteger(size) && size >= 0 ? size : null;
}

async function readBoundedFetchText(response, maxBytes) {
  const body = response && response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    return Buffer.byteLength(text) > maxBytes ? null : text;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buffer = Buffer.from(value);
      total += buffer.length;
      if (total > maxBytes) return null;
      chunks.push(buffer);
    }
  } catch {
    return null;
  } finally {
    try { await reader.cancel(); } catch { /* stream already closed */ }
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function defaultAuth(token, config, context) {
  const budget = Math.min(context.limits.authMs, context.deadline - context.now());
  if (!(budget > 0)) return null;
  const controller = new AbortController();
  let settled = false;
  return new Promise((resolve) => {
    const finish = (value) => {
      if (settled) return;
      settled = true;
      context.timers.clearTimeout(timer);
      resolve(value);
    };
    const timer = context.timers.setTimeout(() => {
      try { controller.abort(); } catch { /* already done */ }
      finish(null);
    }, budget);
    (async () => {
      try {
        // The caller's token and the publishable key are sent here and only
        // here. This result is never cached.
        const response = await context.fetchImpl(`${config.url}/auth/v1/user`, {
          method: 'GET',
          headers: { apikey: config.key, Authorization: `Bearer ${token}` },
          redirect: 'error',
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response || !response.ok) return finish(null);
        const text = await readBoundedFetchText(response, AUTH_MAX_BYTES);
        if (text === null) return finish(null);
        const payload = JSON.parse(text);
        // GoTrue returns the user object directly; accept the wrapped SDK
        // shape too, but trust only a UUID id.
        const id = payload && (payload.user && payload.user.id ? payload.user.id : payload.id);
        finish(typeof id === 'string' && UUID.test(id) ? id : null);
      } catch {
        finish(null);
      }
    })();
  });
}

function createLinkPreviewHandler(deps = {}) {
  const timers = deps.timers || { setTimeout, clearTimeout };
  const now = deps.now || Date.now;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const limits = { ...DEFAULT_LIMITS, ...(deps.limits || {}) };
  const fetcher = deps.fetcher || createLinkFetcher({ resolve: deps.resolve, request: deps.request, timers });

  const cache = new Map();
  let cacheBytes = 0;
  const flights = new Map();
  const buckets = new Map();
  let active = 0;

  function removeCacheEntry(key) {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    cacheBytes -= entry.bytes;
    if (cacheBytes < 0) cacheBytes = 0;
  }

  function trimCache(accountId) {
    let owned = 0;
    for (const entry of cache.values()) if (entry.accountId === accountId) owned += 1;
    while (owned > limits.cachePerAccount) {
      let removed = false;
      for (const [key, entry] of cache) {
        if (entry.accountId !== accountId) continue;
        removeCacheEntry(key);
        owned -= 1;
        removed = true;
        break;
      }
      if (!removed) break;
    }
    while (cache.size > limits.cacheEntries) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      removeCacheEntry(oldest.value);
    }
    while (cacheBytes > limits.cacheBytes) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      removeCacheEntry(oldest.value);
    }
  }

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      removeCacheEntry(key);
      return undefined;
    }
    return entry.payload;
  }

  function cacheSet(key, accountId, payload) {
    const bytes = payload ? Buffer.byteLength(JSON.stringify(payload)) : 32;
    removeCacheEntry(key);
    cache.set(key, {
      accountId,
      payload,
      bytes,
      expiresAt: now() + (payload ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS),
    });
    cacheBytes += bytes;
    trimCache(accountId);
  }

  function pruneBuckets(time) {
    for (const [accountId, bucket] of buckets) {
      if (time - bucket.updated >= limits.rateIdleMs) buckets.delete(accountId);
    }
    while (buckets.size >= limits.rateUsers) {
      let oldestKey = null;
      let oldestValue = Infinity;
      for (const [accountId, bucket] of buckets) {
        if (bucket.updated < oldestValue) {
          oldestValue = bucket.updated;
          oldestKey = accountId;
        }
      }
      if (oldestKey === null) break;
      buckets.delete(oldestKey);
    }
  }

  /**
   * Spend one token. A refusal returns the whole seconds until one token is
   * back, so every 429 can carry an honest `Retry-After`.
   */
  function consumeRate(accountId, time) {
    pruneBuckets(time);
    const existing = buckets.get(accountId);
    if (!existing) {
      buckets.set(accountId, { tokens: limits.rateCapacity - 1, updated: time });
      return { allowed: true };
    }
    const elapsed = Math.max(0, time - existing.updated);
    const tokens = Math.min(limits.rateCapacity, existing.tokens + elapsed * limits.rateRefillPerMs);
    if (tokens < 1) {
      existing.tokens = tokens;
      existing.updated = time;
      const perMs = limits.rateRefillPerMs;
      const waitMs = perMs > 0 ? (1 - tokens) / perMs : 0;
      const seconds = perMs > 0 && Number.isFinite(waitMs) ? Math.ceil(waitMs / 1000) : 60;
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.min(3600, seconds)) };
    }
    existing.tokens = tokens - 1;
    existing.updated = time;
    return { allowed: true };
  }

  function acquireSlot() {
    if (active >= limits.maxConcurrent) return false;
    active += 1;
    return true;
  }

  function releaseSlot() {
    active = Math.max(0, active - 1);
  }

  async function readTarget(target, kind, phaseMs, deadline, blockedHosts, allowedHosts, allowEmptyBody) {
    const phaseDeadline = Math.min(deadline, now() + phaseMs);
    let current = target;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const remaining = phaseDeadline - now();
      if (!(remaining > 0)) return null;
      const timeoutMs = Math.min(phaseMs, remaining);
      let response;
      try {
        response = await fetcher.fetchOnce(current, {
          kind,
          timeoutMs,
          dnsTimeoutMs: Math.min(limits.dnsMs, timeoutMs),
        });
      } catch {
        return null;
      }
      if (REDIRECT_STATUS.has(response.status)) {
        if (hop === MAX_REDIRECTS) return null;
        const location = response.headers && response.headers.location;
        if (typeof location !== 'string') return null;
        let nextRaw;
        try {
          nextRaw = new URL(location, current.href).href;
        } catch {
          return null;
        }
        const next = normalizeTarget(nextRaw, blockedHosts, allowedHosts);
        if (!next) return null;
        current = next;
        continue;
      }
      if (response.status < 200 || response.status > 299) return null;
      // The page fetch may legitimately have no body: a non-HTML type has
      // already been dropped by the fetcher and is classified from these
      // headers. A picture/icon fetch still needs its bytes.
      if (!response.body && !allowEmptyBody) return null;
      return {
        body: response.body || null,
        contentType: typeof response.contentType === 'string' ? response.contentType : '',
        headers: response.headers || {},
        finalUrl: current.href,
      };
    }
    return null;
  }

  /** A non-HTML response, classified from headers only. No body was read. */
  function buildNonHtmlPreview(target, page) {
    const payload = emptyPayload(target.href);
    payload.resolvedUrl = page.finalUrl || target.href;
    const contentType = page.contentType || '';
    const disposition = headerValue(page.headers, 'content-disposition');
    const attachment = typeof disposition === 'string' && /\battachment\b/i.test(disposition);
    payload.contentType = contentType === '' ? null : contentType;
    if (attachment) payload.kind = 'file';
    else if (contentType === '') payload.kind = 'unknown';
    else payload.kind = kindFromContentType(contentType);
    if (payload.kind === 'image') payload.imageUrl = payload.resolvedUrl;
    payload.fileName = fileNameFromDisposition(disposition) || lastPathSegment(payload.resolvedUrl);
    payload.byteSize = byteSizeOf(page.headers);
    return payload;
  }

  async function buildHtmlPreview(target, page, deadline, blockedHosts, allowedHosts, parser) {
    let metadata = {};
    if (page.body) {
      try {
        const extracted = parser.extractMetadata(page.body, {
          contentType: page.contentType,
          finalUrl: page.finalUrl,
        });
        if (extracted && typeof extracted === 'object') metadata = extracted;
      } catch {
        metadata = {};
      }
    }

    const payload = emptyPayload(target.href);
    payload.resolvedUrl = page.finalUrl || target.href;
    payload.contentType = page.contentType || 'text/html';
    // A page with no usable metadata is still an honest article: the client
    // decides what to show instead of the server inventing a title.
    payload.title = cleanText(metadata.title, TITLE_MAX_LENGTH);
    const description = cleanText(metadata.description, DESCRIPTION_MAX_LENGTH);
    if (description) payload.description = description;
    const siteName = cleanText(metadata.siteName, SITE_NAME_MAX_LENGTH);
    if (siteName) payload.siteName = siteName;

    const targetHost = hostOf(target.href);
    const finalHost = hostOf(payload.resolvedUrl);
    const youtube = isYouTubeHost(finalHost) || isYouTubeHost(targetHost);
    if (isProfileHost(finalHost) || isProfileHost(targetHost)) {
      payload.kind = 'profile';
    } else if (youtube) {
      payload.kind = 'video';
      payload.resolvedUrl = normalizeYouTubeUrl(
        isYouTubeHost(finalHost) ? payload.resolvedUrl : target.href,
      );
    } else {
      payload.kind = 'article';
    }

    const declaredWidth = cleanDimension(metadata.imageWidth);
    const declaredHeight = cleanDimension(metadata.imageHeight);
    // A declared Open Graph pair is authoritative: it describes the picture the
    // page means, even before the bytes are fetched.
    const declaredPair = Boolean(declaredWidth && declaredHeight);
    if (declaredPair) {
      payload.imageWidth = declaredWidth;
      payload.imageHeight = declaredHeight;
    }

    if (typeof metadata.imageUrl === 'string' && metadata.imageUrl !== '') {
      payload.imageUrl = metadata.imageUrl;
      // Every canonical entry attempts the inline copy: that is what the
      // installed app reads whichever transport asked first, and the lean
      // transport drops it in presentPreview(). A relative image URL resolves
      // against the final page URL, so there is no host shortcut here.
      const imageRemaining = deadline - now();
      if (imageRemaining > 0) {
        let imageTarget = null;
        try {
          imageTarget = normalizeTarget(
            new URL(metadata.imageUrl, page.finalUrl).href,
            blockedHosts,
            allowedHosts,
          );
        } catch {
          imageTarget = null;
        }
        if (imageTarget) {
          const image = await readTarget(imageTarget, 'image', limits.imageMs, deadline, blockedHosts, allowedHosts, false);
          if (image) {
            let info = null;
            try {
              info = parser.validatePreviewImage(image.body);
            } catch {
              info = null;
            }
            if (
              info
              && ALLOWED_IMAGE_MIME.has(info.mime)
              && Number.isInteger(info.width) && info.width > 0 && info.width <= IMAGE_MAX_DIMENSION
              && Number.isInteger(info.height) && info.height > 0 && info.height <= IMAGE_MAX_DIMENSION
              && info.width * info.height <= IMAGE_MAX_PIXELS
            ) {
              const dataUrl = `data:${info.mime};base64,${image.body.toString('base64')}`;
              if (dataUrl.length <= IMAGE_DATA_URL_MAX_LENGTH) payload.imageDataUrl = dataUrl;
              // Facebook, Instagram, LinkedIn, Pinterest, Telegram and TikTok
              // declare no og:image:width/height. The validated bytes are the
              // only real measurement, so they fill the pair when the page did
              // not. A declared pair above already won and is left alone.
              if (!declaredPair) {
                payload.imageWidth = info.width;
                payload.imageHeight = info.height;
              }
            }
          }
        }
      }
    }

    // The footer logo: one more bounded GET against the same SSRF-safe path.
    // It is decoration, so every failure here (missing, private host, non-image,
    // oversized) leaves the preview exactly as it was.
    if (typeof metadata.iconUrl === 'string' && metadata.iconUrl !== '') {
      payload.iconUrl = metadata.iconUrl;
      const iconRemaining = deadline - now();
      if (iconRemaining > 0) {
        let iconTarget = null;
        try {
          iconTarget = normalizeTarget(
            new URL(metadata.iconUrl, page.finalUrl).href,
            blockedHosts,
            allowedHosts,
          );
        } catch {
          iconTarget = null;
        }
        if (iconTarget) {
          const icon = await readTarget(iconTarget, 'image', limits.iconMs, deadline, blockedHosts, allowedHosts, false);
          if (icon) {
            let info = null;
            try {
              info = typeof parser.validatePreviewIcon === 'function'
                ? parser.validatePreviewIcon(icon.body)
                : null;
            } catch {
              info = null;
            }
            if (
              info
              && ALLOWED_ICON_MIME.has(info.mime)
              && Number.isInteger(info.width) && info.width > 0 && info.width <= ICON_MAX_DIMENSION
              && Number.isInteger(info.height) && info.height > 0 && info.height <= ICON_MAX_DIMENSION
            ) {
              const dataUrl = `data:${info.mime};base64,${icon.body.toString('base64')}`;
              if (dataUrl.length <= ICON_DATA_URL_MAX_LENGTH) payload.iconDataUrl = dataUrl;
            }
          }
        }
      }
    }
    return payload;
  }

  async function buildPreview(target, deadline, blockedHosts, allowedHosts, parser) {
    const page = await readTarget(target, 'html', limits.htmlMs, deadline, blockedHosts, allowedHosts, true);
    if (!page) return null;
    const contentType = page.contentType || '';
    const disposition = headerValue(page.headers, 'content-disposition');
    const attachment = typeof disposition === 'string' && /\battachment\b/i.test(disposition);
    if (attachment) return buildNonHtmlPreview(target, page);
    if (page.body === null && contentType === '') return buildNonHtmlPreview(target, page);
    if (contentType !== '' && !HTML_CONTENT_TYPES.has(contentType)) return buildNonHtmlPreview(target, page);
    return buildHtmlPreview(target, page, deadline, blockedHosts, allowedHosts, parser);
  }

  /**
   * Shape the one cached payload for the transport that asked for it. The full
   * payload (with inline data URLs) is what the installed app has always read;
   * the body-token transport gets source URLs except for hosts whose media is
   * signed/expiring and cannot be hotlinked.
   */
  function presentPreview(preview, inlineMode, url) {
    if (!preview) return fallbackPayload(url);
    const payload = { ...preview };
    if (inlineMode !== INLINE_ALL) {
      if (payload.imageDataUrl !== null && !isInlineDataHost(hostOf(payload.imageUrl))) {
        payload.imageDataUrl = null;
      }
      if (payload.iconDataUrl !== null && !isInlineDataHost(hostOf(payload.iconUrl))) {
        payload.iconDataUrl = null;
      }
    }
    return payload;
  }

  async function handle(request, config) {
    const deadline = now() + limits.wallMs;
    const req = request || {};
    const method = String(req.method || '').toUpperCase();

    const rawOrigin = readHeader(req, 'origin');
    let origin;
    if (rawOrigin === undefined || rawOrigin === '') {
      origin = '*';
    } else if (ALLOWED_ORIGINS.has(String(rawOrigin))) {
      origin = String(rawOrigin);
    } else {
      // Unknown origins get no CORS grant and no target work.
      return jsonResponse(403, { error: 'forbidden' }, null);
    }

    if (method === 'OPTIONS') {
      return { status: 204, headers: { ...baseHeaders(), ...corsHeaders(origin) }, body: '' };
    }
    if (method !== 'POST') {
      return jsonResponse(405, { error: 'method_not_allowed' }, origin, { Allow: 'POST, OPTIONS' });
    }

    let query = '';
    try {
      query = new URL(String(req.url || ''), 'https://placeholder.invalid').search;
    } catch {
      query = '';
    }
    // A GET-style query proxy is not part of the contract.
    if (query !== '') return jsonResponse(400, { error: 'invalid_request' }, origin);

    // `text/plain` is CORS-safelisted, so the native client's POST needs no
    // preflight. The original JSON type stays; everything else is 415.
    const contentType = readHeader(req, 'content-type');
    if (!contentType || !BODY_CONTENT_TYPE.test(String(contentType))) {
      return jsonResponse(415, { error: 'unsupported_media_type' }, origin);
    }

    const declaredLength = readHeader(req, 'content-length');
    if (declaredLength !== undefined) {
      if (!/^\d+$/.test(String(declaredLength))) return jsonResponse(400, { error: 'invalid_request' }, origin);
      if (Number(declaredLength) > MAX_BODY_BYTES) return jsonResponse(413, { error: 'payload_too_large' }, origin);
    }

    const rawBody = typeof req.rawBody === 'string'
      ? req.rawBody
      : (Buffer.isBuffer(req.rawBody)
        ? req.rawBody.toString('utf8')
        : (typeof req.body === 'string' ? req.body : (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : null)));
    if (rawBody !== null && Buffer.byteLength(rawBody) > MAX_BODY_BYTES) {
      return jsonResponse(413, { error: 'payload_too_large' }, origin);
    }

    let parsed;
    if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
      parsed = req.body;
    } else if (rawBody !== null) {
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return jsonResponse(400, { error: 'invalid_request' }, origin);
      }
    } else {
      return jsonResponse(400, { error: 'invalid_request' }, origin);
    }

    let serialized;
    try {
      serialized = JSON.stringify(parsed);
    } catch {
      return jsonResponse(400, { error: 'invalid_request' }, origin);
    }
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > MAX_BODY_BYTES) {
      return jsonResponse(413, { error: 'payload_too_large' }, origin);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse(400, { error: 'invalid_request' }, origin);
    }
    // Exactly the contract's shape: `url` is required, `token` is the optional
    // preflight-free credential. Nothing else is accepted.
    for (const key of Object.keys(parsed)) {
      if (key !== 'url' && key !== 'token') return jsonResponse(400, { error: 'invalid_request' }, origin);
    }
    if (typeof parsed.url !== 'string') return jsonResponse(400, { error: 'invalid_request' }, origin);
    if (parsed.token !== undefined && typeof parsed.token !== 'string') {
      return jsonResponse(400, { error: 'invalid_request' }, origin);
    }

    if (!validConfig(config)) return jsonResponse(503, { error: 'unavailable' }, origin);

    // Credential precedence, in this order. `x-norfold-authorization` is the
    // contract: once it is present a malformed value fails closed and never
    // falls through to a weaker transport. `body.token` comes next because
    // Azure Static Web Apps injects its own `Authorization` when it proxies to
    // managed Functions, so a plain header is not evidence that the caller sent
    // it. The plain header is the last resort for a direct local call with
    // neither of the other two. The token is never logged or echoed.
    let token = null;
    let inlineMode = INLINE_BLOCKED;
    const customHeader = readHeader(req, AUTH_HEADER);
    if (customHeader !== undefined) {
      // The installed app uses the header and reads `imageDataUrl`; it keeps
      // today's fully inline payload.
      inlineMode = INLINE_ALL;
      token = bearerToken(customHeader);
      if (!token) return jsonResponse(401, { error: 'unauthorized' }, origin);
    } else if (typeof parsed.token === 'string') {
      // A body token is present, so the plain header is not consulted: an
      // invalid one fails closed exactly like a malformed custom header.
      if (!TOKEN.test(parsed.token)) return jsonResponse(401, { error: 'unauthorized' }, origin);
      token = parsed.token;
    } else {
      const plainHeader = readHeader(req, 'authorization');
      if (plainHeader === undefined) return jsonResponse(401, { error: 'unauthorized' }, origin);
      inlineMode = INLINE_ALL;
      token = bearerToken(plainHeader);
      if (!token) return jsonResponse(401, { error: 'unauthorized' }, origin);
    }

    const auth = deps.auth || ((value, cfg, context) => defaultAuth(value, cfg, context));
    let accountId = null;
    try {
      accountId = await auth(token, config, { deadline, now, timers, limits, fetchImpl });
    } catch {
      accountId = null;
    }
    if (typeof accountId !== 'string' || !UUID.test(accountId)) {
      return jsonResponse(401, { error: 'unauthorized' }, origin);
    }

    let blockedHosts = null;
    try {
      blockedHosts = new Set([new URL(config.url).hostname.toLowerCase()]);
    } catch {
      blockedHosts = new Set();
    }
    // The project's own public origin is the one product host allowed through:
    // a link to findbackapp.social previews its own page (a shared report, the
    // chats screen) through the same bounded fetch. Only the exact configured
    // hostname is exempted; its subdomains stay blocked in link-fetch.cjs.
    let allowedHosts = null;
    try {
      const ownOrigin = new URL(config.origin);
      allowedHosts = ownOrigin.protocol === 'https:'
        ? new Set([ownOrigin.hostname.toLowerCase()])
        : null;
    } catch {
      allowedHosts = null;
    }
    const target = normalizeTarget(parsed.url, blockedHosts, allowedHosts);
    if (!target) return jsonResponse(400, { error: 'invalid_url' }, origin);

    const key = cacheKey(accountId, target.href);
    // Authentication always runs first so a cached result can never be read by
    // an unauthenticated caller. The token bucket does not: a cache hit reuses
    // work already paid for and must not spend a token.
    const cached = cacheGet(key);
    if (cached !== undefined) {
      return jsonResponse(200, presentPreview(cached, inlineMode, target.href), origin);
    }

    let parser;
    try {
      parser = deps.parser || require('./lib/metadata.cjs');
    } catch {
      return jsonResponse(503, { error: 'unavailable' }, origin);
    }

    // A request for the same account and URL joins the chain already running;
    // only the leader dials out, and the joiners spend no token either.
    const existingFlight = flights.get(key);
    if (existingFlight) {
      const shared = await existingFlight;
      return jsonResponse(200, presentPreview(shared, inlineMode, target.href), origin);
    }

    const rate = consumeRate(accountId, now());
    if (!rate.allowed) {
      return jsonResponse(429, { error: 'rate_limited' }, origin, {
        'Retry-After': String(rate.retryAfterSeconds),
      });
    }

    if (!acquireSlot()) {
      return jsonResponse(429, { error: 'busy' }, origin, { 'Retry-After': '2' });
    }

    const flight = (async () => {
      try {
        const preview = await buildPreview(target, deadline, blockedHosts, allowedHosts, parser);
        cacheSet(key, accountId, preview);
        return preview;
      } finally {
        flights.delete(key);
        releaseSlot();
      }
    })();
    flights.set(key, flight);
    const preview = await flight;
    return jsonResponse(200, presentPreview(preview, inlineMode, target.href), origin);
  }

  function stats() {
    return {
      cacheEntries: cache.size,
      cacheBytes,
      rateUsers: buckets.size,
      active,
      flights: flights.size,
    };
  }

  return { handle, stats };
}

module.exports = { ALLOWED_ORIGINS, DEFAULT_LIMITS, createLinkPreviewHandler, defaultAuth };
