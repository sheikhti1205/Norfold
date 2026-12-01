import { useEffect, useRef, useState, type CSSProperties } from "react";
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
 * The anchor is always present and always navigates to the normalized
 * destination, so the parent can omit the duplicate inline URL while metadata is
 * pending or unavailable. The request starts only when the card is near the
 * viewport and the document is visible; a hidden or very long transcript does
 * not eagerly contact the service for every link it contains.
 *
 * The card has two shapes and no third. A picture that is small on either side
 * or roughly square is a 64px thumb beside the copy; only a large, genuinely
 * wide picture earns a clamped-aspect banner with the copy below it. With no
 * usable Open Graph image there is no image slot at all: no empty box, no
 * placeholder, no skeleton reserving space. A 16px site logo may sit in the
 * footer, immediately before the domain; it is never the picture slot, and when
 * the site exposes no usable icon the footer is the domain alone.
 *
 * An address this module cannot preview (HTTP, credentials, an internal host)
 * renders nothing here at all: the parent keeps its own safe anchor as the only
 * representation. A link whose metadata failed keeps that same single anchor
 * with the destination host as its title; there is no status line and no retry
 * control under a failed link.
 *
 * Invariant for the parent: whenever `isPreviewableLink(href)` is true this
 * component renders exactly one anchor, so hiding the inline URL for that
 * segment is always safe.
 */

type PreviewState =
  | { kind: "loading"; url: string }
  | { kind: "ready"; url: string; preview: LinkPreview }
  | { kind: "unavailable"; url: string };

/** Start slightly before the card is on screen so the row rarely reflows. */
const VISIBILITY_MARGIN = "100px";

/** Below this on either side, a picture is a thumb rather than a banner. */
const THUMB_MIN_EDGE = 200;
/** A picture this close to square is a thumb even when it is large. */
const THUMB_SQUARE_TOLERANCE = 0.05;
const BANNER_ASPECT_MIN = 1.6;
const BANNER_ASPECT_MAX = 2.2;
const BANNER_ASPECT_DEFAULT = 1.9;

type ImageMode = "thumb" | "banner";

function hostnameOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

/**
 * The rule real clients use: a picture under 200px on either side, or one that
 * is roughly square, is cropped to a thumb; only a large, clearly wide picture
 * earns a banner. Unknown dimensions fall back to the thumb, so unverified
 * metadata can never stretch a picture into a shape it does not have.
 */
function imageMode(preview: LinkPreview): ImageMode {
  const width = preview.imageWidth;
  const height = preview.imageHeight;
  if (!width || !height) return "thumb";
  if (width < THUMB_MIN_EDGE || height < THUMB_MIN_EDGE) return "thumb";
  if (Math.abs(1 - width / height) < THUMB_SQUARE_TOLERANCE) return "thumb";
  return "banner";
}

/** The declared ratio, clamped so a banner is always a wide strip. */
function bannerAspect(preview: LinkPreview): number {
  const width = preview.imageWidth;
  const height = preview.imageHeight;
  if (!width || !height) return BANNER_ASPECT_DEFAULT;
  const ratio = width / height;
  if (!Number.isFinite(ratio) || ratio <= 0) return BANNER_ASPECT_DEFAULT;
  return Math.min(BANNER_ASPECT_MAX, Math.max(BANNER_ASPECT_MIN, ratio));
}

export function GenericLinkPreview({ href }: { href: string }) {
  const requestUrl = normalizePreviewUrl(href);
  const host = requestUrl ? hostnameOf(requestUrl) : "";
  const anchorRef = useRef<HTMLAnchorElement>(null);
  const requestId = useRef(0);
  const [state, setState] = useState<PreviewState | null>(null);
  const [brokenImage, setBrokenImage] = useState<string | null>(null);
  const [brokenIcon, setBrokenIcon] = useState<string | null>(null);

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
  const domain = preview && title.toLowerCase() !== host.toLowerCase() ? host : null;
  const mode = preview && imageSrc ? imageMode(preview) : null;
  const banner = mode === "banner";
  const aspectStyle = banner && preview
    ? ({ "--fb-linkp-aspect": bannerAspect(preview).toFixed(2) } as CSSProperties)
    : undefined;

  return (
    <div className={banner ? "fb-linkp fb-linkp-banner" : "fb-linkp"}>
      <a
        ref={anchorRef}
        className="fb-linkp-link"
        href={requestUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-busy={loading}
      >
        {mode === "thumb" && imageSrc ? (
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
        ) : null}
        {mode === "banner" && imageSrc ? (
          <img
            className="fb-linkp-banner-image fb-media-shape"
            style={aspectStyle}
            src={imageSrc}
            alt=""
            loading="lazy"
            decoding="async"
            onError={() => setBrokenImage(imageSrc)}
          />
        ) : null}
        <span className="fb-linkp-text" dir="auto">
          {siteName ? <span className="fb-linkp-site">{siteName}</span> : null}
          <span className="fb-linkp-title">{title}</span>
          {preview?.description ? <span className="fb-linkp-description">{preview.description}</span> : null}
          {domain || iconSrc ? (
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
          ) : null}
        </span>
      </a>
    </div>
  );
}
