// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The full activity route renders inside the Shell, whose `<main>` scroll
 * container now carries the top cutout inset as its own scroll padding
 * (`index.css` `.fb-route-scroller`). Its in-flow header therefore pins at
 * `top: env(safe-area-inset-top, 0px)` so it never parks under the camera,
 * while keeping only its compact 6.4px row padding; the in-flow undo keeps its
 * 8px base gutter, because the bottom bar is a sibling that reserves its own
 * row. Neither surface spends a second system inset.
 *
 * jsdom has no layout engine, so this pins the declarations; the rendered
 * phone geometry remains a deployed-browser acceptance item.
 */
type CssRule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./Notifications.css", import.meta.url), "utf8");

function cssRules(text: string): CssRule[] {
  const clean = text.replace(/\/\*[\s\S]*?\*\//g, " ");
  const rules: CssRule[] = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selectorText = "", body = ""] = match;
    rules.push({
      selectors: selectorText.split(",").map((selector) => selector.replace(/\s+/g, " ").trim()),
      body,
    });
  }
  return rules;
}

function bodies(selector: string): string {
  return cssRules(css).filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body).join("\n");
}

describe("Notifications route spends the Shell safe area once", () => {
  it("pins the full route header below the cutout on its compact row inset", () => {
    const header = bodies(".fb-notification-header");
    const fullHeader = bodies(".fb-notifications--full .fb-notification-header");
    // The popover keeps the shared non-sticky header; only the full route pins it.
    expect(header).not.toMatch(/position\s*:\s*sticky/);
    expect(header).toMatch(/padding\s*:\s*\.4rem \.75rem/);
    expect(header).not.toContain("safe-area-inset-top");
    // The route scrolls in the Shell's <main>, whose top padding is the cutout
    // inset, so the sticky offset starts below it instead of under the camera.
    expect(fullHeader).toMatch(/position\s*:\s*sticky/);
    expect(fullHeader).toMatch(/top\s*:\s*env\(safe-area-inset-top,\s*0px\)/);
    // The inset is the sticky offset only: the row keeps its base padding and
    // never spends the system inset a second time.
    expect(fullHeader).not.toMatch(/padding/);
  });

  it("keeps the in-flow undo on its base gutter above the bottom bar", () => {
    const undo = bodies(".fb-notification-undo");
    const fullUndo = bodies(".fb-notifications--full .fb-notification-undo");
    expect(undo).toMatch(/margin\s*:\s*0 \.5rem \.5rem/);
    expect(fullUndo).toMatch(/position\s*:\s*sticky/);
    expect(fullUndo).toMatch(/bottom\s*:\s*\.5rem/);
    expect(fullUndo).toMatch(/margin-top\s*:\s*auto/);
    expect(fullUndo).not.toContain("safe-area-inset-bottom");
  });

  it("declares the top inset once, in the sticky offset, and no bottom inset", () => {
    expect(css.match(/safe-area-inset-top/g)).toHaveLength(1);
    expect(css).not.toContain("safe-area-inset-bottom");
  });

  it("keeps the 48px controls and the popover surface", () => {
    expect(bodies(".fb-notification-filters button")).toMatch(/min-height\s*:\s*48px/);
    expect(bodies(".fb-notification-mark-all")).toMatch(/min-height\s*:\s*48px/);
    expect(bodies(".fb-notification-overflow")).toMatch(/width\s*:\s*48px/);
    expect(bodies(".fb-notification-overflow")).toMatch(/height\s*:\s*48px/);
    expect(bodies(".fb-popover.fb-notification-popover")).toMatch(/width\s*:\s*390px/);
  });
});
