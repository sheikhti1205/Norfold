// @vitest-environment node
import { describe, expect, it } from "vitest";
import { computeChatFilterLayout, type ChatFilterLayoutInput } from "./chatFilterLayout";

const labels = ["All", "Unread", "Archived", "Requests"] as const;
/** Deterministic stand-in for the rendered text: one width per word. */
const textWidths: Record<string, number> = { All: 16, Unread: 44, Archived: 50, Requests: 55 };
function measureText(text: string): number {
  return textWidths[text] ?? 0;
}

function layout(container: number, activeIndex: number, badges: readonly number[] = [0, 0, 0, 0]) {
  return computeChatFilterLayout({ container, activeIndex, labels, badges, measureText });
}

function sum(widths: readonly number[]): number {
  return widths.reduce((total, width) => total + width, 0);
}

describe("chat filter layout", () => {
  it("keeps the full word form at a 390 px container", () => {
    const next = layout(390, 0);
    expect(next.compact).toBe(false);
    expect(next.icons).toBe(false);
    expect(next.inset).toBe(12);
    expect(next.avail).toBe(366);
    // ceil(20 + 6 + ceil(16.8) + 0 + 2×14) = 71.
    expect(next.activeWidth).toBe(71);
    expect(next.widths).toHaveLength(4);
    expect(sum(next.widths)).toBeCloseTo(next.avail, 6);
    expect(next.pillLeft).toBe(4);
    expect(next.pillWidth).toBe(63);
  });

  it("sizes the active Requests word with its badge at 320 px", () => {
    const next = layout(320, 3, [0, 0, 0, 2]);
    expect(next.compact).toBe(false);
    expect(next.icons).toBe(false);
    expect(next.avail).toBe(296);
    // ceil(20 + 6 + ceil(55.8) + (4 + 18) + 2×14) = 132.
    expect(next.activeWidth).toBe(132);
    expect(next.activeWidth).toBeGreaterThanOrEqual(48);
    expect(sum(next.widths)).toBeCloseTo(next.avail, 6);
    // The pill starts after the three resting tabs, 4 px inside the track.
    expect(next.pillLeft).toBeCloseTo(168, 5);
    expect(next.pillWidth).toBe(124);
  });

  it("shows the selected word and hides its icon below 300 px", () => {
    const next = layout(252, 1);
    expect(next.compact).toBe(true);
    expect(next.icons).toBe(false);
    expect(next.inset).toBe(4);
    expect(next.avail).toBe(244);
    expect(next.activeWidth).toBe(65);
    expect(sum(next.widths)).toBeCloseTo(next.avail, 6);
    // Only the tab before the active one counts toward its left edge.
    expect(next.pillLeft).toBeCloseTo(63.6667, 3);
    expect(next.pillWidth).toBe(57);
  });

  it("switches compact exactly at the 300 px boundary", () => {
    const wide = layout(300, 0);
    expect(wide.compact).toBe(false);
    expect(wide.inset).toBe(12);
    expect(wide.avail).toBe(276);
    const narrow = layout(299, 0);
    expect(narrow.compact).toBe(true);
    expect(narrow.inset).toBe(4);
    expect(narrow.avail).toBe(291);
  });

  it("drops to icons-only on a tiny container and keeps a 48 px target", () => {
    const next = layout(200, 3, [0, 0, 0, 2]);
    expect(next.compact).toBe(true);
    expect(next.icons).toBe(true);
    expect(next.avail).toBe(192);
    expect(next.activeWidth).toBe(48);
    expect(next.activeWidth).toBeGreaterThanOrEqual(48);
    expect(next.widths.every((width) => width >= 48)).toBe(true);
    expect(sum(next.widths)).toBeCloseTo(next.avail, 6);
    expect(next.pillLeft).toBe(148);
    expect(next.pillWidth).toBe(40);
  });

  it("falls back only once the resting share would drop below 3×44 px", () => {
    const blur = () => 54;
    const boundary = (container: number) => computeChatFilterLayout({
      container, activeIndex: 3, labels, badges: [0, 0, 0, 2], measureText: blur,
    });
    // Active Requests is ceil(55 + 2×10 + 22) = 97, so a 237 px container
    // leaves exactly 3×44 px for the other three.
    const exact = boundary(237);
    expect(exact.icons).toBe(false);
    expect(exact.activeWidth).toBe(97);
    expect(exact.avail - exact.activeWidth).toBe(3 * 44);
    // One pixel narrower and the share no longer covers three 44 px targets.
    const under = boundary(236);
    expect(under.icons).toBe(true);
    expect(under.activeWidth).toBe(48);
    expect(under.widths[3]).toBe(48);
    expect(sum(under.widths)).toBeCloseTo(under.avail, 6);
    expect(under.pillWidth).toBe(40);
  });

  it("never returns an active target under 48 px", () => {
    const inputs: ChatFilterLayoutInput[] = [
      { container: 390, activeIndex: 0, labels, badges: [0, 0, 0, 0], measureText },
      { container: 320, activeIndex: 3, labels, badges: [0, 0, 0, 2], measureText },
      { container: 252, activeIndex: 1, labels, badges: [0, 0, 0, 0], measureText },
      { container: 200, activeIndex: 2, labels, badges: [0, 0, 0, 2], measureText },
    ];
    for (const input of inputs) {
      expect(computeChatFilterLayout(input).activeWidth).toBeGreaterThanOrEqual(48);
    }
  });
});
