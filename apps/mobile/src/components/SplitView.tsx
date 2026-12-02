import {
  createContext, useCallback, useContext, useId, useLayoutEffect, useRef, useState,
  type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode,
  type RefObject,
} from "react";
import { MEDIUM_MAX_PX, useContentWidth, useViewportWidth, useRootFontPx } from "./responsive";
import {
  clampPaneWidth, paneStep, readPanePreference, writePanePreference,
  type PaneBounds, type PanePreference,
} from "./panePreference";
import "./adaptiveFoundation.css";

/**
 * How the list pane may be adjusted on a wide window. A screen opts in; without
 * it the split stays the fixed two-column layout Settings uses.
 */
export type SplitPaneConfig = PaneBounds & { label: string };

export type SplitPaneState = {
  wide: boolean;
  collapsed: boolean;
  toggle: () => void;
  /** The collapsed rail's one control. The list renders it; the split focuses
   * it when the expanded list's own control disappears under the pointer or
   * keyboard, so focus never falls to the document. */
  railToggleRef: RefObject<HTMLButtonElement | null>;
};

/** The adjusted split's state beside the panes. `null` outside an adjustable
 * split, so no surface invents a control. Chat reverses its own collapse from
 * the rail the list renders; other screens may read this instead. */
export type SplitPaneControl = { collapsed: boolean; toggle: () => void; listId: string };

const SplitPaneContext = createContext<SplitPaneControl | null>(null);

/** The adjusted split's state, for a sibling surface that wants it. The list
 * and its collapse control live together inside the pane. */
export function useSplitPane(): SplitPaneControl | null {
  return useContext(SplitPaneContext);
}

/** Width of the draggable divider between the panes, in pixels. */
const DIVIDER_WIDTH = 7;
/** Narrowest detail pane that can still hold a real form at a readable width. */
export const DETAIL_PANE_MIN_PX = 320;
/** The fixed two-column layout's list ceiling, in rem (the CSS column). */
const FIXED_LIST_MAX_REM = 22;

/** Retains pane state/drafts while compact layouts expose only one pane.
 * Data, routing and selection remain with the feature owner.
 *
 * With `pane`, the list becomes a window-splitter: resizable by pointer or
 * keyboard, collapsible to the pane's rail width, remembered on this device.
 * The detail pane is never affected by the compact/expanded decision inside it. */
