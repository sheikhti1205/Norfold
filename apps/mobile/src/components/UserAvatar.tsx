import { useEffect, useState } from "react";
import "./avatarShape.css";

/**
 * Two-letter initials from a display name; never touches other fields.
 * Canonical home for this helper (L-CONSOLIDATE): ProfileHero re-exports it
 * so existing importers keep working without a ProfileHero→UserAvatar→
 * ProfileHero import cycle.
 */
export function initialsFor(username: string): string {
  const parts = username.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0]!}${parts[parts.length - 1]![0]!}`.toUpperCase();
}

export interface UserAvatarProps {
  avatarUrl?: string | null;
  /** Username seed for initials. Blank/absent falls back to a generic glyph. */
  username?: string | null;
  /** Rendered square size in CSS pixels. */
  size?: number;
  className?: string;
  /** Profile pictures are squircles; a circle is opt-in. */
  shape?: "circle" | "squircle";
  /**
   * Paint a `blob:` URL as well. Only for a URL this app just created from a
   * local File (`URL.createObjectURL`) — never for profile data.
   */
  allowObjectUrl?: boolean;
}

/** One automatic retry per URL: enough to recover a transient failure, too few
 *  to hammer a genuinely broken one. The first load already happened. */
const RETRY_BUDGET = 1;
/** A failed tile waits this long for an online/visible signal before assuming
 *  a silent transient error (timeout, 5xx with no network event) and retrying
 *  on its own. Still one retry: the budget is shared by every trigger. */
const RETRY_GRACE_MS = 3000;

/**
 * The only URL this component will paint. `avatar_url` is profile data, so it
 * is not trusted as an attribute value: an absolute http(s) URL is resolved and
 * re-serialised, and anything else (`javascript:`, `data:`, `blob:`, garbage)
 * falls through to the initials tier instead of reaching `<img src>`.
 */
export function safeAvatarUrl(
  value: string | null | undefined,
  { allowObjectUrl = false }: { allowObjectUrl?: boolean } = {},
): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  const base = typeof window === "undefined" ? "https://norfold.invalid" : window.location.origin;
  let parsed: URL;
  try {
    parsed = new URL(raw, base);
  } catch {
    return null;
  }
  if (parsed.protocol === "blob:") return allowObjectUrl ? parsed.href : null;
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  return parsed.href;
}

/** Neutral person glyph used when there is neither an image nor a username. */
function GenericAvatarGlyph({ size }: { size: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={Math.round(size * 0.6)}
      height={Math.round(size * 0.6)}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="8" r="3.4" />
      <path d="M5.5 19.5a6.5 6.5 0 0 1 13 0" />
    </svg>
  );
}

/**
 * Canonical avatar. Resolves in order: remote image -> initials -> generic
 * glyph. A failed image load drops to the next tier, so a broken-image icon is
 * never shown. Decorative by default (`aria-hidden`) because the user's name is
 * rendered adjacent to every call site; pass a `className` to restyle.
 *
 * A failure is remembered per URL with a bounded retry budget, not for the
 * instance's lifetime: the conversation header outlives a route transition, so
 * one offline moment used to pin initials for the whole session while another
 * instance of the same avatar recovered. The fallback stays painted while a
 * retry loads; the retry image is an overlay until `onLoad` promotes it.
 */
export function UserAvatar({ avatarUrl, username, size = 40, className = "", shape = "squircle", allowObjectUrl = false }: UserAvatarProps) {
  const url = safeAvatarUrl(avatarUrl, { allowObjectUrl });
  const [failure, setFailure] = useState<{ url: string; retries: number } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const name = (username ?? "").trim();
  // Keyed by URL, so a failure (and its spent budget) never follows the tile
  // to a different picture.
  const failed = failure && failure.url === url ? failure : null;
  const showImage = Boolean(url) && (!failed || retrying);
  const showFallback = !showImage || retrying;

  // A new URL starts with a clean slate, including a retry already in flight.
  useEffect(() => {
    setFailure(null);
    setRetrying(false);
  }, [url]);

  // One bounded retry, started by the first sign the failure may have been
  // transient: the network coming back, the tab becoming visible again, or a
  // grace period for an error that fired no event at all.
  useEffect(() => {
    if (!failed || retrying || failed.retries >= RETRY_BUDGET) return;
    let cancelled = false;
    const retry = () => {
      if (cancelled) return;
      // Offline is a known failure; wait for the `online` event instead.
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      setRetrying(true);
    };
    const onVisibility = () => { if (document.visibilityState === "visible") retry(); };
    const timer = setTimeout(retry, RETRY_GRACE_MS);
    window.addEventListener("online", retry);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.removeEventListener("online", retry);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [failed, retrying]);

  const fallback = name ? (
    <span
      className="font-semibold leading-none"
      style={{ fontSize: Math.max(10, Math.round(size * 0.4)) }}
    >
      {initialsFor(name)}
    </span>
  ) : (
    <GenericAvatarGlyph size={size} />
  );

  return (
    <span
      aria-hidden="true"
      data-testid="user-avatar"
      className={`relative flex flex-none items-center justify-center overflow-hidden bg-surface-container text-on-surface ${shape === "squircle" ? "fb-avatar-squircle" : "rounded-full"} ${className}`}
      style={{ width: size, height: size }}
    >
      {showImage ? (
        <img
          src={url as string}
          alt=""
          width={size}
          height={size}
          className={`${retrying && failed ? "absolute inset-0" : ""} h-full w-full object-cover`}
          onError={() => {
            setRetrying(false);
            setFailure((prev) => prev && prev.url === url
              ? { url: url as string, retries: Math.min(prev.retries + 1, RETRY_BUDGET) }
              : { url: url as string, retries: 0 });
          }}
          onLoad={() => {
            // A successful retry: the same node keeps painting while the
            // fallback underneath is removed.
            if (!retrying) return;
            setFailure(null);
            setRetrying(false);
          }}
        />
      ) : null}
      {showFallback ? fallback : null}
    </span>
  );
}
