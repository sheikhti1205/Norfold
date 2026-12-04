import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { motion } from "framer-motion";
import { Film, ImageOff, Search, Sticker, X } from "lucide-react";
import { PickerPreview, useExpressionPreview } from "./PickerPreview";
import { motionSprings } from "./uiMotion";
import { COMPACT_MAX_PX, useViewportWidth } from "./responsive";
import {
  KLIPY_ATTRIBUTION,
  KLIPY_ATTRIBUTION_URL,
  KLIPY_SEARCH_PLACEHOLDER,
  createKlipySearchController,
  isKlipyEnabled,
  klipyCustomerId,
  searchKlipyGifs,
  searchKlipyStickers,
  type KlipyItem,
  type KlipyKind,
  type KlipySearchController,
  type KlipySearchState,
} from "../services/klipy";
import "./EmojiPicker.css";
import "./SegmentedControl.css";

export interface KlipyPickerProps {
  /** Signed-in reader, hashed into the stable provider customer id. */
  userId?: string | null;
  initialTab?: KlipyKind;
  /** Prefix for the test ids this panel renders, e.g. `comment-gif`. */
  testIdPrefix?: string;
  /** The unified expression picker owns the tab row; hide this one's. */
  showTabs?: boolean;
  /**
   * Controlled focus/expanded state, set by the shared expression chrome. The
   * search field itself is always in the panel; this only decides whether it
   * takes focus on mount and whether closing it returns the panel to trending.
   */
  searchOpen?: boolean;
  /**
   * Layout branch override. `auto` reads the viewport, which is what the
   * standalone panel wants. A docked composer pane passes `phone`: it is the
   * phone surface at every window width, and must not turn into the wide
   * popover layout because the window happens to be wide.
   */
  presentation?: "auto" | "phone" | "desktop";
  /**
   * The recents block. It belongs inside the results scroll region, so it
   * scrolls away with them instead of taking height from them.
   */
  leading?: ReactNode;
  onPick: (item: KlipyItem) => void;
  onClose: () => void;
  /** Close when Escape is pressed and hand focus back to the caller. */
  onDismiss?: () => void;
}

/** Waterfall tile heights for the loading skeleton (varied, like real results). */
const SKELETON_HEIGHTS = [112, 84, 96, 72, 104, 88];

/**
 * CSS aspect-ratio for a picker tile, derived from the provider's media
 * dimensions so the collage waterfalls naturally. Clamped so a malformed
 * payload can never create an absurdly tall or wide tile; stickers (often
 * square transparent PNG/WebP) fall back to 1:1.
 */
function tileAspect(item: KlipyItem): string {
  const width = item.width ?? 0;
  const height = item.height ?? 0;
  if (width <= 0 || height <= 0) return "1 / 1";
  return `${Math.min(2, Math.max(0.5, width / height))} / 1`;
}

export type KlipyPresentation = "phone" | "desktop";

/**
 * What element animates one provider media URL. KLIPY's live shape serves an
 * mp4 (and sometimes a webm) beside the still preview; gif and animated webp
 * frames animate inside a plain `<img>`. Only the extension decides, because
 * the payload's own `kind` is the picker tab, not the container format.
 */
export function klipyAnimatedSourceKind(mediaUrl: string): "video" | "image" {
  const path = mediaUrl.split(/[?#]/, 1)[0] ?? "";
  return /\.(?:mp4|webm)$/i.test(path) ? "video" : "image";
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Live reduce-motion flag. The OS setting can change while the picker is open,
 * so it is followed rather than sampled once; a runtime without `matchMedia`
 * (older WebView, non-DOM test) reads as "no preference".
 */
function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(prefersReducedMotion);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(query.matches);
    sync();
    if (typeof query.addEventListener === "function") query.addEventListener("change", sync);
    else query.addListener(sync);
    return () => {
      if (typeof query.removeEventListener === "function") query.removeEventListener("change", sync);
      else query.removeListener(sync);
    };
  }, []);
  return reduced;
}

/**
 * One sticker/GIF picker for the whole app.
 *
 * The provider adapter owns debounce, latest-request-wins, stale-request
 * cancellation, trending-on-empty, pagination and the loading/empty/error
 * states; this component owns only the panel. The comment composer and the
 * conversation composer both mount it, so there is one search behaviour, one
 * attribution line and one set of test ids (`testIdPrefix`).
 */
