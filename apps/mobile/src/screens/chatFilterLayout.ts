/**
 * Geometry for the four-state conversation filter, ported from the approved
 * demo (`bottom-rail-lab.html`, `createFilter`).
 *
 * Pure and DOM-free: the component measures the container once, supplies a
 * text measurer, and this function decides the compact/word form, the
 * icons-only fallback, every tab width and the single pill's box. Keeping the
 * arithmetic here lets the thresholds be tested without a browser.
 */

/** Below this container width the selected option shows its word, not its icon. */
export const CHAT_FILTER_COMPACT_MAX = 300;
/** A tab that carries a word needs this share before the labels are dropped. */
export const CHAT_FILTER_MIN_TARGET = 44;
/** The active target in both the icons-only fallback and the compact floor. */
export const CHAT_FILTER_MIN_ACTIVE = 48;

export interface ChatFilterLayoutInput {
  /** Measured width of `.fb-chat-filters` (the host, padding included). */
  container: number;
  /** Which of the four options is pressed. */
  activeIndex: number;
  /** The four visible words, in render order. */
  labels: readonly string[];
  /** Badge count per option; a positive Requests count adds 4 + 18 px. */
  badges: readonly number[];
  /** Measures a label with the rendered font. Returns CSS pixels. */
  measureText: (text: string, fontSize: string, fontWeight: number, letterSpacing: string) => number;
}

export interface ChatFilterLayout {
  /** Container is narrower than 300 px; the host uses a 4 px inset. */
  compact: boolean;
  /** The three resting options would fall under 44 px, so labels are dropped. */
  icons: boolean;
  /** Horizontal inset the host's padding already supplies. */
  inset: number;
  /** Track width; the four tab widths sum to it. */
  avail: number;
  activeWidth: number;
  /** One width per option, in render order. The last resting tab takes the remainder. */
  widths: number[];
  /** Left edge of the pill inside the track. */
  pillLeft: number;
  /** Width of the pill; always at least 8 px. */
  pillWidth: number;
}

/**
 * The demo's layout algorithm.
 *
 * The active option keeps its content width and the other three split what is
 * left. When that share would fall below 44 px each, labels are dropped and
 * every target is an icon; the active one keeps a 48 px target. The measured
 * container is the host's border box, so `avail` subtracts the inset that the
 * host's own padding will apply.
 */
export function computeChatFilterLayout(input: ChatFilterLayoutInput): ChatFilterLayout {
  const { container, labels, badges, measureText } = input;
  const count = Math.max(1, labels.length);
  const activeIndex = Math.max(0, Math.min(count - 1, input.activeIndex));
  const compact = container < CHAT_FILTER_COMPACT_MAX;
  const inset = compact ? 4 : 12;
  const avail = Math.max(0, Math.floor(container - inset * 2));
  const pad = compact ? 10 : 14;
  const label = labels[activeIndex] ?? "";
  // The demo truncates upward and adds 0.8 px of slack so a sub-pixel
  // measurement never clips the last glyph.
  const textWidth = Math.ceil(measureText(label, "13.5px", 650, "-0.005em") + 0.8);
  const badge = (badges[activeIndex] ?? 0) > 0 ? 4 + 18 : 0;
  const contentWidth = compact
    ? Math.max(CHAT_FILTER_MIN_ACTIVE, textWidth + pad * 2 + badge)
    : Math.ceil(20 + 6 + textWidth + badge + pad * 2);
  const icons = avail - contentWidth < 3 * CHAT_FILTER_MIN_TARGET;
  const activeWidth = icons ? CHAT_FILTER_MIN_ACTIVE : contentWidth;
  const rest = Math.max(0, avail - activeWidth);
  const share = rest / 3;
  const widths = new Array<number>(count).fill(0);
  widths[activeIndex] = activeWidth;
  const others = Array.from({ length: count }, (_, index) => index).filter((index) => index !== activeIndex);
  others.forEach((index, order) => {
    // The final resting tab absorbs the fractional remainder, so the row ends
    // exactly on the track's inner edge instead of leaving a seam.
    widths[index] = order === others.length - 1 ? rest - share * (others.length - 1) : share;
  });
  let before = 0;
  for (let index = 0; index < activeIndex; index += 1) before += widths[index] ?? 0;
  return {
    compact,
    icons,
    inset,
    avail,
    activeWidth,
    widths,
    pillLeft: before + 4,
    pillWidth: Math.max(8, activeWidth - 8),
  };
}