export function SplitView({ selected, list, detail, pane, scrollKey }: {
  selected: boolean;
  list: ReactNode | ((state: SplitPaneState) => ReactNode);
  detail: ReactNode;
  pane?: SplitPaneConfig;
  /** Changes when the detail route changes; the detail pane returns to its top. */
  scrollKey?: string;
}) {
  const container = useRef<HTMLDivElement>(null);
  const listPane = useRef<HTMLDivElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const detailPane = useRef<HTMLDivElement>(null);
  const listId = useId();
  const railToggle = useRef<HTMLButtonElement>(null);
  // Whether the control that asked for a collapse/expand was a list control or
  // the divider. Read at the moment of the toggle, before the commit removes
  // it; the layout effect that moves focus runs after that DOM is gone.
  const focusWasInList = useRef(false);
  const width = useContentWidth(container, useViewportWidth());
  // Viable widths for BOTH panes, not just a wide viewport: a constrained
  // parent can leave no usable detail pane even on a wide window. In that case
  // the split falls back to one routed pane, which keeps selection, drafts and
  // the back stack because data ownership never moves.
  //
  // The two kinds of list need different arithmetic. The fixed split's list is
  // a CSS column (`minmax(16rem, 22rem)`) that JS cannot clamp, so it reserves
  // its widest possible track and keeps the viewport band gate. An adjustable
  // split sizes that track itself, so reserving the pane's maximum promised a
  // detail pane the browser could not honour: an 805px landscape container
  // reserved 480px, fell to a single pane and hid the conversation list while
  // the open thread was squeezed into 318px. Viability there is the sum of
  // what the two panes actually need.
  // The list column scales with the reader's text: a user who enlarges text
  // while this screen is open must move this decision too, so re-probe the
  // root font on mutation instead of freezing the mount-time value.
  const rootFont = useRootFontPx();
  const fixedDetailWidth = width - FIXED_LIST_MAX_REM * rootFont;
  const wide = pane
    ? width >= pane.minWidth + DIVIDER_WIDTH + DETAIL_PANE_MIN_PX
    : width >= MEDIUM_MAX_PX && fixedDetailWidth >= DETAIL_PANE_MIN_PX;
  const listHidden = !wide && selected;
  const detailHidden = !wide && !selected;
  const [pref, setPref] = useState<PanePreference>(() => readPanePreference(pane));
  const prefRef = useRef(pref);
  prefRef.current = pref;

  const persist = useCallback((next: PanePreference) => {
    setPref(next);
    if (pane) writePanePreference(next, pane);
  }, [pane]);

  const toggle = useCallback(() => {
    // With no detail selected the list is the whole screen; there is nothing to
    // collapse it against, and a collapsed habit would hide the only pane with
    // no control on screen to bring it back.
    if (!selected) return;
    // The collapse control may be the divider (Enter/Space) or a control the
    // list paints. Both disappear or move under the reader on commit, so record
    // the origin now and hand focus to the surface that survives instead of
    // dropping it on the document body.
    const active = typeof document === "undefined" ? null : document.activeElement;
    focusWasInList.current = !!listPane.current?.contains(active) || active === divider.current;
    persist({ ...prefRef.current, collapsed: !prefRef.current.collapsed });
  }, [persist, selected]);

  const adjustable = Boolean(pane) && wide;
  // Collapsing keeps a real track: the list pane becomes the 56px rail of the
  // same people (owner 2026-12-03: the collapsible side-rail was not to be
  // deleted). It stays in layout — not hidden — so the rail's own expand
  // control survives; the detail pane simply takes the rest of the window.
  // The habit only applies beside an open detail. With nothing selected the
  // list IS the screen, and a remembered collapse must not hide it with no
  // control on screen to bring it back.
  const collapsed = adjustable && selected && pref.collapsed;

  // What the panes actually get: the divider and the detail floor come out of
  // the container first, so the list track can never starve the thread. The
  // stored preference keeps the reader's larger number (a 480px habit returns
  // on a wider window); only the rendered track and the values written from it
  // are clamped. At 805px the floor caps the list at 478 and leaves the detail
  // exactly DETAIL_PANE_MIN_PX.
  const maxList = pane ? Math.max(pane.minWidth, width - DIVIDER_WIDTH - DETAIL_PANE_MIN_PX) : 0;
  const listWidth = !pane ? 0 : collapsed ? pane.collapsedWidth : Math.min(clampPaneWidth(pref.width, pane), maxList);

  // Dragging writes on every frame; the stored habit is written once on release
  // so a slow pointer does not turn a drag into dozens of storage writes.
  const dragging = useRef<{ x: number; width: number; moved: boolean; previous: PanePreference } | null>(null);
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pane || event.button !== 0) return;
    event.preventDefault();
    const previous = prefRef.current;
    // Start from what is on screen, not the stored habit: the rendered track may
    // be clamped below a remembered width, and dragging must not jump by that
    // difference on the first frame.
    const start = collapsed ? pane.minWidth : listWidth;
    dragging.current = { x: event.clientX, width: start, moved: false, previous };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    if (collapsed) setPref({ width: start, collapsed: false });
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragging.current;
    if (!pane || !start) return;
    const delta = event.clientX - start.x;
    if (delta !== 0) start.moved = true;
    setPref({ width: clampPaneWidth(start.width + delta, pane), collapsed: false });
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = dragging.current;
    if (!pane || !start) return;
    dragging.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    // A tap on the divider is not a resize: keep exactly what the user had.
    if (!start.moved) setPref(start.previous);
    else writePanePreference(prefRef.current, pane);
  };

  const onDividerKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!pane) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault(); toggle(); return;
    }
    if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      persist({ width: clampPaneWidth(event.key === "Home" ? pane.minWidth : pane.maxWidth, pane), collapsed: false });
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    // Arrows follow reading direction, so "toward the list" is always the
    // shrinking direction in both LTR and RTL layouts.
    const rtl = typeof getComputedStyle === "function" && getComputedStyle(event.currentTarget).direction === "rtl";
    const visual = event.key === "ArrowRight" ? 1 : -1;
    const direction = (rtl ? -visual : visual) as -1 | 1;
    persist({
      // The step starts from the rendered track for the same reason the drag
      // does: a stored width above the current clamp must not make one press
      // jump by the difference.
      width: clampPaneWidth((collapsed ? pane.minWidth : listWidth)
        + paneStep(direction, event.shiftKey), pane),
      collapsed: false,
    });
  };

  const listGone = listHidden;
  const state: SplitPaneState = { wide, collapsed, toggle, railToggleRef: railToggle };
  const listContent = typeof list === "function" ? list(state) : list;
  const columns = !adjustable ? undefined : collapsed
    ? `${pane!.collapsedWidth}px minmax(0, 1fr)`
    : `${listWidth}px ${DIVIDER_WIDTH}px minmax(0, 1fr)`;
  // With no detail selected the list is the only pane; there is nothing to
  // collapse it against, so the header control stays absent until a detail
  // route is open.
  const control = adjustable && selected ? { collapsed, toggle, listId } : null;

  useLayoutEffect(() => {
    const active = document.activeElement;
    const hidden = listGone ? listPane.current : detailHidden ? detailPane.current : null;
    if (active && hidden?.contains(active)) {
      (listGone ? detailPane.current : listPane.current)?.focus();
    }
  }, [listGone, detailHidden]);

  // Collapse and expand swap the control the reader just used out of the DOM.
  // Only hand focus on when that control was inside the list: a window resize
  // that changes viability must never steal focus. Collapsing lands on the
  // rail's one control; expanding lands on the list's heading (or the list
  // region when the heading is not focusable), never on <body>.
  const settledCollapsed = useRef(collapsed);
  useLayoutEffect(() => {
    const previous = settledCollapsed.current;
    settledCollapsed.current = collapsed;
    if (previous === collapsed) return;
    const fromList = focusWasInList.current;
    focusWasInList.current = false;
    if (!fromList) return;
    if (collapsed) {
      (railToggle.current ?? listPane.current)?.focus({ preventScroll: true });
      return;
    }
    const heading = listPane.current?.querySelector<HTMLElement>("h1");
    heading?.focus({ preventScroll: true });
    if (document.activeElement !== heading) listPane.current?.focus({ preventScroll: true });
  }, [collapsed]);

  // A new detail route starts at its first row. Without this the pane keeps the
  // previous page's offset, so a reader who scrolled Devices arrived halfway
  // down Account. Route identity is the caller's to supply: a chat thread keeps
  // its own scroll behaviour.
  useLayoutEffect(() => {
    if (scrollKey === undefined) return;
    if (detailPane.current) detailPane.current.scrollTop = 0;
  }, [scrollKey]);

  return <SplitPaneContext.Provider value={control}>
    <div
      ref={container}
      className={`fb-split-view ${wide ? "fb-split-wide" : ""} ${adjustable ? "fb-split-resizable" : ""}`}
      style={columns ? { gridTemplateColumns: columns } : undefined}>
      <div ref={listPane} id={listId} hidden={listGone} tabIndex={-1} className="fb-split-list">{listContent}</div>
      {/* The separator advertises the widest track this window can actually
          render, not a pane maximum it cannot reach without starving the
          thread. */}
      {adjustable && !collapsed && <div
        ref={divider}
        role="separator"
        aria-orientation="vertical"
        aria-label={pane!.label}
        aria-valuenow={listWidth}
        aria-valuemin={pane!.minWidth}
        aria-valuemax={Math.min(pane!.maxWidth, maxList)}
        aria-valuetext={`${listWidth} pixels`}
        tabIndex={0}
        className="fb-split-resize"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onDividerKey} />}
      <div ref={detailPane} hidden={detailHidden} tabIndex={-1} className="fb-split-detail">{detail}</div>
    </div>
  </SplitPaneContext.Provider>;
}
