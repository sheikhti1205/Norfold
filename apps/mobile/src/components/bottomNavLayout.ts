/**
 * Geometry for the phone bottom bar's single selection indicator, following the
 * approved demo (`bottom-rail-lab.html`, `createRail`).
 *
 * The four destinations keep a fixed 48 px target and the selected one takes
 * its icon plus word width. The capsule hugs that sum instead of stretching to
 * the row, so the destinations sit next to one another with no distributed
 * dead gaps; only the available budget clamps the selected word on the
 * narrowest phone. The wide tier names all four at once when the caller proves
 * they fit the row.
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
  /** Available content width for the capsule: the row's content box minus the
   *  More control, its gap and the capsule's own 3 px inline padding. The
   *  capsule itself hugs the widths this returns. */
  container: number;
  activeIndex: number;
  labels: readonly string[];
  /** The 21rem tier: smaller word, 4 px label gap, 8 px row padding. */
  tight: boolean;
  /**
   * Name every destination at once. The caller only sets this after measuring
   * that all four icon-plus-word boxes fit the available width; when false the
   * bar keeps its single expanded selection.
   */
  expandAll?: boolean;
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
  /**
   * Every destination ended up named. True only when the caller asked for the
   * wide tier and the four icon-plus-word boxes actually fit the budget; the
   * stylesheet paints the resting words from this state.
   */
  expanded: boolean;
}

export function computeBottomNavLayout(input: BottomNavLayoutInput): BottomNavLayout {
  const count = Math.max(1, input.labels.length);
  const hasSelection = input.activeIndex >= 0;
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
  const textFor = (index: number) => Math.min(
    BOTTOM_NAV_LABEL_CAP,
    Math.ceil(input.measureText(input.labels[index] ?? "", fontSize, 650, "-0.01em") + 0.8),
  );
  // The selected row takes its content, clamped so the three 48 px targets stay
  // whole at 320 px instead of pushing the row past the pill.
  const room = Math.max(0, input.container - BOTTOM_NAV_TARGET * (count - 1));
  const activeWidth = Math.max(
    BOTTOM_NAV_TARGET,
    Math.min(ICON + gap + text + pad * 2, room),
  );
  const widths = new Array<number>(count).fill(BOTTOM_NAV_TARGET);
  // The wide tier: every destination names itself. The caller only asks for it
  // once the centred row clears the floating chat launcher; even then the four
  // boxes must fit the bar's real budget, because the text scale can grow the
  // same words past a width that fitted at the default scale. If they do not
  // fit, the compact single-selection bar stays.
  let expanded = false;
  if (input.expandAll) {
    const expandedWidths = new Array<number>(count).fill(BOTTOM_NAV_TARGET);
    let total = 0;
    for (let index = 0; index < count; index += 1) {
      expandedWidths[index] = Math.max(BOTTOM_NAV_TARGET, ICON + gap + textFor(index) + pad * 2);
      total += expandedWidths[index] ?? BOTTOM_NAV_TARGET;
    }
    if (total <= input.container) {
      expanded = true;
      for (let index = 0; index < count; index += 1) widths[index] = expandedWidths[index] ?? BOTTOM_NAV_TARGET;
    }
  }
  // On a route outside the four destinations (People, Insights) there is no
  // word to expand. The wide tier still names every destination; the compact
  // bar keeps four equal targets instead of widening an unselected Home.
  if (!expanded && hasSelection) widths[activeIndex] = activeWidth;
  const finalActiveWidth = hasSelection ? (widths[activeIndex] ?? activeWidth) : BOTTOM_NAV_TARGET;
  // The capsule hugs these widths, so the destinations are adjacent: the
  // indicator sums the boxes before it instead of adding distributed gaps.
  let before = 0;
  for (let index = 0; index < activeIndex; index += 1) before += widths[index] ?? BOTTOM_NAV_TARGET;
  return {
    activeWidth: finalActiveWidth,
    widths,
    indicatorLeft: PILL_PADDING + before + PILL_INSET,
    indicatorWidth: hasSelection ? Math.max(8, finalActiveWidth - PILL_INSET * 2) : 8,
    expanded,
  };
}
