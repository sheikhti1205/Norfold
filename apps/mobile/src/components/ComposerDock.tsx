import {
  useCallback, useEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent,
  type ReactNode, type RefObject,
} from "react";
import { Keyboard, Smile } from "lucide-react";
import { KEYBOARD_OPEN_THRESHOLD_PX, useKeyboardInset } from "../hooks/keyboardInset";
import { registerBackInterceptor } from "./backNavigation";
import { useHoverLabel } from "./HoverLabel";
import {
  clampPickerHeight,
  pickerHeightBounds,
  readPickerGeometry,
  usePickerBucket,
  writePickerGeometry,
  PICKER_MIN_HEIGHT_PX,
} from "./pickerGeometry";
import "./composerDock.css";

/**
 * The pane when nothing has measured an IME yet. The reference products dock a
 * ~300 dp band (Telegram's measured pane is 324 dp); this is the floor, never a
 * hard-coded replacement for a real measurement.
 */
export const DOCK_FALLBACK_HEIGHT_PX = 300;

/**
 * Hard ceiling for the docked pane: never more than this share of the visible
 * viewport, so the conversation above the composer can never be squeezed out.
 *
 * At 873 x 393 the ceiling is 216px, so a palette that tall leaves 168px of
 * grid below its 48px chrome row: three full 42px rows (134px with their 4px
 * gutters) plus part of a fourth, and at least three full rows hold whenever
 * the palette's own height is 190px or more (142px of grid).
 */
export const DOCK_VIEWPORT_CEILING_RATIO = 0.55;

/** The pane's floor — three full rows plus the chrome — owned by the geometry module. */
export const DOCK_MIN_HEIGHT_PX = PICKER_MIN_HEIGHT_PX;

/** How far one keyboard press moves the separator. */
export const DOCK_RESIZE_STEP_PX = 16;
export const DOCK_RESIZE_PAGE_PX = 64;

/**
 * The band the on-screen keyboard occupies, remembered across its dismissal.
 *
 * `useKeyboardInset` is the app's existing IME reading (visual viewport, which
 * is how a resizing WebView and an overlaying IME both report). Opening the
 * pane deliberately blurs the field, so the live inset drops to 0 the moment
 * the pane appears; the last real reading is what keeps the pane in the band
 * the keyboard just left.
 */
export function useComposerDockBand(): number {
  const { insetPx } = useKeyboardInset();
  const [remembered, setRemembered] = useState(0);
  useEffect(() => {
    if (insetPx > KEYBOARD_OPEN_THRESHOLD_PX) setRemembered(insetPx);
  }, [insetPx]);
  return remembered > 0 ? remembered : DOCK_FALLBACK_HEIGHT_PX;
}

/** The visible viewport, read only for the ceiling — never to size the pane. */
function viewportHeightPx(): number {
  return typeof window === "undefined" ? 0 : window.innerHeight;
}

function viewportWidthPx(): number {
  return typeof window === "undefined" ? 0 : window.innerWidth;
}

function dockCeilingPx(): number {
  const ceiling = Math.round(viewportHeightPx() * DOCK_VIEWPORT_CEILING_RATIO);
  return ceiling > 0 ? ceiling : DOCK_FALLBACK_HEIGHT_PX;
}

/** The 55% ceiling, re-read on rotation and on every window resize. */
export function useDockCeilingPx(): number {
  const [ceiling, setCeiling] = useState(dockCeilingPx);
  useEffect(() => {
    const measure = () => setCeiling(dockCeilingPx());
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("orientationchange", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("orientationchange", measure);
    };
  }, []);
  return ceiling;
}

export interface ComposerDockState {
  open: boolean;
  heightPx: number;
  toggle: () => void;
  /** Close and give the caret back to the field: the keyboard's return. */
  close: () => void;
  /** Close without moving focus, for a caller that owns where it lands next. */
  dismiss: () => void;
}

/**
 * Open/closed state shared by the trigger in the row and the pane in the
 * shell's panel slot.
 *
 * The pane replaces the keyboard instead of stacking on it: opening blurs the
 * field (the draft stays in the caller's state, never in the DOM), and focusing
 * the field again is the keyboard coming back, so it closes the pane.
 */
