import { useEffect, useRef, useState } from "react";
import {
  fetchLinkPreview,
  isAllowedPreviewIcon,
  isAllowedPreviewImage,
  normalizePreviewUrl,
  type LinkPreview,
} from "../services/linkPreview";
import "./GenericLinkPreview.css";

/**
 * One automatic generic-site preview for one already-safe chat link.
 *
 * The anchor is always present and always navigates to the normalized https
 * destination, so the parent can omit the duplicate inline URL while metadata is
 * pending or unavailable. The request starts only when the card is near the
 * viewport and the document is visible; a hidden or very long transcript does
 * not eagerly contact the service for every link it contains.
 *
 * There is one fallback ladder and no empty box:
 *   1. rich card or pin — a preview payload is always shown as a card, even
 *      without a picture. A wide picture becomes a full-width banner above the
 *      copy; a square or portrait picture is a 64px thumb, or the 2:3 pin tile
 *      for a Pinterest destination or a YouTube Short;
 *   2. compact provider card — for a known login-walled, invite or mail
 *      destination whose lookup returned nothing: the provider, a subject
 *      derived from the path, and an honest "private or unavailable" note;
 *   3. compact chip — `Open link · host`, used while loading, after a failed
 *      lookup for any other host, or on the first frame before the lookup
 *      starts, so the only affordance is never a bare unlabeled host;
 *   4. plain anchor — the parent's own safe anchor for an address this module
 *      must not preview (HTTP, credentials, internal host).
 *
 * Shape is driven by the metadata's own aspect ratio, not by the site: a
 * ratio of at least 1.6 is a banner (bounded at 16:9), everything below that is
 * the thumb or the pin tile. The static CSS test forbids a class named after the
 * old banner, so the shape class is `fb-linkp-wide`.
 *
 * Click-to-load embeds (Facebook posts, Pinterest pins) are allowlisted by
 * destination. They mount only after the reader activates the visible control,
 * never while scrolling, and the iframe is given no credential, cookie or
 * referrer from Norfold. A close control returns focus to the trigger.
 *
 * Invariant for the parent: whenever `isPreviewableLink(href)` is true this
 * component renders exactly one anchor. The embed controls are native buttons
 * outside that anchor, so hiding the inline URL for a previewed segment is
 * always safe.
 */

type PreviewState =
  | { kind: "loading"; url: string }
  | { kind: "ready"; url: string; preview: LinkPreview }
  | { kind: "unavailable"; url: string };

/** Start slightly before the card is on screen so the row rarely reflows. */
const VISIBILITY_MARGIN = "100px";

/** A Pinterest pin is a tall 2:3 tile; the picture is capped at 280px high. */
const PINTEREST_HOSTS = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|co\.[a-z]{2}|[a-z]{2,3})$/i;
const PINIMG_HOST = /^(?:[a-z0-9-]+\.)*pinimg\.com$/i;

/** Facebook owns its subdomains; the base name must still end the host. */
const FACEBOOK_HOSTS = /^(?:[a-z0-9-]+\.)*facebook\.com$/i;

const INSTAGRAM_HOSTS = /^(?:[a-z0-9-]+\.)*instagram\.com$/i;
const LINKEDIN_HOSTS = /^(?:[a-z0-9-]+\.)*linkedin\.com$/i;
const YOUTUBE_HOSTS = /^(?:[a-z0-9-]+\.)*youtube\.com$/i;
const X_HOSTS = /^(?:[a-z0-9-]+\.)*(?:x\.com|twitter\.com)$/i;

/** A single-segment Instagram path is a profile unless it is a product page. */
const INSTAGRAM_RESERVED = new Set([
  "about", "accounts", "challenge", "developer", "direct", "directory",
  "emails", "explore", "legal", "press", "reel", "reels", "stories", "tv", "web",
]);

const OUTLOOK_HOSTS = new Set(["outlook.live.com", "outlook.office.com"]);

/** A picture at or above this width/height ratio becomes the banner. */
const WIDE_IMAGE_RATIO = 1.6;
const MAX_BANNER_ASPECT_RATIO = 16 / 9;
/** The banner's reserve box is capped at the card's max width. */
const BANNER_MAX_WIDTH = 420;

/**
 * The provider is known from the destination alone, so a vertical pin can never
 * be mistaken for a wide banner even before its metadata arrives.
 */
