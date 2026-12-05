// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  BOTTOM_NAV_LABEL_CAP,
  BOTTOM_NAV_TARGET,
  computeBottomNavLayout,
} from "./bottomNavLayout";

const labels = ["Home", "My Reports", "Chats", "Settings"] as const;
const textWidths: Record<string, number> = {
  Home: 34,
  "My Reports": 66,
  Chats: 38,
  Settings: 52,
};
function measureText(text: string): number {
  return textWidths[text] ?? 0;
}

function layout(container: number, activeIndex: number, tight = false) {
  return computeBottomNavLayout({ container, activeIndex, labels, tight, measureText });
}

function sum(widths: readonly number[]): number {
  return widths.reduce((total, width) => total + width, 0);
}

describe("bottom nav layout", () => {
  it("sizes the selected word and spaces the four fixed targets at 390", () => {
    // A 390px bar gives the capsule roughly this content box; the helper takes
    // whatever the pill measured.
    const next = layout(292, 2);
    expect(next.widths[0]).toBe(BOTTOM_NAV_TARGET);
    expect(next.widths[1]).toBe(BOTTOM_NAV_TARGET);
    expect(next.widths[3]).toBe(BOTTOM_NAV_TARGET);
    // ceil(38.8) + 24 icon + 6 gap + 20 padding = 89.
    expect(next.activeWidth).toBe(89);
    expect(next.widths[2]).toBe(89);
    // The indicator is the selected box inset 4 px each side.
    expect(next.indicatorWidth).toBe(81);
    // The capsule hugs its destinations: Home + My Reports then the 3 px pill
    // padding + the 4 px thumb inset, with no distributed gap between them.
    expect(next.indicatorLeft).toBeCloseTo(3 + BOTTOM_NAV_TARGET + BOTTOM_NAV_TARGET + 4, 6);
  });

  it("clamps My Reports at 320 so the three 48 px targets stay whole", () => {
    // 320 px viewport: 320 - 32 - 52 - 8 = 228 pill, minus 6 = 222.
    const next = layout(222, 1, true);
    expect(next.activeWidth).toBe(222 - 3 * BOTTOM_NAV_TARGET);
    expect(sum(next.widths)).toBe(222);
    expect(next.widths.every((width) => width >= BOTTOM_NAV_TARGET)).toBe(true);
    // No free space: the active row absorbs the remainder exactly.
    expect(next.indicatorLeft).toBe(3 + BOTTOM_NAV_TARGET + 4);
    expect(next.indicatorWidth).toBe(next.activeWidth - 8);
  });

  it("applies the tight word, gap and padding only when asked", () => {
    const wide = layout(292, 3, false);
    const tight = layout(292, 3, true);
    // Wide: ceil(52.8) + 24 + 6 + 20 = 103; Tight: ceil(52.8) + 24 + 4 + 16 = 97.
    expect(wide.activeWidth).toBe(103);
    expect(tight.activeWidth).toBe(97);
  });

  it("never returns an indicator wider than its destination or under 8 px", () => {
    for (const activeIndex of [0, 1, 2, 3]) {
      for (const container of [292, 222, 192, 150]) {
        const next = layout(container, activeIndex, true);
        expect(next.activeWidth).toBeGreaterThanOrEqual(BOTTOM_NAV_TARGET);
        expect(next.indicatorWidth).toBeGreaterThanOrEqual(8);
        expect(next.indicatorWidth).toBe(next.activeWidth - 8);
      }
    }
  });

  it("caps a long selected word at the label limit", () => {
    const next = computeBottomNavLayout({
      container: 600,
      activeIndex: 1,
      labels: ["Home", "A very long destination word", "Chats", "Settings"],
      tight: false,
      measureText: () => 400,
    });
    expect(next.activeWidth).toBe(24 + 6 + BOTTOM_NAV_LABEL_CAP + 20);
  });

  it("keeps four equal targets when no destination is selected in the compact bar", () => {
    const next = layout(292, -1);
    expect(next.expanded).toBe(false);
    expect(next.widths).toEqual([48, 48, 48, 48]);
    expect(next.activeWidth).toBe(BOTTOM_NAV_TARGET);
    // The indicator is hidden by the renderer; its geometry never claims a
    // destination's full width.
    expect(next.indicatorWidth).toBe(8);
  });

  it("names all four destinations when the wide tier fits the budget", () => {
    const next = computeBottomNavLayout({
      container: 400,
      activeIndex: 0,
      labels,
      tight: false,
      expandAll: true,
      measureText,
    });
    expect(next.expanded).toBe(true);
    // Each box is 24 icon + 6 gap + measured word + 20 padding, floored at 48.
    expect(next.widths).toEqual([85, 117, 89, 103]);
    expect(sum(next.widths)).toBeLessThanOrEqual(400);
    expect(next.activeWidth).toBe(85);
    // The indicator hugs the selected Home box, inset 4 px.
    expect(next.indicatorLeft).toBe(3 + 4);
    expect(next.indicatorWidth).toBe(85 - 8);
  });

  it("names all four even without a selection, for a secondary route", () => {
    const next = computeBottomNavLayout({
      container: 400,
      activeIndex: -1,
      labels,
      tight: false,
      expandAll: true,
      measureText,
    });
    expect(next.expanded).toBe(true);
    expect(next.widths).toEqual([85, 117, 89, 103]);
  });

  it("falls back to the compact bar when the four expanded labels do not fit", () => {
    const next = computeBottomNavLayout({
      container: 320,
      activeIndex: 2,
      labels,
      tight: false,
      expandAll: true,
      measureText,
    });
    // 84 + 116 + 88 + 102 = 390 > 320, so only Chats expands.
    expect(next.expanded).toBe(false);
    expect(next.widths[0]).toBe(BOTTOM_NAV_TARGET);
    expect(next.widths[1]).toBe(BOTTOM_NAV_TARGET);
    expect(next.widths[3]).toBe(BOTTOM_NAV_TARGET);
    expect(next.widths[2]).toBe(89);
  });

  it("falls back when a text scale grows the same words past the budget", () => {
    const next = computeBottomNavLayout({
      container: 400,
      activeIndex: 0,
      labels,
      tight: false,
      expandAll: true,
      measureText: (text) => (textWidths[text] ?? 0) + 40,
    });
    expect(next.expanded).toBe(false);
  });
});