export function useComposerDock(fieldRef: RefObject<HTMLTextAreaElement | null>): ComposerDockState {
  const [open, setOpen] = useState(false);
  const heightPx = useComposerDockBand();

  const dismiss = useCallback(() => setOpen(false), []);

  const close = useCallback(() => {
    setOpen(false);
    requestAnimationFrame(() => fieldRef.current?.focus());
  }, [fieldRef]);

  const toggle = useCallback(() => {
    if (open) {
      close();
      return;
    }
    // The only thing that dismisses the IME is the field losing focus; the
    // value lives with the caller, so nothing is lost.
    fieldRef.current?.blur();
    setOpen(true);
  }, [open, close, fieldRef]);

  // Tapping the field while the pane is open brings the IME back, so the pane
  // must go. Close directly instead of `close()`: the field already has focus,
  // and re-focusing it on the next frame would be a pointless no-op.
  useEffect(() => {
    const field = fieldRef.current;
    if (!open || !field) return;
    const onFocus = () => setOpen(false);
    field.addEventListener("focus", onFocus);
    return () => field.removeEventListener("focus", onFocus);
  }, [open, fieldRef]);

  return { open, heightPx, toggle, close, dismiss };
}

export interface ComposerDockProps {
  /** Measured IME band, from `useComposerDock`. */
  heightPx: number;
  /**
   * The signed-in account, used to scope the remembered pane height. Without
   * it the memory is still device-local, just shared by every account.
   */
  accountId?: string | null;
  label: string;
  onRequestClose: () => void;
  children: ReactNode;
  testId?: string;
}

interface DockDrag {
  pointerId: number;
  startY: number;
  startHeight: number;
}

/**
 * The docked pane itself: normal flow under the composer row, no portal, no
 * fixed positioning. It takes focus on mount so the keyboard belongs to the
 * pane, and while it is mounted it owns the two dismissal gestures the phone
 * has: Android Back (through the app's one interceptor registry, the same one
 * the attachment sheet used) and Escape from anywhere inside it. Both close the
 * pane and leave the caret with the field; the comments sheet and the
 * conversation underneath are never dismissed by the same press.
 *
 * The pane is the one owner of its height. It starts from the remembered height
 * for this account and this screen, falls back to the measured band and then to
 * the default, and is always clamped between the three-row floor and the 55%
 * viewport ceiling. Its top edge is a separator: dragging it changes the height
 * live (no transition, pointer captured), and the height is written back once
 * the gesture settles — never per frame.
 */