export function isPinterestLink(href: string): boolean {
  try {
    const host = new URL(href).hostname.toLowerCase().replace(/^www\./, "");
    return PINTEREST_HOSTS.test(host)
      || PINIMG_HOST.test(host)
      || host === "pin.it";
  } catch {
    return false;
  }
}

/**
 * `youtube.com/shorts/<id>` is a portrait player and its picture is 405x720, so
 * it gets the deterministic 2:3 tile. A normal `watch?v=` link stays
 * ratio-driven: a 1280x720 video is a banner, not a pin.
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

export interface ProviderFallback {
  /** The provider's own name, never a claim about the page's visibility. */
  provider: string;
  /** A short subject derived from the destination path alone. */
  subject: string;
  /** An invitation link reuses this shape for a real metadata answer. */
  invite: boolean;
}

function pathSegments(url: URL): string[] {
  return url.pathname
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment) => segment.toLowerCase());
}

/**
 * A login-walled, invite-only or mail destination, recognized from the URL.
 *
 * Facebook sends Open Graph only to an anonymous request; a private group and a
 * signed-in inbox send none at all. When metadata is unavailable the card can
 * still say what the destination is instead of shrinking to a bare host chip.
 * This is a description of the link, not a guess: the rendered note admits both
 * causes ("private or unavailable") and no picture is invented.
 */
export function getProviderFallback(href: string): ProviderFallback | null {
  const normalized = normalizePreviewUrl(href);
  if (!normalized) return null;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const segments = pathSegments(url);
  const first = (segments[0] ?? "").toLowerCase();

  if (FACEBOOK_HOSTS.test(host)) {
    if (first === "groups") return { provider: "Facebook", subject: "Facebook group", invite: false };
    if (segments.includes("reel") || segments.includes("reels")) {
      return { provider: "Facebook", subject: "Facebook reel", invite: false };
    }
    if (first === "watch" || first === "video.php" || segments.includes("videos")) {
      return { provider: "Facebook", subject: "Facebook video", invite: false };
    }
    if (first === "permalink.php" || first === "story.php" || segments.includes("posts")) {
      return { provider: "Facebook", subject: "Facebook post", invite: false };
    }
    return null;
  }

  if (INSTAGRAM_HOSTS.test(host)) {
    if (segments.includes("reel") || segments.includes("reels")) {
      return { provider: "Instagram", subject: "Instagram reel", invite: false };
    }
    if (segments.includes("tv")) return { provider: "Instagram", subject: "Instagram video", invite: false };
    if (segments.includes("p")) return { provider: "Instagram", subject: "Instagram post", invite: false };
    if (segments.length === 1 && !INSTAGRAM_RESERVED.has(first)) {
      return { provider: "Instagram", subject: "Instagram profile", invite: false };
    }
    return null;
  }

  if (LINKEDIN_HOSTS.test(host)) {
    if (first === "posts" || (first === "feed" && (segments[1] ?? "").toLowerCase() === "update")) {
      return { provider: "LinkedIn", subject: "LinkedIn post", invite: false };
    }
    return null;
  }

  if (host === "mail.google.com") return { provider: "Gmail", subject: "Gmail message", invite: false };
  if (OUTLOOK_HOSTS.has(host)) return { provider: "Outlook", subject: "Outlook message", invite: false };

  if (host === "chat.whatsapp.com") {
    return { provider: "WhatsApp", subject: "WhatsApp group invite", invite: true };
  }
  if (host === "whatsapp.com" && first === "channel") {
    return { provider: "WhatsApp", subject: "WhatsApp channel", invite: false };
  }

  if (host === "t.me" || host === "telegram.me") {
    if (first.startsWith("+") || first === "joinchat") {
      return { provider: "Telegram", subject: "Telegram invite", invite: true };
    }
    if (segments.length >= 2) return { provider: "Telegram", subject: "Telegram post", invite: false };
    if (segments.length === 1) return { provider: "Telegram", subject: "Telegram channel", invite: false };
    return null;
  }

  if (X_HOSTS.test(host)) {
    if (first === "status" || (segments[1] ?? "").toLowerCase() === "status") {
      return { provider: "X", subject: "X post", invite: false };
    }
    return null;
  }

  if (PINTEREST_HOSTS.test(host)) {
    if (first === "ideas") return { provider: "Pinterest", subject: "Pinterest idea", invite: false };
    if (first === "pin") return null;
    if (segments.length === 1) return { provider: "Pinterest", subject: "Pinterest profile", invite: false };
    if (segments.length === 2) return { provider: "Pinterest", subject: "Pinterest board", invite: false };
    return null;
  }

  return null;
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
  const host = url.hostname.toLowerCase().replace(/^www\./, "");

  if (FACEBOOK_HOSTS.test(host) && facebookPostPath(url)) {
    return {
      provider: "facebook",
      src: `https://www.facebook.com/plugins/post.php?href=${encodeURIComponent(normalized)}&show_text=true`,
      title: "Facebook post preview",
      triggerLabel: "Preview post",
      allow: "encrypted-media; fullscreen; picture-in-picture",
      width: BANNER_MAX_WIDTH,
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
        width: BANNER_MAX_WIDTH,
        height: 630,
        aspectRatio: "2 / 3",
      };
    }
  }

  return null;
}

