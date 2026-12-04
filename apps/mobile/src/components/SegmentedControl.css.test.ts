// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The segmented control's geometry is a hard budget, not a style preference:
 * its three consumers each spend exactly one 48px row, and the thumb is inset
 * 4px on every side. jsdom has no layout, so these read the declarations that
 * own it. Rendered confirmation in a wide and a phone window stays a
 * deployed-browser check.
 */
const css = readFileSync("src/components/SegmentedControl.css", "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing ${selector}`);
  return match[1]!;
}

describe("segmented control contract", () => {
  it("is a 48px fully rounded track with no padding of its own", () => {
    const track = rule(".fb-seg");
    expect(track).toContain("display: inline-flex;");
    expect(track).toContain("align-items: stretch;");
    expect(track).toContain("height: 48px;");
    expect(track).toContain("border-radius: 999px;");
    expect(track).toContain("background: var(--fb-surface-container-high);");
    expect(track).not.toContain("padding");
  });

  it("keeps every option a 48px target with the track's radius", () => {
    const item = rule(".fb-seg-item");
    expect(item).toContain("min-height: 48px;");
    expect(item).toContain("min-width: 48px;");
    expect(item).toContain("padding: 0 0.95rem;");
    expect(item).toContain("border-radius: 999px;");
    expect(item).toContain("white-space: nowrap;");
  });

  it("insets a 40px thumb by 4px on every side", () => {
    const thumb = rule(".fb-seg-thumb");
    expect(thumb).toContain("position: absolute;");
    expect(thumb).toContain("inset: 4px;");
    expect(thumb).toContain("border-radius: 999px;");
    // 48px track minus 4px on each side is the reference's 40px pill.
    expect(48 - 4 * 2).toBe(40);
  });

  it("takes every colour from a theme token, never a hardcoded light value", () => {
    expect(rule(".fb-seg")).toContain("background: var(--fb-surface-container-high);");
    expect(rule(".fb-seg-item")).toContain("color: var(--fb-on-surface-variant);");
    expect(rule('.fb-seg-item[aria-pressed="true"], .fb-seg-item[aria-selected="true"]'))
      .toContain("color: var(--fb-on-surface);");
    expect(rule(".fb-seg-thumb")).toContain("background: var(--fb-surface);");
    // No hex anywhere: a literal white or grey would break dark and AMOLED.
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("lifts the thumb above the track on dark and AMOLED", () => {
    const dark = rule(":root.dark .fb-seg-thumb");
    // `--fb-surface` sits behind the track in dark, so the pill would read as a
    // hole; mix the foreground tone into the track to keep the raised cue.
    expect(dark).toContain("color-mix(in srgb, var(--fb-on-surface)");
    expect(dark).toContain("var(--fb-surface-container-high)");
    expect(dark).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    // The light theme keeps its white pill, so the base rule must not move.
    expect(rule(".fb-seg-thumb")).toContain("background: var(--fb-surface);");
  });

  it("raises the label and icon above the thumb", () => {
    const above = rule(".fb-seg-label, .fb-seg-item > svg");
    expect(above).toContain("position: relative;");
    expect(above).toContain("z-index: 1;");
  });
});
