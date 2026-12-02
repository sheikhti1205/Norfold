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
 * The anchor is always present and always navigates to the normalized
 * destination, so the parent can omit the duplicate inline URL while metadata is
 * pending or unavailable. The request starts only when the card is near the
 * viewport and the document is visible; a hidden or very long transcript does
 * not eagerly contact the service for every link it contains.
 *
 * There is one fallback ladder and no empty box:
 *   1. rich card — validated title/description/domain, with a 64px square thumb
 *      when the metadata carries a usable picture;
 *   2. compact chip — `Open link · host`, used while loading and after a failed
 *      lookup, so the only affordance is never a bare unlabeled host;
 *   3. plain anchor — the parent's own safe anchor for an address this module
 *      must not preview (HTTP, credentials, internal host).
 *
 * Shape is chosen deterministically from the URL and the known provider, not
 * from raw pixels alone: a Pinterest / pinimg destination is a tall 2:3 tile,
 * everything else is the 64px row. The old wide banner and its 180px ceiling are
 * gone.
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

/** A Pinterest pin is a tall 2:3 tile; the picture is capped at 280px high. */
const PINTEREST_HOSTS = /^(?:[a-z0-9-]+\.)*pinterest\.(?:com|co\.[a-z]{2}|[a-z]{2,3})$/i;
const PINIMG_HOST = /^(?:[a-z0-9-]+\.)*pinimg\.com$/i;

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

type CardShape = "chip" | "card" | "pin";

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

  // The ladder, in order. A known Pinterest destination only gets its tile when
  // a usable picture exists; without one it is the same chip every other failed
  // lookup uses.
  const shape: CardShape = !preview
    ? "chip"
    : pinterest
      ? (imageSrc ? "pin" : "chip")
      : "card";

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

  if (shape === "chip") {
    return (
      <div className="fb-linkp fb-linkp-chip">
        <a
          ref={anchorRef}
          className="fb-linkp-link fb-linkp-chip-link"
          href={requestUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-busy={loading}
        >
          <span className="fb-linkp-chip-label">Open link</span>
          <span className="fb-linkp-chip-sep" aria-hidden>·</span>
          <span className="fb-linkp-domain">{host}</span>
        </a>
      </div>
    );
  }

  if (shape === "pin") {
    return (
      <div className="fb-linkp fb-linkp-pin">
        <a
          ref={anchorRef}
          className="fb-linkp-link"
          href={requestUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-busy={false}
        >
          <img
            className="fb-linkp-pin-image fb-media-shape"
            src={imageSrc!}
            alt=""
            width={preview?.imageWidth ?? 600}
            height={preview?.imageHeight ?? 900}
            loading="lazy"
            decoding="async"
            onError={() => setBrokenImage(imageSrc)}
          />
          {copy}
        </a>
      </div>
    );
  }

  return (
    <div className="fb-linkp fb-linkp-card">
      <a
        ref={anchorRef}
        className="fb-linkp-link"
        href={requestUrl}
        target="_blank"
        rel="noopener noreferrer"
        aria-busy={false}
      >
        {imageSrc ? (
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
        {copy}
      </a>
    </div>
  );
}