type CardShape = "chip" | "card" | "pin" | "wide" | "provider";

function hostnameOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

export function GenericLinkPreview({ href }: { href: string }) {
  const requestUrl = normalizePreviewUrl(href);
  const host = requestUrl ? hostnameOf(requestUrl) : "";
  const pinterest = requestUrl ? isPinterestLink(requestUrl) : false;
  const shortVideo = requestUrl ? isYouTubeShortLink(requestUrl) : false;
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const requestId = useRef(0);
  const [state, setState] = useState<PreviewState | null>(null);
  const [brokenImage, setBrokenImage] = useState<string | null>(null);
  const [brokenIcon, setBrokenIcon] = useState<string | null>(null);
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

    const begin = () => {
      if (disposed || started || !nearby) return;
      if (document.visibilityState === "hidden") return;
      started = true;
      setState((previous) => (
        previous && previous.url === requestUrl && previous.kind === "ready"
          ? previous
          : { kind: "loading", url: requestUrl }
      ));
      void fetchLinkPreview(requestUrl, { signal: controller.signal }).then((preview) => {
        if (disposed || requestId.current !== id) return;
        setState(preview
          ? { kind: "ready", url: requestUrl, preview }
          : { kind: "unavailable", url: requestUrl });
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") begin();
    };
    document.addEventListener("visibilitychange", onVisibility);

    let disconnect: (() => void) | null = null;
    if (typeof IntersectionObserver === "undefined") {
      // Older WebView and jsdom: one ordinary request once this effect runs.
      nearby = true;
      begin();
    } else {
      const observer = new IntersectionObserver((entries) => {
        nearby = entries.some((entry) => entry.isIntersecting);
        if (nearby) begin();
      }, { rootMargin: VISIBILITY_MARGIN });
      observer.observe(element);
      disconnect = () => observer.disconnect();
    }

    return () => {
      disposed = true;
      disconnect?.();
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
      requestId.current += 1;
    };
  }, [requestUrl]);

  // A new destination is a new card; an embed opened for the old one must not
  // stay mounted over the new metadata.
  useEffect(() => {
    setEmbedOpen(false);
    embedWasOpen.current = false;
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
  const preview = current?.kind === "ready" ? current.preview : null;
  // Silent in-flight state: it only sets `aria-busy`; nothing extra is painted.
  const loading = current?.kind === "loading";
  const imageSrc = preview && preview.imageDataUrl !== brokenImage
    && isAllowedPreviewImage(preview.imageDataUrl)
    ? preview.imageDataUrl
    : null;
  // Footer logo only. It never becomes the image slot, and a rejected or broken
  // one simply removes itself instead of leaving a 16px hole.
  const iconSrc = preview && preview.iconDataUrl !== brokenIcon
    && isAllowedPreviewIcon(preview.iconDataUrl)
    ? preview.iconDataUrl
    : null;
  const title = preview?.title ?? host;
  const label = preview?.siteName ?? null;
  const siteName = label && label !== title && label.toLowerCase() !== host.toLowerCase()
    ? label
    : null;
  // The destination is always shown on a ready card so "open original" is
  // visible even when the title repeats the host.
  const domain = preview ? host : null;

  const imageRatio = preview?.imageWidth && preview?.imageHeight
    ? preview.imageWidth / preview.imageHeight
    : null;
  const provider = requestUrl ? getProviderFallback(requestUrl) : null;
  // The compact provider card is the rung between a rich card and the chip. It
  // appears only after the lookup has actually failed, so the loading chip is
  // never skipped; an invitation with a real answer reuses the same shape with
  // the provider's own title instead of the note.
  const fallback = provider && current?.kind === "unavailable" ? provider : null;
  const inviteCard = provider && provider.invite && preview ? provider : null;
  const compact = fallback ?? inviteCard;
  // Content-driven shape. A payload always yields a card; only loading and a
  // failed lookup are the chip, unless the destination is a known provider.
  const shape: CardShape = compact
    ? "provider"
    : !preview
      ? "chip"
      : imageSrc && imageRatio !== null && imageRatio >= WIDE_IMAGE_RATIO
        ? "wide"
        : (pinterest || shortVideo) && imageSrc
          ? "pin"
          : "card";

  const embed = preview ? getLinkEmbed(requestUrl) : null;
  const bannerAspect = imageRatio !== null
    ? Math.min(imageRatio, MAX_BANNER_ASPECT_RATIO)
    : MAX_BANNER_ASPECT_RATIO;
  // width/height reserve the same capped box the inline aspect-ratio paints,
  // so the copy never jumps and the cap is observable without layout.
  const bannerHeight = Math.round(BANNER_MAX_WIDTH / bannerAspect);

  const footer = domain || iconSrc ? (
    <span className="fb-linkp-footer">
      {iconSrc ? (
        <img
          className="fb-linkp-icon"
          src={iconSrc}
          alt=""
          width={16}
          height={16}
          loading="lazy"
          decoding="async"
          onError={() => setBrokenIcon(iconSrc)}
        />
      ) : null}
      {domain ? <span className="fb-linkp-domain">{domain}</span> : null}
    </span>
  ) : null;

  const copy = (
    <span className="fb-linkp-text" dir="auto">
      {siteName ? <span className="fb-linkp-site">{siteName}</span> : null}
      <span className="fb-linkp-title">{title}</span>
      {preview?.description ? <span className="fb-linkp-description">{preview.description}</span> : null}
      {footer}
    </span>
  );

  const media = shape === "wide" && imageSrc ? (
    <img
      className="fb-linkp-wide-image fb-media-shape"
      src={imageSrc}
      alt=""
      width={BANNER_MAX_WIDTH}
      height={bannerHeight}
      // Reserve the height before the picture paints so the copy never jumps.
      style={{ aspectRatio: String(bannerAspect) }}
      loading="lazy"
      decoding="async"
      onError={() => setBrokenImage(imageSrc)}
    />
  ) : shape === "pin" && imageSrc ? (
    <img
      className="fb-linkp-pin-image fb-media-shape"
      src={imageSrc}
      alt=""
      width={preview?.imageWidth ?? 600}
      height={preview?.imageHeight ?? 900}
      loading="lazy"
      decoding="async"
      onError={() => setBrokenImage(imageSrc)}
    />
  ) : shape === "card" && imageSrc ? (
    <img
      className="fb-linkp-thumb fb-media-shape"
      src={imageSrc}
      alt=""
      width={64}
      height={64}
      loading="lazy"
      decoding="async"
      onError={() => setBrokenImage(imageSrc)}
    />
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

  return (
    <div className={`fb-linkp fb-linkp-${shape}`}>
      <a
        ref={anchorRef}
        className={shape === "chip" ? "fb-linkp-link fb-linkp-chip-link" : "fb-linkp-link"}
        href={requestUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-busy={loading}
      >
        {shape === "chip" ? (
          <>
            <span className="fb-linkp-chip-label">Open link</span>
            <span className="fb-linkp-chip-sep" aria-hidden>·</span>
            <span className="fb-linkp-domain">{host}</span>
          </>
        ) : shape === "provider" && compact ? (
          <>
            <span className="fb-linkp-provider-name">{compact.provider}</span>
            <span className="fb-linkp-provider-title" dir="auto">{preview ? title : compact.subject}</span>
            {preview ? footer : (
              // Deliberately admits either cause: the link is not asserted to
              // be private, and no thumbnail is invented for it.
              <span className="fb-linkp-provider-note">Private or unavailable — open to view</span>
            )}
          </>
        ) : (
          <>
            {media}
            {copy}
          </>
        )}
      </a>
      {shape !== "chip" ? embedControls : null}
    </div>
  );
}
