import {
  useCallback, useEffect, useRef, useState,
  type FocusEvent as ReactFocusEvent, type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent, type RefObject,
} from "react";
import { createPortal } from "react-dom";

/**
 * The one preview surface shared by emoji cells and GIF/sticker tiles.
 *
 * Two triggers, one mechanism: a fine pointer rests on a cell for 400ms, a
 * coarse pointer holds one for 350ms, and keyboard focus shows it at once. The
 * surface is portalled and fixed, so the panel's `overflow: hidden` cannot clip
 * it and the grid never reflows around it; it is positioned from the cell's
 * measured rect and flips below when there is no room above.
 *
 * The cell's own accessible name already describes the content, so the preview
 * is `aria-hidden`, adds no tab stop and traps no focus.
 */

export type PreviewKind = "emoji" | "media";

export const PREVIEW_EMOJI_SIZE_PX = 120;
export const PREVIEW_MEDIA_SIZE_PX = 160;
export const PREVIEW_GAP_PX = 8;
export const PREVIEW_EDGE_PX = 8;
/** A fine pointer has to rest on a cell this long before the preview opens. */
export const PREVIEW_HOVER_MS = 400;
/** A coarse pointer has to hold a cell this long before the preview opens. */
export const PREVIEW_HOLD_MS = 350;
/** Moving further than this cancels a hold: it was a scroll, not a press. */
export const PREVIEW_MOVE_TOLERANCE_PX = 10;

export interface PreviewContent {
  kind: PreviewKind;
  glyph?: string;
  src?: string;
}

export interface PreviewAnchor {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface PreviewPlacement {
  top: number;
  left: number;
  above: boolean;
}

function previewSize(kind: PreviewKind): number {
  return kind === "emoji" ? PREVIEW_EMOJI_SIZE_PX : PREVIEW_MEDIA_SIZE_PX;
}

/** Above the cell, flipped below when the viewport has no room, kept on screen. */
export function placePreview(
  anchor: PreviewAnchor,
  kind: PreviewKind,
  viewport: { width: number; height: number },
): PreviewPlacement {
  const size = previewSize(kind);
  const above = anchor.top - size - PREVIEW_GAP_PX >= PREVIEW_EDGE_PX;
  const maxTop = Math.max(PREVIEW_EDGE_PX, viewport.height - size - PREVIEW_EDGE_PX);
  const below = anchor.top + anchor.height + PREVIEW_GAP_PX;
  const top = above
    ? anchor.top - size - PREVIEW_GAP_PX
    : Math.min(Math.max(PREVIEW_EDGE_PX, below), maxTop);
  const centred = anchor.left + anchor.width / 2 - size / 2;
  const maxLeft = Math.max(PREVIEW_EDGE_PX, viewport.width - size - PREVIEW_EDGE_PX);
  const left = Math.min(Math.max(PREVIEW_EDGE_PX, centred), maxLeft);
  return { top: Math.max(PREVIEW_EDGE_PX, top), left, above };
}

export function PickerPreview({ content, anchor }: { content: PreviewContent | null; anchor: PreviewAnchor | null }) {
  if (!content || !anchor || typeof document === "undefined") return null;
  const placement = placePreview(anchor, content.kind, {
    width: window.innerWidth,
    height: window.innerHeight,
  });
  return createPortal(
    <div
      className="fb-picker-preview"
      data-kind={content.kind}
      data-placement={placement.above ? "above" : "below"}
      data-testid="expression-preview"
      aria-hidden="true"
      style={{ top: placement.top, left: placement.left }}
    >
      {content.kind === "emoji"
        ? <span className="fb-picker-preview-glyph">{content.glyph}</span>
        : <img src={content.src} alt="" />}
    </div>,
    document.body,
  );
}

export interface PreviewHandlers {
  onPointerOver: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerOut: () => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  onClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
  onBlur: () => void;
}

/**
 * Preview state for one picker. `root` is the picker's own box: a press inside
 * it must not be treated as an outside dismissal.
 */
export function useExpressionPreview(root: RefObject<HTMLElement | null>) {
  const [preview, setPreview] = useState<{ content: PreviewContent; anchor: PreviewAnchor } | null>(null);
  const previewRef = useRef<{ content: PreviewContent; anchor: PreviewAnchor } | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const holdTimer = useRef<number | null>(null);
  const press = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const pointerFocus = useRef(false);

  const clearTimers = useCallback(() => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    if (holdTimer.current !== null) window.clearTimeout(holdTimer.current);
    hoverTimer.current = null;
    holdTimer.current = null;
  }, []);

