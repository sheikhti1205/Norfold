import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import { extractYouTubeId } from "@norfold/shared";
import { ExternalLink, Maximize2, PlayCircle, X } from "lucide-react";
import { useModalBack } from "../hooks/useModalBack";
import { useHoverLabel } from "./HoverLabel";
import { motionDurations, motionEasings } from "./uiMotion";
import "./YouTubeEmbed.css";

/** Poster fades out as the player fades in, inside the reserved aspect-video box. */
const posterTransition = {
  type: "tween",
  duration: motionDurations.standard,
  ease: motionEasings.out,
} as const;

const playerTransition = {
  type: "tween",
  duration: motionDurations.standard,
  ease: motionEasings.inOut,
} as const;

/**
 * Fixed metadata endpoint. The query is rebuilt from the validated id, so a
 * pasted tracking query or fragment is never forwarded to YouTube.
 */
const OEMBED_ENDPOINT = "https://www.youtube.com/oembed";
const TITLE_TIMEOUT_MS = 5_000;
const TITLE_MAX_LENGTH = 200;
const TITLE_CACHE_LIMIT = 50;

/**
 * Successful provider titles only, keyed by the validated id. A failed lookup
 * is not cached, so the next mount may retry; the map is bounded because chat
 * threads can mention many videos.
 */
const titleCache = new Map<string, string>();

