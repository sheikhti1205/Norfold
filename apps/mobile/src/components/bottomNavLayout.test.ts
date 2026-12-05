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
  it("sizes the selected word and spreads the row across the four targets at 390", () => {
    // A 390px bar gives the capsule roughly this content box; the helper takes
    // whatever the pill measured.
    const next = layout(292, 2);
    // The selected word keeps its own box; the three quiet destinations share
    // the spare width so the capsule spans the row.
    expect(next.widths).toEqual([68, 68, 89, 67]);
    expect(sum(next.widths)).toBe(292);
    // ceil(38.8) + 24 icon + 6 gap + 20 padding = 89.
    expect(next.activeWidth).toBe(89);
    expect(next.widths[2]).toBe(89);
    // The indicator is the selected box inset 4 px each side.
    expect(next.indicatorWidth).toBe(81);
    // Home and My Reports keep their shared boxes before the 3 px pill padding
    // and the 4 px thumb inset.
    expect(next.indicatorLeft).toBeCloseTo(3 + 68 + 68 + 4, 6);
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
    // The quiet destinations take the leftover so both rows still span 292.
    expect(wide.widths).toEqual([63, 63, 63, 103]);
    expect(tight.widths).toEqual([65, 65, 65, 97]);
    expect(sum(wide.widths)).toBe(292);
    expect(sum(tight.widths)).toBe(292);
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

  it("spreads four equal targets across the row when no destination is selected", () => {
    const next = layout(292, -1);
    expect(next.expanded).toBe(false);
    // No word is open, so the four quiet destinations share the whole row.
    expect(next.widths).toEqual([73, 73, 73, 73]);
    expect(sum(next.widths)).toBe(292);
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
    // Each box is 24 icon + 6 gap + measured word + 20 padding, floored at 48;
    // the six spare pixels are shared by the four named boxes.
    expect(next.widths).toEqual([87, 119, 90, 104]);
    expect(sum(next.widths)).toBe(400);
    expect(next.activeWidth).toBe(87);
    // The indicator hugs the selected Home box, inset 4 px.
    expect(next.indicatorLeft).toBe(3 + 4);
    expect(next.indicatorWidth).toBe(87 - 8);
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
    expect(next.widths).toEqual([87, 119, 90, 104]);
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
    // 85 + 117 + 89 + 103 = 394 > 320, so only Chats expands and the three
    // quiet destinations split the leftover.
    expect(next.expanded).toBe(false);
    expect(next.widths).toEqual([77, 77, 89, 77]);
    expect(sum(next.widths)).toBe(320);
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

  it("spends the whole row whenever the four 48 px floors fit", () => {
    for (const container of [192, 222, 292, 360, 400]) {
      for (const activeIndex of [0, 1, 2, 3, -1]) {
        const next = layout(container, activeIndex, container <= 222);
        expect(sum(next.widths), `${container}/${activeIndex}`).toBe(container);
        expect(Math.min(...next.widths)).toBeGreaterThanOrEqual(BOTTOM_NAV_TARGET);
      }
    }
  });
});