export function ComposerDock({
  heightPx, accountId, label, onRequestClose, children, testId = "composer-dock",
}: ComposerDockProps) {
  const pane = useRef<HTMLDivElement>(null);
  const drag = useRef<DockDrag | null>(null);
  const settleTimer = useRef<number | null>(null);
  const ceilingPx = useDockCeilingPx();
  const bucket = usePickerBucket();
  const bounds = pickerHeightBounds(ceilingPx);
  const [height, setHeight] = useState(() => clampPickerHeight(
    readPickerGeometry(accountId, bucket)?.heightPx ?? heightPx,
    ceilingPx,
  ));
  const [resizing, setResizing] = useState(false);

  useEffect(() => {
    pane.current?.focus({ preventScroll: true });
  }, []);

  // Restore, don't re-derive: a height this account chose on this screen wins
  // over the band, and a rotation (a new bucket) or an account switch restores
  // that screen's own memory. A drag in flight is left alone.
  useEffect(() => {
    if (drag.current) return;
    const remembered = readPickerGeometry(accountId, bucket)?.heightPx;
    setHeight(clampPickerHeight(remembered ?? heightPx, ceilingPx));
  }, [accountId, bucket, ceilingPx, heightPx]);

  // Back: registered for exactly the pane's lifetime, so a press with no dock
  // open is never consumed here.
  useEffect(() => registerBackInterceptor(() => {
    onRequestClose();
    return true;
  }), [onRequestClose]);

  // Escape from inside the pane closes it; the transcript underneath keeps the
  // key when it is not the pane's.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (!pane.current?.contains(event.target as Node)) return;
      event.preventDefault();
      onRequestClose();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [onRequestClose]);

  const commit = useCallback((next: number) => {
    writePickerGeometry(accountId, bucket, { heightPx: next, widthPx: viewportWidthPx() });
  }, [accountId, bucket]);

  useEffect(() => () => {
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
  }, []);

  function heightAt(clientY: number, current: DockDrag): number {
    // The handle is the pane's top edge: dragging up makes the pane taller.
    return clampPickerHeight(current.startHeight - (clientY - current.startY), ceilingPx);
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    // No text selection and no scroll gesture starts from the handle.
    event.preventDefault();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Engines without pointer capture still get the move/up handlers.
    }
    drag.current = { pointerId: event.pointerId, startY: event.clientY, startHeight: height };
    setResizing(true);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    setHeight(heightAt(event.clientY, current));
  }

  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setResizing(false);
    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // Nothing captured; nothing to release.
    }
    const settled = heightAt(event.clientY, current);
    setHeight(settled);
    commit(settled);
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = event.key === "ArrowUp" ? DOCK_RESIZE_STEP_PX
      : event.key === "ArrowDown" ? -DOCK_RESIZE_STEP_PX
      : event.key === "PageUp" ? DOCK_RESIZE_PAGE_PX
      : event.key === "PageDown" ? -DOCK_RESIZE_PAGE_PX
      : 0;
    const next = step !== 0
      ? clampPickerHeight(height + step, ceilingPx)
      : event.key === "Home" ? bounds.min
      : event.key === "End" ? bounds.max
      : null;
    if (next === null) return;
    event.preventDefault();
    if (next === height) return;
    setHeight(next);
    // A held key repeats; one write per settled run, not one per repeat.
    if (settleTimer.current !== null) window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(() => {
      settleTimer.current = null;
      commit(next);
    }, 200);
  }

  return (
    <div
      ref={pane}
      className="fb-composer-pane"
      style={{ height: `${height}px` }}
      data-resizing={resizing ? "true" : undefined}
      role="dialog"
      aria-label={label}
      tabIndex={-1}
      data-testid={testId}
    >
      {/* Painted on the pane's top edge, so it costs the grid no layout height. */}
      <div
        className="fb-composer-resize"
        role="separator"
        aria-orientation="horizontal"
        aria-label="Resize picker"
        aria-valuemin={bounds.min}
        aria-valuemax={bounds.max}
        aria-valuenow={Math.round(height)}
        tabIndex={0}
        data-testid={`${testId}-resize`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
      >
        <span className="fb-composer-resize-grip" aria-hidden="true" />
      </div>
      {children}
    </div>
  );
}

export interface ExpressionDockTriggerProps {
  open: boolean;
  onToggle: () => void;
  disabled?: boolean;
  /** The composer's own control weight (`fb-icon-control` or `fb-peer-icon`). */
  className?: string;
  label?: string;
  testId?: string;
  /**
   * The picker is a floating card, not the keyboard's stand-in. The glyph then
   * stays a smile (a keyboard here would promise an IME return that never
   * happens) and the control advertises a dialog.
   */
  floating?: boolean;
  /** Lets a floating caller hand focus back here when the card dismisses. */
  buttonRef?: RefObject<HTMLButtonElement | null>;
}

/**
 * The picker button that stays beside the field in every state. Docked, its
 * glyph becomes a keyboard while the pane is open, which is the gesture that
 * brings the IME back. A floating card keeps the smile: it never replaced the
 * keyboard, so tapping the trigger only closes it.
 */
export function ExpressionDockTrigger({
  open, onToggle, disabled = false, className = "fb-icon-control",
  label = "Emoji, GIFs and stickers", testId, floating = false, buttonRef,
}: ExpressionDockTriggerProps) {
  const { hoverLabel } = useHoverLabel();
  const Icon = open && !floating ? Keyboard : Smile;

  return (
    <button
      ref={buttonRef}
      type="button"
      className={className}
      aria-label={label}
      aria-expanded={open}
      aria-haspopup={floating ? "dialog" : undefined}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      {...hoverLabel(label)}
    >
      <Icon size={20} aria-hidden="true" />
    </button>
  );
}
