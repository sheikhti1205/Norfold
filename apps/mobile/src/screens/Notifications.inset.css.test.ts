// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The full activity route renders inside the Shell's `<main>`. Its in-flow
 * header is the route's top edge, so it owns the cutout exactly once: it pins
 * at `top: 0` and adds the shared `--fb-top-inset` token to its own top
 * padding, so its opaque surface fills the camera band while the row's
 * controls stay below it. The route's `.fb-route-scroller` drops its own top
 * padding, so the inset is never spent twice. The in-flow undo keeps its 8px
 * base gutter, because the bottom bar is a sibling that reserves its own row.
 *
 * jsdom has no layout engine, so this pins the declarations; the rendered
 * phone geometry remains a deployed-browser acceptance item.
 */
type CssRule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./Notifications.css", import.meta.url), "utf8");
// The filter controls' 48px target comes from the shared segmented control.
const sharedCss = readFileSync(new URL("../components/SegmentedControl.css", import.meta.url), "utf8");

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

function bodiesIn(source: string, selector: string): string {
  return cssRules(source).filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body).join("\n");
}

function bodies(selector: string): string {
  return bodiesIn(css, selector);
}

describe("Notifications route spends the Shell safe area once", () => {
  it("owns one cutout inset in the full route header's own padding, at the top edge", () => {
    const header = bodies(".fb-notification-header");
    const fullHeader = bodies(".fb-notifications--full .fb-notification-header");
    // The popover keeps the shared non-sticky, un-inset header.
    expect(header).not.toMatch(/position\s*:\s*sticky/);
    expect(header).toMatch(/padding\s*:\s*\.4rem \.75rem/);
    expect(header).not.toContain("safe-area-inset-top");
    // The bar is the route's top edge: it pins at the physical top and adds
    // the cutout to its own top padding, so its surface fills the camera band
    // while the row's controls stay below it.
    expect(fullHeader).toMatch(/position\s*:\s*sticky/);
    expect(fullHeader).toMatch(/top\s*:\s*0;/);
    expect(fullHeader).not.toMatch(/(?:^|[;{])\s*top\s*:\s*(?:env\(safe-area-inset-top|var\(--fb-top-inset)/);
    expect(fullHeader).toMatch(/padding-top\s*:\s*calc\(\.4rem \+ var\(--fb-top-inset\)\)/);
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

  it("declares the top inset once, in the full header's own padding, and no bottom inset", () => {
    // One occurrence: `.fb-notifications--full .fb-notification-header`'s
    // `padding-top: calc(.4rem + var(--fb-top-inset))`. The scroller override
    // is a plain `0` and the preview header adds none.
    expect(css.match(/var\(--fb-top-inset\)/g)).toHaveLength(1);
    expect(css).not.toContain("safe-area-inset-top");
    expect(css).not.toContain("safe-area-inset-bottom");
  });

  it("keeps the 48px controls and the popover surface", () => {
    // The filter pair is the shared segmented control now: its 48px press
    // target lives in SegmentedControl.css, while this sheet owns only the row
    // that lays the track out.
    expect(bodies(".fb-notification-filters")).toMatch(/display\s*:\s*flex/);
    expect(bodiesIn(sharedCss, ".fb-seg-item")).toMatch(/min-height\s*:\s*48px/);
    expect(bodiesIn(sharedCss, ".fb-seg")).toMatch(/height\s*:\s*48px/);
    expect(bodies(".fb-notification-mark-all")).toMatch(/min-height\s*:\s*48px/);
    expect(bodies(".fb-notification-overflow")).toMatch(/width\s*:\s*48px/);
    expect(bodies(".fb-notification-overflow")).toMatch(/height\s*:\s*48px/);
    expect(bodies(".fb-popover.fb-notification-popover")).toMatch(/width\s*:\s*390px/);
  });
});

describe("Notifications full header is one phone-width row", () => {
  it("no longer forces the action group onto a second row", () => {
    // The phone rule used to set `flex-basis:100%` on the controls at every
    // width under 600px, so the toolbar stacked under the title.
    expect(css).not.toMatch(/flex-basis\s*:\s*100%/);
    const fullHeader = bodies(".fb-notifications--full .fb-notification-header");
    expect(fullHeader).toMatch(/flex-wrap\s*:\s*nowrap/);
    expect(fullHeader).not.toMatch(/flex-wrap\s*:\s*wrap/);
    // The action group holds its width; only the title gives way.
    const fullActions = bodies(".fb-notifications--full .fb-notification-header > div");
    expect(fullActions).toMatch(/flex\s*:\s*none/);
    expect(fullActions).not.toMatch(/flex-basis/);
  });

  it("ellipsises the title instead of letting it push the controls down", () => {
    const fullTitle = bodies(".fb-notifications--full .fb-notification-title");
    expect(fullTitle).toMatch(/white-space\s*:\s*nowrap/);
    expect(fullTitle).toMatch(/overflow\s*:\s*hidden/);
    expect(fullTitle).toMatch(/text-overflow\s*:\s*ellipsis/);
    // The shared title keeps its flexible box for the popover too.
    const title = bodies(".fb-notification-title");
    expect(title).toMatch(/flex\s*:\s*1/);
    expect(title).toMatch(/min-width\s*:\s*0/);
  });
});
