import { useEffect, useRef, useState, type CSSProperties } from "react";
import {
  fetchLinkPreview,
  isAllowedPreviewIcon,
  isAllowedPreviewImage,
  normalizePreviewUrl,
  readCachedLinkPreview,
  safeLinkHref,
  type LinkPreview,
} from "../services/linkPreview";
import { subscribePreviewCache } from "../services/linkPreviewCache";
import "./GenericLinkPreview.css";

/**
 * One automatic shared-link card for one already-safe chat link.
 *
 * The card model:
 *
 *   1. media keeps its source aspect ratio and is never cropped (no
 *      `object-fit: cover`, no forced 16:9 frame, no 2:3 tile);
 *   2. no ladder sizes the card — there is no 64px thumb, no 120px height cap
 *      and no 235px island. A text-only card may hug its own content;
 *   3. every card carries identity: the site icon or a neutral host letter
 *      tile, the site name and the domain — never a fabricated brand mark;
 *   4. a payload is shown as a card; the bare `Open link · host` chip is only
 *      the pre-fetch state, and a lookup that returns nothing becomes the
 *      compact honest card (`Preview unavailable`, host, `Open link`);
 *   5. tall media is capped by scaling: `max-height: 62dvh` (48dvh above
 *      840px), width and height auto, centred — never letterboxed, never
 *      cropped. A picture card is exactly as wide as the picture it draws
 *      (source ratio times that height cap) and the copy sits under it;
 *   6. text never outranks the content: the title is at most two lines, the
 *      description two (social) or three (article), one type step below the
 *      message body.
 *
 * Media follows `imageUrl` then `imageDataUrl`; the icon follows `iconUrl`
 * then `iconDataUrl`. A source image that fails falls back to the data copy
 * once and then disappears — never a broken box. `referrerPolicy` is
 * `no-referrer` and `loading` is `lazy` for every source image.
 *
 * Fetching is unchanged where it matters: the card asks the service once, when
 * it first comes within 200px of the viewport while the document is visible,
 * then disconnects. State is keyed by href, so a late answer can never paint
 * over a newer destination, and unmounting aborts this consumer's request.
 *
 * Click-to-load embeds (Facebook posts, Pinterest pins) are allowlisted by
 * destination, mount only after the reader activates the visible control, and
 * sit outside the anchor so a preview is always exactly one link. Invariant for
 * the parent: whenever `isPreviewableLink(href)` is true this component renders
 * exactly one anchor.
 */

type PreviewState =
  | { kind: "loading"; url: string }
  | { kind: "ready"; url: string; preview: LinkPreview }
  | { kind: "unavailable"; url: string };

/**
 * The service owns `LinkPreview`, and is extending it with these optional
 * fields. They are read through this narrow, all-optional view so the card
 * keeps working with either generation of the payload; the shared type itself
 * is never redeclared here.
 */
interface PreviewExtras {
  imageUrl?: unknown;
  iconUrl?: unknown;
  kind?: unknown;
  contentType?: unknown;
  fileName?: unknown;
  byteSize?: unknown;
}

type RichPreview = LinkPreview & PreviewExtras;

/**
 * Ask well before the card is on screen so a scroll into an old thread finds a
 * finished card instead of an empty shell. The request queue still prioritises
 * the cards actually inside the viewport, so a wide margin only decides when a
 * card that is about to be read starts, never how many flights run at once.
 */
const VISIBILITY_MARGIN = "1200px";

const PINTEREST_HOSTS = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|co\.[a-z]{2}|[a-z]{2,3})$/i;
const PINIMG_HOST = /^(?:[a-z0-9-]+\.)*pinimg\.com$/i;
const FACEBOOK_HOSTS = /^(?:[a-z0-9-]+\.)*facebook\.com$/i;

const YOUTUBE_HOSTS = /^(?:[a-z0-9-]+\.)*youtube\.com$/i;

/** Platforms whose shared destination is a post, not an article. */
const SOCIAL_PLATFORMS = new Set(["Facebook", "Instagram", "Pinterest", "X", "LinkedIn"]);