  const show = useCallback((content: PreviewContent, element: Element | null) => {
    const rect = element?.getBoundingClientRect();
    if (!rect) return;
    const next = {
      content,
      anchor: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
    };
    previewRef.current = next;
    setPreview(next);
  }, []);

  const hide = useCallback(() => {
    clearTimers();
    previewRef.current = null;
    setPreview(null);
  }, [clearTimers]);

  // Escape dismisses the preview, not the pane: the listener runs on the window
  // in the capture phase, before the dock's own Escape handler on the document.
  useEffect(() => {
    if (!preview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      hide();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && root.current?.contains(target)) return;
      hide();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [preview, hide, root]);

  useEffect(() => () => clearTimers(), [clearTimers]);

  const itemHandlers = useCallback((content: PreviewContent, onPick: () => void): PreviewHandlers => ({
    onPointerOver: (event) => {
      // Touch and pen report a hover they do not have; only a real pointer rests.
      if (event.pointerType && event.pointerType !== "mouse") return;
      if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
      const element = event.currentTarget;
      hoverTimer.current = window.setTimeout(() => {
        hoverTimer.current = null;
        show(content, element);
      }, PREVIEW_HOVER_MS);
    },
    onPointerOut: () => {
      if (hoverTimer.current !== null) {
        window.clearTimeout(hoverTimer.current);
        hoverTimer.current = null;
      }
      if (previewRef.current) hide();
    },
    onPointerDown: (event) => {
      // A pointer press focuses the cell too; that focus is not a keyboard
      // focus and must not open the preview on its own.
      pointerFocus.current = true;
      suppressClick.current = false;
      if (event.pointerType === "mouse") return;
      // Keep the move/up stream on this cell: without capture a scroll that
      // leaves the cell would never report the distance that cancels the hold.
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Engines without pointer capture still get the cell's own handlers.
      }
      press.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY };
      const element = event.currentTarget;
      holdTimer.current = window.setTimeout(() => {
        holdTimer.current = null;
        show(content, element);
        // The release that ends a hold is not a pick.
        suppressClick.current = true;
      }, PREVIEW_HOLD_MS);
    },
    onPointerMove: (event) => {
      const current = press.current;
      if (!current || current.pointerId !== event.pointerId) return;
      const moved = Math.hypot(event.clientX - current.x, event.clientY - current.y);
      if (moved <= PREVIEW_MOVE_TOLERANCE_PX) return;
      // A scroll, not a press: cancel the hold and swallow the click it would
      // otherwise produce.
      press.current = null;
      if (holdTimer.current !== null) {
        window.clearTimeout(holdTimer.current);
        holdTimer.current = null;
      }
      suppressClick.current = true;
      hide();
    },
    onPointerUp: (event) => {
      press.current = null;
      if (holdTimer.current !== null) {
        window.clearTimeout(holdTimer.current);
        holdTimer.current = null;
      }
      try {
        event.currentTarget.releasePointerCapture(event.pointerId);
      } catch {
        // Nothing captured; nothing to release.
      }
      if (previewRef.current) hide();
    },
    onPointerCancel: () => {
      press.current = null;
      hide();
    },
    onClick: () => {
      // Any focus this press caused has been consumed; a stale flag would eat
      // the next keyboard focus on a different cell.
      pointerFocus.current = false;
      if (suppressClick.current) {
        suppressClick.current = false;
        return;
      }
      hide();
      onPick();
    },
    onFocus: (event) => {
      if (pointerFocus.current) {
        pointerFocus.current = false;
        return;
      }
      show(content, event.currentTarget);
    },
    onBlur: () => hide(),
  }), [hide, show]);

  return { preview, hide, itemHandlers };
}