function canonicalWatchUrl(videoId: string): string {
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * The poster is addressed from the validated id on YouTube's image CDN. mq is
 * the 16:9 frame the card reserves; hq is the 4:3 fallback, cropped back to the
 * same frame by `object-fit: cover`. No provider-supplied thumbnail URL is used.
 */
function posterSource(videoId: string, stage: "mq" | "hq") {
  return stage === "mq"
    ? { src: `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`, width: 320, height: 180 }
    : { src: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`, width: 480, height: 360 };
}

/** Provider title accepted only as a bounded plain string, never as markup. */
function realTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.replace(/\s+/g, " ").trim();
  return title.length > 0 && title.length <= TITLE_MAX_LENGTH ? title : null;
}

function rememberTitle(videoId: string, title: string): void {
  if (titleCache.size >= TITLE_CACHE_LIMIT) {
    const oldest = titleCache.keys().next();
    if (oldest.done === false) titleCache.delete(oldest.value);
  }
  titleCache.set(videoId, title);
}

async function fetchYouTubeTitle(videoId: string, signal: AbortSignal): Promise<string | null> {
  const cached = titleCache.get(videoId);
  if (cached) return cached;
  try {
    const query = new URLSearchParams({ url: canonicalWatchUrl(videoId), format: "json" });
    const response = await fetch(`${OEMBED_ENDPOINT}?${query.toString()}`, {
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const payload: unknown = await response.json();
    if (typeof payload !== "object" || payload === null) return null;
    const title = realTitle((payload as { title?: unknown }).title);
    if (title) rememberTitle(videoId, title);
    return title;
  } catch {
    // CORS, offline and aborts are all "no title": playback must not depend on
    // this request, and the card states an honest fallback instead.
    return null;
  }
}

/**
 * One iframe factory. The source is always built from the validated 11-char
 * id and the fixed embed origin: a raw pasted URL never reaches `src`.
 */
function EmbedFrame({ videoId, title }: { videoId: string; title: string }) {
  return (
    <iframe
      className="h-full w-full"
      src={`https://www.youtube.com/embed/${videoId}`}
      title={title}
      allow="autoplay; encrypted-media; picture-in-picture"
      allowFullScreen
      loading="lazy"
      referrerPolicy="strict-origin-when-cross-origin"
    />
  );
}

/** The compact title clamp lives in the component so the line count is bounded. */
const compactTitleStyle: CSSProperties = {
  display: "-webkit-box",
  WebkitBoxOrient: "vertical",
  WebkitLineClamp: 2,
  overflow: "hidden",
};

/**
 * The poster frame keeps the shared media shape but at the chat thumb's own
 * 12px step; the width stays fixed so the row cannot grow with the bubble.
 */
const compactPosterStyle = {
  width: 112,
  flex: "none",
  "--fb-media-radius": ".75rem",
} as CSSProperties;

/**
 * Lite-embed pattern: a real poster holds the 16:9 area and the iframe only
 * mounts once playback is requested, crossfading in. The iframe never animates
 * continuously, a YouTube player and transforms don't mix.
 *
 * `compact` is the chat bubble variant: one bounded row with the poster, the
 * provider title and the domain. The poster is a play control that opens the
 * full-screen overlay; the transcript itself never embeds an iframe, so a single
 * link message cannot reserve a large player area. Without it the component
 * keeps the post/editor layout.
 *
 * The overlay is a portal above the app: dim scrim, close control, Escape,
 * hardware/browser Back (through the shared back interceptor), focus moved in
 * and returned to the trigger, and click-to-play (no autoplay with sound).
 */
export function YouTubeEmbed({ url, compact = false }: { url: string; compact?: boolean }) {
  const videoId = extractYouTubeId(url);
  const [failed, setFailed] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [poster, setPoster] = useState<{ id: string; stage: "mq" | "hq" | "failed" } | null>(null);
  const [meta, setMeta] = useState<{ id: string; title: string } | null>(null);
  const requestRef = useRef(0);
  const overlayRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const { hoverLabel } = useHoverLabel();

  const closeOverlay = () => setExpanded(false);

  // A different video (or a cleared field) returns to the poster state.
  useEffect(() => {
    setFailed(false);
    setPlaying(false);
    setExpanded(false);
  }, [videoId]);

  // A compact card names the video when the provider answers. The generation
  // fence means a late or wrong-id response can never repaint the next video.
  useEffect(() => {
    if (!compact || !videoId) return;
    const request = ++requestRef.current;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
    let alive = true;
    void fetchYouTubeTitle(videoId, controller.signal).then((title) => {
      clearTimeout(timeout);
      if (!alive || !title || requestRef.current !== request) return;
      setMeta({ id: videoId, title });
    });
    return () => {
      alive = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [compact, videoId]);

  // Hardware/browser back dismisses the overlay before the route changes.
  useModalBack(expanded, closeOverlay);

  // Overlay owns Escape, scroll lock, a small Tab loop and focus restoration.
  // The trigger is recorded on the press (not only when the effect runs), so the
  // reader returns to the control they actually used.
  useEffect(() => {
    if (!expanded) return;
    const container = overlayRef.current;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (restoreRef.current === null) restoreRef.current = active;
    closeRef.current?.focus();
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const focusable = (): HTMLElement[] => container
      ? Array.from(container.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ))
      : [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setExpanded(false);
        return;
      }
      if (event.key !== "Tab" || !container) return;
      const items = focusable();
      if (items.length === 0) {
        event.preventDefault();
        container.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const current = document.activeElement;
      if (!(current instanceof HTMLElement) || !container.contains(current)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && current === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && current === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      document.body.style.overflow = overflow;
      const target = restoreRef.current;
      if (target && document.contains(target)) target.focus();
    };
  }, [expanded]);

  if (!videoId) return null;
  const watchUrl = canonicalWatchUrl(videoId);
  const posterStage = poster !== null && poster.id === videoId ? poster.stage : "mq";
  const thumbnail = posterStage === "failed" ? null : posterSource(videoId, posterStage);
  const metaTitle = meta !== null && meta.id === videoId ? meta.title : null;
  const title = metaTitle ?? "YouTube video";

  /** Record the actual trigger first, so closing returns focus to that control. */
  const openOverlay = (event: { currentTarget: HTMLElement }) => {
    restoreRef.current = event.currentTarget;
    setExpanded(true);
  };

  const handlePosterError = () => {
    setPoster({ id: videoId, stage: posterStage === "mq" ? "hq" : "failed" });
  };

  const player = playing && !expanded ? (
    <motion.div
      key="player"
      className="absolute inset-0"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={playerTransition}
      data-testid="youtube-player"
    >
      <EmbedFrame videoId={videoId} title="Embedded YouTube video" />
    </motion.div>
  ) : null;

  const overlay = createPortal(
    <AnimatePresence>
      {expanded && (
        <motion.div
          ref={overlayRef}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/90 p-3"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={playerTransition}
          role="dialog"
          aria-modal="true"
          aria-label="Video player"
          data-testid="youtube-overlay"
          onClick={(event) => {
            if (event.target === event.currentTarget) setExpanded(false);
          }}
        >
          <div className="w-full max-w-[1100px]">
            <div className="mb-2 flex items-center justify-end">
              <button
                ref={closeRef}
                type="button"
                onClick={closeOverlay}
                aria-label="Close video"
                className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-full text-white hover:bg-white/15 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
                {...hoverLabel("Close video")}
              >
                <X size={22} aria-hidden />
              </button>
            </div>
            <div className="aspect-video w-full overflow-hidden rounded-m3-md bg-black">
              <EmbedFrame videoId={videoId} title="Embedded YouTube video" />
            </div>
            <a
              href={watchUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex min-h-[48px] items-center gap-2 text-xs text-white/80 hover:text-white"
            >
              <ExternalLink size={14} aria-hidden />
              Watch on YouTube
            </a>
          </div>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );

  if (failed) {
    if (compact) {
      return (
        <div className="fb-yt-preview fb-yt-blocked">
          <span>Playback is blocked here.</span>
          <a className="fb-yt-domain" href={watchUrl} target="_blank" rel="noopener noreferrer">
            YouTube
          </a>
        </div>
      );
    }
    return (
      <div className="flex flex-col items-center gap-2 rounded-m3-md border border-outline-variant p-4 text-sm text-on-surface-variant">
        <span>Embedded playback is blocked here.</span>
        <a
          href={watchUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1.5 font-medium text-on-surface"
        >
          <ExternalLink size={16} aria-hidden /> Open on YouTube
        </a>
      </div>
    );
  }

  if (compact) {
    return (
      <div className="fb-yt-preview" style={{ maxHeight: "7rem" }}>
        <div className="flex min-w-0 items-start gap-2">
          <div className="fb-yt-media fb-media-shape" style={compactPosterStyle}>
            <button
              type="button"
              className="fb-yt-poster"
              onClick={openOverlay}
              aria-label="Play video"
              data-testid="youtube-poster"
            >
              {thumbnail ? (
                <img
                  className="fb-yt-thumb"
                  src={thumbnail.src}
                  alt=""
                  width={thumbnail.width}
                  height={thumbnail.height}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={handlePosterError}
                />
              ) : (
                <span className="fb-yt-fallback">Preview unavailable</span>
              )}
              {thumbnail ? <span className="fb-yt-scrim" aria-hidden /> : null}
              <span className="fb-yt-play" aria-hidden>
                <PlayCircle size={22} />
              </span>
            </button>
          </div>
          <div className="flex min-w-0 flex-1 flex-col justify-center">
            <span className="fb-yt-title" style={compactTitleStyle}>{title}</span>
            <a className="fb-yt-domain" href={watchUrl} target="_blank" rel="noopener noreferrer">
              YouTube
            </a>
          </div>
        </div>
        {overlay}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-m3-md border border-outline-variant">
      <div className="relative aspect-video w-full bg-black">
        <AnimatePresence initial={false}>
          {/* The overlay owns playback while it is open. Keeping the inline
              iframe mounted would stream the same video twice: YouTube has no
              cross-frame pause, so both players keep audio running. It unmounts
              instead and comes back from the poster when the overlay closes. */}
          {player}
          {!playing && (
            <motion.button
              key="poster"
              type="button"
              className="absolute inset-0 flex w-full flex-col items-center justify-center gap-2 overflow-hidden bg-black text-white"
              initial={{ opacity: 1 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={posterTransition}
              onClick={() => setPlaying(true)}
              aria-label="Play video"
              data-testid="youtube-poster"
            >
              {thumbnail ? (
                <img
                  className="absolute inset-0 h-full w-full object-cover"
                  src={thumbnail.src}
                  alt=""
                  width={thumbnail.width}
                  height={thumbnail.height}
                  loading="lazy"
                  decoding="async"
                  referrerPolicy="no-referrer"
                  onError={handlePosterError}
                />
              ) : null}
              <span className="absolute inset-0 bg-black/60" aria-hidden />
              <span className="relative z-10 flex flex-col items-center gap-2">
                <PlayCircle size={48} aria-hidden />
                <span className="text-xs">Play video</span>
              </span>
            </motion.button>
          )}
        </AnimatePresence>
      </div>
      <div className="flex items-center justify-between gap-2 px-3 py-1.5">
        <a
          href={watchUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex min-h-[48px] items-center gap-2 text-xs text-on-surface-variant"
        >
          <PlayCircle size={14} aria-hidden />
          Watch on YouTube
        </a>
        <button
          type="button"
          onClick={openOverlay}
          aria-label="Watch larger"
          className="flex min-h-[48px] min-w-[48px] items-center justify-center rounded-full text-on-surface-variant hover:bg-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          {...hoverLabel("Watch larger")}
        >
          <Maximize2 size={18} aria-hidden />
        </button>
      </div>
      {overlay}
    </div>
  );
}