/** Two-label public suffixes, so `bbc.co.uk` yields B rather than C. */
const TWO_LABEL_SUFFIXES = new Set([
  "ac.uk", "co.in", "co.jp", "co.nz", "co.uk", "co.za", "com.au", "com.br",
  "com.mx", "com.sg", "com.tr", "gov.uk", "ne.jp", "net.au", "org.au",
  "org.uk", "or.jp",
]);

const FILE_EXTENSION_BADGES: Record<string, string> = {
  pdf: "PDF",
  doc: "DOC", docx: "DOC", odt: "DOC", rtf: "DOC",
  xls: "XLS", xlsx: "XLS", ods: "XLS", csv: "XLS",
  ppt: "PPT", pptx: "PPT", odp: "PPT", key: "PPT",
  zip: "ZIP", rar: "ZIP", "7z": "ZIP", gz: "ZIP", tar: "ZIP",
};

const PREVIEW_KINDS = new Set(["article", "image", "audio", "video", "file", "profile"]);

function hostnameOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

/**
 * The provider is known from the destination alone, so a vertical pin can never
 * be mistaken for a wide banner even before its metadata arrives.
 */
export function isPinterestLink(href: string): boolean {
  try {
    const host = hostnameOf(href);
    return PINTEREST_HOSTS.test(host) || PINIMG_HOST.test(host) || host === "pin.it";
  } catch {
    return false;
  }
}

/**
 * `youtube.com/shorts/<id>` is a portrait player and its poster is portrait, so
 * it gets the capped 9:16 cover. A normal `watch?v=` link stays ratio-driven.
 */
export function isYouTubeShortLink(href: string): boolean {
  try {
    const url = new URL(href);
    if (!YOUTUBE_HOSTS.test(url.hostname.toLowerCase())) return false;
    return /^\/shorts\/[^/]+/.test(url.pathname);
  } catch {
    return false;
  }
}

