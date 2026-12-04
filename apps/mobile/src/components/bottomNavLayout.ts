/**
 * Geometry for the phone bottom bar's single selection indicator, following the
 * approved demo (`bottom-rail-lab.html`, `createRail`).
 *
 * The four destinations keep a fixed 48 px target; the selected one takes its
 * icon plus word width. `justify-content: space-between` then spreads the rest
 * as equal gaps. Pure and DOM-free so the widths and the pill box can be pinned
 * without a browser; the component supplies the measured pill width and a text
 * measurer.
 */

/** Every resting destination keeps this target. */
export const BOTTOM_NAV_TARGET = 48;
/** The selected word never renders wider than this before ellipsis. */
export const BOTTOM_NAV_LABEL_CAP = 130;
/** The pill's own inline padding; the indicator's `left` is from its border box. */
const PILL_PADDING = 3;
/** The thumb sits 4 px inside the selected destination's box. */
const PILL_INSET = 4;
/** Bottom-bar destination icons render at 24 px. */
const ICON = 24;

export interface BottomNavLayoutInput {
  /** Pill content width: `clientWidth` minus the 3 px inline padding each side. */
  container: number;
  activeIndex: number;
  labels: readonly string[];
  /** The 21rem tier: smaller word, 4 px label gap, 8 px row padding. */
  tight: boolean;
  measureText: (text: string, fontSize: string, fontWeight: number, letterSpacing: string) => number;
}

export interface BottomNavLayout {
  /** Final width of the selected destination. */
  activeWidth: number;
  /** One final width per destination, in render order. */
  widths: number[];
  /** Indicator's left edge inside the pill's border box. */
  indicatorLeft: number;
  /** Indicator width; never below 8 px. */
  indicatorWidth: number;
}

export function computeBottomNavLayout(input: BottomNavLayoutInput): BottomNavLayout {
  const count = Math.max(1, input.labels.length);
  const activeIndex = Math.max(0, Math.min(count - 1, input.activeIndex));
  const pad = input.tight ? 8 : 10;
  const gap = input.tight ? 4 : 6;
  const fontSize = input.tight ? "12.5px" : "13px";
  const label = input.labels[activeIndex] ?? "";
  // The demo truncates upward and adds 0.8 px so a sub-pixel measurement never
  // clips the last glyph.
  const text = Math.min(
    BOTTOM_NAV_LABEL_CAP,
    Math.ceil(input.measureText(label, fontSize, 650, "-0.01em") + 0.8),
  );
  // The selected row takes its content, clamped so the three 48 px targets stay
  // whole at 320 px instead of pushing the row past the pill.
  const room = Math.max(0, input.container - BOTTOM_NAV_TARGET * (count - 1));
  const activeWidth = Math.max(
    BOTTOM_NAV_TARGET,
    Math.min(ICON + gap + text + pad * 2, room),
  );
  const widths = new Array<number>(count).fill(BOTTOM_NAV_TARGET);
  widths[activeIndex] = activeWidth;
  const total = widths.reduce((sum, width) => sum + width, 0);
  // `space-between` gives every pair the same gap; the tabs themselves are
  // fixed widths, unlike the filter row that fills its track.
  const free = Math.max(0, input.container - total);
  const space = count > 1 ? free / (count - 1) : 0;
  let before = 0;
  for (let index = 0; index < activeIndex; index += 1) before += (widths[index] ?? BOTTOM_NAV_TARGET) + space;
  return {
    activeWidth,
    widths,
    indicatorLeft: PILL_PADDING + before + PILL_INSET,
    indicatorWidth: Math.max(8, activeWidth - PILL_INSET * 2),
  };
}