export function KlipyPicker({
  userId = null, initialTab = "gifs", testIdPrefix = "klipy", showTabs = true, searchOpen,
  presentation = "auto", leading, onPick, onClose, onDismiss,
}: KlipyPickerProps) {
  const [tab, setTab] = useState<KlipyKind>(initialTab);
  const [query, setQuery] = useState("");
  const [state, setState] = useState<KlipySearchState>({
    status: "idle", tab: initialTab, query: "", items: [], page: 1, error: null,
  });
  const [visibleKeys, setVisibleKeys] = useState<ReadonlySet<string>>(() => new Set<string>());
  const controller = useRef<KlipySearchController | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const { preview, hide, itemHandlers } = useExpressionPreview(root);
  const enabled = isKlipyEnabled();
  const reducedMotion = usePrefersReducedMotion();
  const viewportWidth = useViewportWidth();
  const layout: KlipyPresentation = presentation === "auto"
    ? (viewportWidth < COMPACT_MAX_PX ? "phone" : "desktop")
    : presentation;
  const phone = layout === "phone";
  const testId = (suffix: string) => `${testIdPrefix}-${suffix}`;
  // The desktop tab row's pill: one shared-layout id per picker instance.
  const thumbId = `fb-seg-${useId()}`;

  function current(): KlipySearchController {
    if (!controller.current) {
      controller.current = createKlipySearchController({
        customerId: () => klipyCustomerId(userId),
        searchGifs: (...args) => searchKlipyGifs(...args),
        searchStickers: (...args) => searchKlipyStickers(...args),
        onState: (next) => setState(next),
      });
    }
    return controller.current;
  }

  useEffect(() => () => controller.current?.dispose(), []);

  // Searching on open, on tab change and on each keystroke; cancelled on close.
  useEffect(() => {
    if (!enabled) return;
    current().search(query, tab);
  }, [enabled, tab, query]);

  // Standalone, this panel owns Escape and outside presses. Embedded in the
  // unified expression picker it must not: the tab row and the close button
  // live outside this component, and its own listener would treat a tab press
  // as a dismiss and close the whole picker.
  useEffect(() => {
    if (!showTabs) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      (onDismiss ?? onClose)();
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onClose, onDismiss, showTabs]);

  // The field is the point of the open state, so it takes focus both on mount
  // (standalone panel, or a GIF tab that opens with search up) and whenever the
  // shared chrome's magnifier opens it.
  useEffect(() => {
    if (searchOpen === false) return;
    searchRef.current?.focus();
  }, [searchOpen]);

  // Closing the overlay returns the panel to trending instead of leaving it on
  // a filtered result set with no visible field to explain it.
  useEffect(() => {
    if (searchOpen !== false) return;
    setQuery("");
  }, [searchOpen]);

  // Off-screen tiles rest. One observer for the whole grid watches every tile
  // against the results scroll region (`root`), so only what is actually on
  // screen mounts its animated element; leaving the viewport unmounts it, which
  // also pauses the video. Unmounting the panel disconnects the observer, so a
  // closed picker never keeps a decode running. Keyed by kind+slug because the
  // grid re-renders on every page append.
  useEffect(() => {
    const scroller = body.current;
    if (!scroller || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      setVisibleKeys((currentKeys) => {
        let next: Set<string> | null = null;
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.klipyKey;
          if (!key) continue;
          if (entry.isIntersecting) {
            if (!currentKeys.has(key)) {
              if (!next) next = new Set(currentKeys);
              next.add(key);
            }
          } else if (currentKeys.has(key)) {
            if (!next) next = new Set(currentKeys);
            next.delete(key);
          }
        }
        return next ?? currentKeys;
      });
    }, { root: scroller, threshold: 0.01 });
    scroller.querySelectorAll<HTMLElement>("[data-klipy-key]").forEach((tile) => observer.observe(tile));
    return () => observer.disconnect();
  }, [state.items, layout]);

  if (!enabled) {
    // The control exists even when the deployment has no provider key. It
    // opens a real panel that says so; it never renders fake tiles or a search
    // field that cannot search.
    return (
      <div ref={root} className="fb-klipy-picker" data-testid={testId("panel")} role={showTabs ? "dialog" : "group"} aria-label="GIF and sticker picker">
        <div className="fb-klipy-search-row fb-klipy-search-row-plain">
          <p className="fb-klipy-unavailable-title">GIFs and stickers</p>
          <button type="button" className="fb-klipy-clear min-h-[48px]" aria-label="Close"
            onClick={onDismiss ?? onClose}>
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="fb-klipy-body">
          {leading}
          <div role="status" data-testid={testId("unavailable")} className="fb-klipy-status">
            <ImageOff size={20} aria-hidden="true" />
            <p>GIFs and stickers aren't available right now.</p>
            <p>Try again later.</p>
          </div>
        </div>
      </div>
    );
  }
  const loading = state.status === "loading";
  const items = state.items;
  // Phone packs variable-height tiles with CSS multi-column (chosen over an
  // explicit column packing: the browser resolves the column count from the
  // panel width, so there is no second breakpoint and no measuring). A grid
  // would align every row to its tallest tile, which is exactly what kept the
  // old "waterfall" a regular grid. Desktop is a plain uniform grid instead.
  const gridClass = phone ? "fb-klipy-masonry" : "fb-klipy-grid";

  // Tabs are a separate decision per platform: pinned pills at the bottom of a
  // phone panel, the one segmented track at the top of a wide popover.
  const tabs = showTabs && (
    <div
      role="tablist"
      aria-label="GIF or stickers"
      className={phone ? "fb-klipy-tabs fb-klipy-tabs-bottom" : "fb-klipy-tabs fb-klipy-tabs-top fb-seg"}
    >
      {(["gifs", "stickers"] as const).map((value) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={tab === value}
          data-testid={testId(`tab-${value}`)}
          onClick={() => setTab(value)}
          className={phone ? "fb-klipy-tab min-h-[48px]" : "fb-klipy-tab fb-seg-item min-h-[48px]"}
        >
          {!phone && tab === value && (
            <motion.span
              layoutId={thumbId}
              className="fb-seg-thumb"
              transition={motionSprings.snappy}
              aria-hidden="true"
            />
          )}
          {value === "gifs" ? <Film size={14} aria-hidden="true" /> : <Sticker size={14} aria-hidden="true" />}
          <span className="fb-seg-label">{value === "gifs" ? "GIFs" : "Stickers"}</span>
        </button>
      ))}
    </div>
  );

  return (
    <div
      ref={root}
      className="fb-klipy-picker"
      data-layout={layout}
      data-testid={testId("panel")}
      role={showTabs ? "dialog" : "group"}
      aria-label="GIF and sticker picker"
    >
      {/* Always a row: `searchOpen` controls focus, never the field's existence. */}
      <div className="fb-klipy-search-row">
        <div className="fb-klipy-search-wrap">
          <Search size={16} aria-hidden="true" />
          <input
            ref={searchRef}
            data-testid={testId("search")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={KLIPY_SEARCH_PLACEHOLDER}
            aria-label="Search GIFs and stickers"
            enterKeyHint="search"
            className="fb-klipy-search min-h-[48px]"
            autoComplete="off"
          />
          {query !== "" && (
            <button type="button" data-testid={testId("search-clear")} onClick={() => setQuery("")}
              aria-label="Clear search" className="fb-klipy-clear min-h-[48px]">
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {!phone && tabs}

      <div ref={body} className="fb-klipy-body" onScroll={hide}>
        {leading}
        {state.status === "error" ? (
          <div role="alert" className="fb-klipy-status">
            <ImageOff size={20} aria-hidden="true" />
            <p>{state.error ?? "Couldn't load GIFs."}</p>
            <button type="button" data-testid={testId("retry")} onClick={() => current().search(query, tab)} className="fb-klipy-retry min-h-[48px]">
              Try again
            </button>
          </div>
        ) : loading ? (
          <div>
            <p role="status" className="fb-klipy-status">Loading {tab === "gifs" ? "GIFs" : "stickers"}...</p>
            <div className={gridClass} aria-hidden="true">
              {SKELETON_HEIGHTS.map((height, index) => (
                <span key={index} className="fb-klipy-skeleton animate-pulse" style={{ height }} />
              ))}
            </div>
          </div>
        ) : items.length === 0 ? (
          <div role="status" className="fb-klipy-status">
            <ImageOff size={20} aria-hidden="true" />
            <p>{query.trim() ? "No results. Try another search." : "Nothing to show right now. Try a search."}</p>
          </div>
        ) : (
          <div>
            {query.trim() === "" && <p data-testid={testId("trending")} className="fb-klipy-trending">Trending now</p>}
            <div className={gridClass}>
              {items.map((item) => {
                const key = `${item.kind}:${item.slug}`;
                const animated = !reducedMotion && visibleKeys.has(key);
                const source = klipyAnimatedSourceKind(item.mediaUrl);
                return (
                  <button
                    key={key}
                    type="button"
                    data-testid={testId(`result-${item.slug}`)}
                    data-klipy-key={key}
                    aria-label={`Add ${item.title}`}
                    className="fb-klipy-tile"
                    style={phone ? { aspectRatio: tileAspect(item) } : undefined}
                    {...itemHandlers({ kind: "media", src: item.previewUrl }, () => onPick(item))}
                  >
                    {/* The poster is the still preview; the animated source paints
                        over it once it decodes, so a tile is never blank. */}
                    <img className="fb-klipy-poster" src={item.previewUrl} alt="" loading="lazy" />
                    {animated && (source === "video" ? (
                      <video
                        className="fb-klipy-animated"
                        data-testid={testId(`animated-${item.slug}`)}
                        src={item.mediaUrl}
                        poster={item.previewUrl}
                        muted
                        loop
                        playsInline
                        autoPlay
                        preload="metadata"
                        aria-hidden="true"
                        tabIndex={-1}
                      />
                    ) : (
                      <img
                        className="fb-klipy-animated"
                        data-testid={testId(`animated-${item.slug}`)}
                        src={item.mediaUrl}
                        alt=""
                      />
                    ))}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {phone && tabs}

      <p className="fb-klipy-attribution">
        <a href={KLIPY_ATTRIBUTION_URL} target="_blank" rel="noreferrer">{KLIPY_ATTRIBUTION}</a>
      </p>
      <PickerPreview content={preview?.content ?? null} anchor={preview?.anchor ?? null} />
    </div>
  );
}