/** A destination whose shared thing is a reel or a vertical video. */
function isReelLink(href: string | null): boolean {
  if (!href) return false;
  try {
    const path = new URL(href).pathname.toLowerCase();
    if (/^\/shorts\/[^/]+/.test(path)) return true;
    if (/^\/share\/r\//.test(path)) return true;
    return /\/(?:reels?|videos)\//.test(`${path}/`);
  } catch {
    return false;
  }
}

function platformOf(host: string): string | null {
  if (FACEBOOK_HOSTS.test(host)) return "Facebook";
  if (/^(?:[a-z0-9-]+\.)*instagram\.com$/i.test(host)) return "Instagram";
  if (PINTEREST_HOSTS.test(host) || host === "pin.it") return "Pinterest";
  if (/^(?:[a-z0-9-]+\.)*(?:x\.com|twitter\.com)$/i.test(host)) return "X";
  if (/^(?:[a-z0-9-]+\.)*linkedin\.com$/i.test(host)) return "LinkedIn";
  if (YOUTUBE_HOSTS.test(host) || host === "youtu.be") return "YouTube";
  if (/^(?:[a-z0-9-]+\.)*whatsapp\.com$/i.test(host)) return "WhatsApp";
  if (host === "t.me" || host === "telegram.me") return "Telegram";
  return null;
}

/** A group invitation is a square cover with its own wording when present. */
function inviteOf(href: string | null): { provider: string; note: string } | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    const host = hostnameOf(href);
    const first = url.pathname.split("/").filter(Boolean)[0]?.toLowerCase() ?? "";
    if (host === "chat.whatsapp.com") {
      return { provider: "WhatsApp", note: "Group invite · opens in WhatsApp" };
    }
    if ((host === "t.me" || host === "telegram.me") && (first.startsWith("+") || first === "joinchat")) {
      return { provider: "Telegram", note: "Invite · opens in Telegram" };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * A neutral letter derived from the host. It is deliberately not a logo: the
 * registrable label is used when the public suffix has two labels, so
 * `en.wikipedia.org` yields W and `bbc.co.uk` yields B.
 */
export function tileLetter(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (labels.length === 0) return "?";
  const suffix = labels.slice(-2).join(".");
  const label = TWO_LABEL_SUFFIXES.has(suffix) && labels.length >= 3
    ? labels[labels.length - 3]!
    : (labels[labels.length - 2] ?? labels[0]!);
  const letter = label.replace(/[^a-z0-9]/g, "").charAt(0);
  return (letter || "?").toUpperCase();
}

function previewKind(value: unknown): string | null {
  return typeof value === "string" && PREVIEW_KINDS.has(value) ? value : null;
}

/**
 * A remote media address is accepted only as a credential-free HTTPS URL on a
 * public host. Data URLs are re-checked against the service's own allowlist.
 */
function safeRemoteUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const safe = safeLinkHref(value);
  if (!safe) return null;
  try {
    const url = new URL(safe);
    return url.protocol === "https:" && !url.username && !url.password ? safe : null;
  } catch {
    return null;
  }
}

function firstUnbroken(candidates: Array<string | null>, broken: ReadonlySet<string>): string | null {
  for (const candidate of candidates) {
    if (candidate && !broken.has(candidate)) return candidate;
  }
  return null;
}

function fileNameOf(extras: PreviewExtras, url: URL | null): string {
  const given = typeof extras.fileName === "string" ? extras.fileName.trim() : "";
  if (given) return given;
  const last = url?.pathname.split("/").filter(Boolean).pop() ?? "";
  if (!last) return "";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function fileBadgeOf(extras: PreviewExtras, fileName: string): string {
  const type = typeof extras.contentType === "string" ? extras.contentType.toLowerCase() : "";
  if (type.includes("pdf")) return "PDF";
  if (type.includes("word") || type.includes("opendocument.text")) return "DOC";
  if (type.includes("sheet") || type.includes("excel") || type.includes("spreadsheet")) return "XLS";
  if (type.includes("presentation") || type.includes("powerpoint")) return "PPT";
  if (type.includes("zip") || type.includes("compressed") || type.includes("archive")) return "ZIP";
  const extension = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "";
  return FILE_EXTENSION_BADGES[extension] ?? "FILE";
}

/** `1536` is `1.5 KB`; whole values lose the `.0`. */
function formatBytes(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const trim = (amount: number) => Number(amount.toFixed(1)).toString();
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 * 1024) return `${trim(value / 1024)} KB`;
  return `${trim(value / (1024 * 1024))} MB`;
}

/** One allowlisted official embed; absent for every other destination. */
export interface LinkEmbed {
  provider: "facebook" | "pinterest";
  src: string;
  title: string;
  triggerLabel: string;
  allow: string;
  /** Reserved frame size; CSS scales the width to the card. */
  width: number;
  height: number;
  aspectRatio: string;
}

/** The widest the embedded provider document is asked to render. */
const EMBED_MAX_WIDTH = 420;

function facebookPostPath(url: URL): boolean {
  const path = url.pathname.toLowerCase().replace(/\/+$/, "");
  if (path === "/permalink.php" || path === "/story.php") {
    return Boolean(url.searchParams.get("story_fbid"));
  }
  if (path === "/video.php" || path === "/watch") {
    return Boolean(url.searchParams.get("v"));
  }
  return /\/(?:posts|reel|reels|videos)\/[^/]+/.test(path);
}

function pinterestPinId(url: URL): string | null {
  const match = /^\/pin\/(\d+)(?:\/|$)/.exec(url.pathname);
  return match ? match[1]! : null;
}

/**
 * Map a normalized destination to its official embed, or `null`.
 *
 * Only the destinations below are allowlisted. Everything else never produces
 * an iframe source, so no request is made to an unlisted host. The URL passed
 * to the provider is the same normalized, credential-free https address the
 * anchor uses.
 */
export function getLinkEmbed(href: string): LinkEmbed | null {
  const normalized = normalizePreviewUrl(href);
  if (!normalized) return null;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  const host = hostnameOf(normalized);

  if (FACEBOOK_HOSTS.test(host) && facebookPostPath(url)) {
    return {
      provider: "facebook",
      src: `https://www.facebook.com/plugins/post.php?href=${encodeURIComponent(normalized)}&show_text=true`,
      title: "Facebook post preview",
      triggerLabel: "Preview post",
      allow: "encrypted-media; fullscreen; picture-in-picture",
      width: EMBED_MAX_WIDTH,
      height: 525,
      aspectRatio: "4 / 5",
    };
  }

  if (PINTEREST_HOSTS.test(host) || host === "pin.it") {
    const id = pinterestPinId(url);
    // A short pin.it link is not resolved: the numeric id must already be in
    // the href, so no redirect or extra fetch is ever needed to embed it.
    if (id) {
      return {
        provider: "pinterest",
        src: `https://assets.pinterest.com/ext/embed.html?id=${encodeURIComponent(id)}`,
        title: "Pinterest pin preview",
        triggerLabel: "Show pin",
        allow: "fullscreen",
        width: EMBED_MAX_WIDTH,
        height: 630,
        aspectRatio: "2 / 3",
      };
    }
  }

  return null;
}

export function GenericLinkPreview({ href }: { href: string }) {
  const requestUrl = normalizePreviewUrl(href);
  const host = requestUrl ? hostnameOf(requestUrl) : "";
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const requestId = useRef(0);
  // A remount on scroll paints from the device cache in the same frame instead
  // of flashing the pre-fetch chip and asking again.
  const [state, setState] = useState<PreviewState | null>(() => {
    const cached = requestUrl ? readCachedLinkPreview(requestUrl) : null;
    return requestUrl && cached ? { kind: "ready", url: requestUrl, preview: cached } : null;
  });
  const [brokenMedia, setBrokenMedia] = useState<ReadonlySet<string>>(() => new Set());
  const [brokenIcon, setBrokenIcon] = useState<ReadonlySet<string>>(() => new Set());
  // The ratio read from the bitmap that actually loaded, tied to its source so
  // a swapped picture can never reuse an older measurement.
  const [measured, setMeasured] = useState<{ src: string; ratio: number } | null>(null);
  const [embedOpen, setEmbedOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const embedWasOpen = useRef(false);

  useEffect(() => {
    const element = anchorRef.current;
    if (!element || !requestUrl) return;
    let disposed = false;
    let started = false;
    let nearby = false;
    const controller = new AbortController();
    const id = ++requestId.current;
    const transcript = element.closest(".fb-chat-messages");
    const isVisible = () => {
      if (!element.isConnected || document.visibilityState === "hidden") return false;
      const card = element.getBoundingClientRect();
      const viewport = transcript?.getBoundingClientRect();
      return card.bottom > Math.max(0, viewport?.top ?? 0)
        && card.top < Math.min(window.innerHeight, viewport?.bottom ?? window.innerHeight);
    };

    let observer: IntersectionObserver | null = null;
    const stopObserving = () => {
      observer?.disconnect();
      observer = null;
    };

    const begin = () => {
      if (disposed || started || !nearby) return;
      if (document.visibilityState === "hidden") return;
      started = true;
      stopObserving();
      setState((previous) => (
        previous && previous.url === requestUrl && previous.kind === "ready"
          ? previous
          : { kind: "loading", url: requestUrl }
      ));
      void fetchLinkPreview(requestUrl, { signal: controller.signal, isVisible }).then((preview) => {
        if (disposed || requestId.current !== id) return;
        setState(preview
          ? { kind: "ready", url: requestUrl, preview }
          : { kind: "unavailable", url: requestUrl });
      }).catch(() => {
        // An abort on unmount, or a transport failure, is the honest empty
        // result for this consumer — never an unhandled rejection.
        if (disposed || requestId.current !== id) return;
        setState({ kind: "unavailable", url: requestUrl });
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") begin();
    };
    document.addEventListener("visibilitychange", onVisibility);

    if (typeof IntersectionObserver === "undefined") {
      // Older WebView and jsdom: one ordinary request once this effect runs.
      nearby = true;
      begin();
    } else {
      observer = new IntersectionObserver((entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        nearby = true;
        begin();
      }, { rootMargin: VISIBILITY_MARGIN });
      observer.observe(element);
    }

    return () => {
      disposed = true;
      stopObserving();
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
      requestId.current += 1;
    };
  }, [requestUrl]);

  // A new destination is a new card: its media failures, its embed and its
  // letter state never carry over from the previous one.
  useEffect(() => {
    setBrokenMedia(new Set());
    setBrokenIcon(new Set());
    setEmbedOpen(false);
    embedWasOpen.current = false;
  }, [requestUrl]);

  // Batch hydration or a finished request can fill this address while the card
  // is mounted (a thread scroll warms its links in one pass). Repaint from the
  // memory layer; the listener carries no payload, so a late answer for another
  // destination can never paint here.
  useEffect(() => {
    if (!requestUrl) return;
    return subscribePreviewCache((_accountId, url) => {
      if (url !== requestUrl) return;
      const cached = readCachedLinkPreview(requestUrl);
      if (!cached) return;
      setState((previous) => (
        previous && previous.url === requestUrl && previous.kind === "ready"
          ? previous
          : { kind: "ready", url: requestUrl, preview: cached }
      ));
    });
  }, [requestUrl]);

  // Focus enters the embed on activation and returns to the trigger on close.
  useEffect(() => {
    if (!embedOpen) {
      if (embedWasOpen.current) {
        embedWasOpen.current = false;
        triggerRef.current?.focus();
      }
      return;
    }
    embedWasOpen.current = true;
    frameRef.current?.focus();
  }, [embedOpen]);

  // Not previewable: the parent's own safe anchor is the only representation,
  // so this component contributes no wrapper and no duplicate link.
  if (!requestUrl) return null;

  const current = state?.url === requestUrl ? state : null;
  const preview = current?.kind === "ready" ? (current.preview as RichPreview) : null;
  const extras: PreviewExtras = preview ?? {};
  const pending = current === null || current?.kind === "loading";

  const remoteImage = preview ? safeRemoteUrl(extras.imageUrl) : null;
  const dataImage = preview && typeof preview.imageDataUrl === "string"
    && isAllowedPreviewImage(preview.imageDataUrl)
    ? preview.imageDataUrl
    : null;
  const remoteIcon = preview ? safeRemoteUrl(extras.iconUrl) : null;
  const dataIcon = preview && typeof preview.iconDataUrl === "string"
    && isAllowedPreviewIcon(preview.iconDataUrl)
    ? preview.iconDataUrl
    : null;
  const iconSrc = firstUnbroken([remoteIcon, dataIcon], brokenIcon);

  const kind = preview ? previewKind(extras.kind) : null;
  const directAudio = kind === "audio";
  const directVideo = kind === "video";
  const directImage = kind === "image";
  const file = kind === "file";
  const playableSrc = directAudio || directVideo ? safeRemoteUrl(extras.imageUrl) : null;
  const posterSrc = directVideo || directAudio
    ? firstUnbroken([dataImage], brokenMedia)
    : null;

  // A file URL is not an image: a direct audio/video payload uses `imageUrl`
  // as the playable source and `imageDataUrl` only as its poster. A source that
  // failed is treated as absent so the poster (or no media) takes over.
  const playable = playableSrc && !brokenMedia.has(playableSrc) ? playableSrc : null;
  const imageSrc = directAudio
    ? null
    : directVideo
      ? (playable ? posterSrc : dataImage && !brokenMedia.has(dataImage) ? dataImage : null)
      : firstUnbroken([remoteImage, dataImage], brokenMedia);

  const reelLink = isReelLink(requestUrl);
  const reelCover = Boolean(imageSrc) && (reelLink || directVideo || kind === "video");
  const showVideo = Boolean(directVideo && playable);
  const showAudio = Boolean(directAudio && playable);
  const hasMedia = Boolean(imageSrc) || showVideo || showAudio;

  const platform = platformOf(host);
  const social = platform !== null && SOCIAL_PLATFORMS.has(platform);
  const invite = inviteOf(requestUrl);
  const profile = kind === "profile" || invite !== null;

  const title = preview?.title ?? "";
  const description = preview?.description ?? "";
  const siteName = preview?.siteName && preview.siteName.toLowerCase() !== host.toLowerCase()
    ? preview.siteName
    : null;
  const displayName = siteName ?? platform ?? host;
  const displayHost = host;
  const domain = host;

  const aspectStyle = preview?.imageWidth && preview?.imageHeight
    ? { aspectRatio: `${preview.imageWidth} / ${preview.imageHeight}` }
    : undefined;
  // The card width follows this same source ratio, so a capped tall picture
  // carries its own width instead of reserving an empty column beside it. A
  // payload without dimensions falls back to the bitmap that actually loaded.
  const sourceRatio = preview?.imageWidth && preview?.imageHeight
    ? preview.imageWidth / preview.imageHeight
    : measured && measured.src === imageSrc
      && Number.isFinite(measured.ratio) && measured.ratio > 0
      ? measured.ratio
      : 0;

  const sourceUrl = (() => {
    try {
      return new URL(requestUrl);
    } catch {
      return null;
    }
  })();
  // The filename is the title for a direct file and for a direct audio/video
  // payload; an ordinary page keeps the service title.
  const wantsFileName = file || directAudio || directVideo;
  const fileName = wantsFileName ? fileNameOf(extras, sourceUrl) : "";
  const cardTitle = (directAudio || directVideo) && fileName ? fileName : title;
  const fileBadge = file ? fileBadgeOf(extras, fileName) : "";
  const fileSize = file ? formatBytes(extras.byteSize) : null;

  const variant = file
    ? "file"
    : directAudio
      ? "audio"
      : directVideo
        ? "video"
        : directImage
          ? "image"
          : reelLink
            ? "reel"
            : social
              ? "social"
              : profile
                ? "profile"
                : "article";

  const openLabel = social ? "Open post" : "Open";
  const footerSource = social || reelLink
    ? (platform ? `${platform} · ${domain}` : domain)
    : domain;

  const breakMedia = (src: string) => {
    setBrokenMedia((previous) => {
      if (previous.has(src)) return previous;
      const next = new Set(previous);
      next.add(src);
      return next;
    });
  };
  const breakIcon = (src: string) => {
    setBrokenIcon((previous) => {
      if (previous.has(src)) return previous;
      const next = new Set(previous);
      next.add(src);
      return next;
    });
  };

  const identityMark = iconSrc ? (
    <img
      className="fb-linkp-icon"
      src={iconSrc}
      alt=""
      width={16}
      height={16}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => breakIcon(iconSrc)}
    />
  ) : (
    <span className="fb-linkp-tile" aria-hidden="true">{tileLetter(host)}</span>
  );

  const siteRow = (
    <span className="fb-linkp-site">
      {identityMark}
      <span className="fb-linkp-site-name" dir="auto">{displayName}</span>
    </span>
  );

  const footer = (
    <span className="fb-linkp-footer">
      <span className="fb-linkp-source">
        {social || reelLink ? identityMark : null}
        <span className="fb-linkp-domain">{footerSource}</span>
      </span>
      <span className="fb-linkp-open">
        {openLabel}
        <span aria-hidden="true"> ›</span>
      </span>
    </span>
  );

  const embed = preview ? getLinkEmbed(requestUrl) : null;

  const media = showVideo && playable ? (
    <div className="fb-linkp-media fb-linkp-media-native">
      <video
        className="fb-linkp-thumb fb-media-shape fb-linkp-video"
        src={playable}
        poster={posterSrc ?? undefined}
        controls
        playsInline
        preload="metadata"
        aria-label={fileName || title || "Video"}
        onError={() => breakMedia(playable)}
      />
    </div>
  ) : showAudio && playable ? (
    <audio
      className="fb-linkp-audio"
      src={playable}
      controls
      preload="metadata"
      aria-label={fileName || title || "Audio"}
      onError={() => breakMedia(playable)}
    />
  ) : imageSrc ? (
    <div className={`fb-linkp-media${reelCover ? " fb-linkp-media-cover" : ""}`}>
      <img
        className="fb-linkp-thumb fb-media-shape"
        src={imageSrc}
        alt=""
        width={preview?.imageWidth}
        height={preview?.imageHeight}
        style={aspectStyle}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onError={() => breakMedia(imageSrc)}
        onLoad={(event) => {
          if (preview?.imageWidth && preview?.imageHeight) return;
          const { naturalWidth, naturalHeight } = event.currentTarget;
          if (naturalWidth > 0 && naturalHeight > 0) {
            setMeasured({ src: imageSrc, ratio: naturalWidth / naturalHeight });
          }
        }}
      />
      {reelCover ? (
        <span className="fb-linkp-play" aria-hidden="true">
          <svg viewBox="0 0 24 24" focusable="false"><path d="M8 5.2l11 6.8-11 6.8V5.2z" /></svg>
        </span>
      ) : null}
      {reelCover ? (
        <span className="fb-linkp-badge">{reelLink ? "Reel" : "Video"}</span>
      ) : null}
    </div>
  ) : null;

  const embedControls = embed ? (
    embedOpen ? (
      <div className="fb-linkp-embed">
        <div className="fb-linkp-embed-head">
          <span className="fb-linkp-embed-label">{embed.title}</span>
          <button
            type="button"
            className="fb-linkp-embed-close"
            onClick={() => setEmbedOpen(false)}
          >
            Close preview
          </button>
        </div>
        <iframe
          ref={frameRef}
          className="fb-linkp-embed-frame"
          src={embed.src}
          title={embed.title}
          width={embed.width}
          height={embed.height}
          loading="lazy"
          referrerPolicy="no-referrer"
          allow={embed.allow}
          style={{ aspectRatio: embed.aspectRatio }}
        />
      </div>
    ) : (
      <button
        ref={triggerRef}
        type="button"
        className="fb-linkp-embed-trigger"
        onClick={() => setEmbedOpen(true)}
      >
        {embed.triggerLabel}
      </button>
    )
  ) : null;

  const cardClasses = ["fb-linkp", `fb-linkp-${variant}`];
  if (!hasMedia || variant === "file") cardClasses.push("fb-linkp-hug");
  // Only a poster/image card sizes itself from its picture; a native player
  // keeps the whole width, and a profile/invite cover keeps its own 260px square
  // cap. A measured ratio is what supplies the card width.
  if (imageSrc && !showVideo && !showAudio && variant !== "profile") {
    cardClasses.push("fb-linkp-media-card");
    if (sourceRatio > 0) cardClasses.push("fb-linkp-ratio");
  }

  const body = file ? (
    <div className="fb-linkp-body fb-linkp-file-body">
      <div className="fb-linkp-file-row">
        <span className="fb-linkp-file-badge" aria-hidden="true">{fileBadge}</span>
        <span className="fb-linkp-file-info">
          <span className="fb-linkp-file-name" dir="auto">{fileName || title || "File"}</span>
          <span className="fb-linkp-file-meta">
            {[fileSize, domain].filter(Boolean).join(" · ")}
          </span>
        </span>
        <span className="fb-linkp-open">Open<span aria-hidden="true"> ›</span></span>
      </div>
    </div>
  ) : (
    <div className="fb-linkp-body">
      {social || reelLink ? null : siteRow}
      {cardTitle ? <span className="fb-linkp-title" dir="auto">{cardTitle}</span> : null}
      {description && !reelCover && !directVideo && !directAudio
        ? <span className="fb-linkp-description" dir="auto">{description}</span>
        : null}
      {invite && preview ? <span className="fb-linkp-invite">{invite.note}</span> : null}
      {footer}
    </div>
  );

  if (!preview) {
    if (pending) {
      return (
        <div className="fb-linkp fb-linkp-chip">
          <a
            ref={anchorRef}
            className="fb-linkp-link fb-linkp-chip-link"
            href={requestUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-busy
          >
            <span className="fb-linkp-chip-label">Open link</span>
            <span className="fb-linkp-chip-sep" aria-hidden>·</span>
            <span className="fb-linkp-domain">{host}</span>
          </a>
        </div>
      );
    }

    // The lookup genuinely returned nothing. This is the honest card: a host
    // letter tile, no invented picture, and the same single navigable anchor.
    return (
      <div className="fb-linkp fb-linkp-unavailable">
        <a
          className="fb-linkp-link"
          href={requestUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-busy="false"
        >
          <span className="fb-linkp-unavailable-row">
            <span className="fb-linkp-tile fb-linkp-tile-lg" aria-hidden="true">{tileLetter(host)}</span>
            <span className="fb-linkp-unavailable-copy">
              <span className="fb-linkp-unavailable-title">Preview unavailable</span>
              <span className="fb-linkp-domain">{displayHost}</span>
            </span>
          </span>
          <span className="fb-linkp-open">Open link<span aria-hidden="true"> ›</span></span>
        </a>
      </div>
    );
  }

  return (
    <div
      className={cardClasses.join(" ")}
      style={cardClasses.includes("fb-linkp-ratio")
        ? ({ "--fb-linkp-ratio": sourceRatio } as CSSProperties)
        : undefined}
    >
      <a
        ref={anchorRef}
        className="fb-linkp-link"
        href={requestUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-busy="false"
      >
        {media}
        {body}
      </a>
      {embedControls}
    </div>
  );
}
