// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * One body grid for Settings.
 *
 * The Settings root nav list and every nested settings page are the same body:
 * they start on one inline edge and its sticky bar cancels exactly that edge,
 * so moving from Settings into Personalization (or any other section) never
 * shifts the page sideways. The chosen inset is the app's 16px page gutter.
 *
 * The root is the split's list pane, so it must not re-declare the inset or a
 * different measure. In the wide split the list track is capped at 22rem
 * (`adaptiveFoundation.css`), so the shared 44rem reading measure never binds
 * there; in the one-pane state the shared measure keeps the root and the
 * detail page on the same edge. The window host adds no second inline inset,
 * so the route-hosted pane, the window-hosted page and the compact card all
 * inherit the same page gutter.
 *
 * jsdom has no layout engine, so these are declaration assertions. The
 * rendered landscape check (872x392: Settings root then Personalization, the
 * body's left edge does not move) is a deployed-browser acceptance item.
 */
type CssRule = { selectors: string[]; body: string };

/** Comments are removed before parsing so a prose "16px" is never a rule. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ");
}

/**
 * Every flat declaration body paired with its selector list. A brace-free body
 * also matches rules nested in an at-rule, so a media query that re-insets the
 * page is still seen; the outer prelude is not treated as a selector.
 */
function cssRules(css: string): CssRule[] {
  const clean = stripComments(css);
  const rules: CssRule[] = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selectorText = "", body = ""] = match;
    rules.push({
      selectors: selectorText.split(",").map(selector => selector.replace(/\s+/g, " ").trim()),
      body,
    });
  }
  return rules;
}

/** One declaration's value, tolerant only of spacing around ':' and ';'. */
function declaration(body: string, property: string): string | null {
  return new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`).exec(body)?.[1]?.trim() ?? null;
}

/**
 * A rule's start/end inline padding from `padding-inline`, the two logical
 * longhands, or the `padding` shorthand. Two shorthand values are block/inline;
 * three are top, inline, bottom; four are top, right, bottom, left.
 */
function inlinePadding(body: string): { start: string; end: string } | null {
  const direct = declaration(body, "padding-inline");
  if (direct !== null) {
    const parts = direct.split(/\s+/).filter(Boolean);
    const start = parts[0];
    if (start === undefined) return null;
    return { start, end: parts[1] ?? start };
  }
  const logicalStart = declaration(body, "padding-inline-start");
  const logicalEnd = declaration(body, "padding-inline-end");
  if (logicalStart !== null || logicalEnd !== null) {
    const start = logicalStart ?? logicalEnd!;
    return { start, end: logicalEnd ?? start };
  }
  const value = declaration(body, "padding");
  const parts = (value ?? "").split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length >= 4) return { start: parts[3]!, end: parts[1]! };
  return { start: parts[1] ?? parts[0]!, end: parts[1] ?? parts[0]! };
}

/** A px/rem length in CSS pixels, so a value can be compared, not re-pinned. */
function toPx(value: string): number | null {
  const match = /^(-?\d*\.?\d+)(px|rem)$/.exec(value.trim());
  if (!match) return null;
  const amount = Number(match[1]);
  return match[2] === "rem" ? amount * 16 : amount;
}

const settingsCss = readFileSync(
  new URL("../components/settings/settings.css", import.meta.url),
  "utf8",
);
const settingsRules = cssRules(settingsCss);
const screenRules = cssRules(
  readFileSync(new URL("../screens/Settings.css", import.meta.url), "utf8"),
);
const windowRules = cssRules(
  readFileSync(new URL("../components/SettingsWindow.css", import.meta.url), "utf8"),
);

const pageRules = settingsRules.filter(rule => rule.selectors.includes(".fb-settings-page"));
const stickyRules = settingsRules.filter(rule => rule.selectors.includes(".fb-settings-sticky"));

/** Every distinct inline inset a `.fb-settings-page` rule declares, in px. */
function pageInsets(): number[] {
  const values = pageRules
    .map(rule => inlinePadding(rule.body))
    .filter((inset): inset is { start: string; end: string } => inset !== null)
    .flatMap(inset => [toPx(inset.start), toPx(inset.end)])
    .filter((value): value is number => value !== null);
  return [...new Set(values)];
}

describe("settings body grid", () => {
  it("declares one 16px inline inset on every settings page", () => {
    const insets = pageInsets();
    expect(insets.length).toBeGreaterThan(0);
    // A second declaration (a root override or a wider media query) would give
    // this list more than one value. Reverting to 20px or the 1.5rem desktop
    // bump fails here.
    expect(insets).toEqual([16]);
  });

  it("cancels exactly that inset with the sticky bar's negative margin", () => {
    const insets = pageInsets();
    expect(insets).toHaveLength(1);
    const pageInset = insets[0]!;
    const cancels = stickyRules
      .map(rule => ({
        margin: declaration(rule.body, "margin-inline"),
        padding: inlinePadding(rule.body),
      }))
      .filter(entry => entry.margin !== null || entry.padding !== null);
    expect(cancels.length).toBeGreaterThan(0);
    for (const entry of cancels) {
      if (entry.margin !== null) {
        // Read the page's own inset; do not pin the number a second time.
        expect(toPx(entry.margin)).toBe(-pageInset);
      }
      if (entry.padding !== null) {
        expect(toPx(entry.padding.start)).toBe(pageInset);
        expect(toPx(entry.padding.end)).toBe(pageInset);
      }
    }
  });

  it("gives the root the same inset and measure instead of an override", () => {
    const pageInset = pageInsets()[0]!;
    // Only selectors that end at the root page itself: row/group descendants
    // are separate components and are not the page box.
    const rootPageRules = screenRules.filter(rule =>
      rule.selectors.some(selector => /(^|\s)\.fb-settings-root$/.test(selector)),
    );
    for (const rule of rootPageRules) {
      const inset = inlinePadding(rule.body);
      if (inset !== null) {
        expect(toPx(inset.start)).toBe(pageInset);
        expect(toPx(inset.end)).toBe(pageInset);
      }
      const measure = declaration(rule.body, "max-width");
      if (measure !== null) {
        // `max-width:none` made the root a different body from every nested
        // page in the one-pane state; the shared 44rem is the one measure.
        expect(measure).toBe("44rem");
      }
    }
    const pageMeasures = new Set(
      pageRules
        .map(rule => declaration(rule.body, "max-width"))
        .filter((measure): measure is string => measure !== null),
    );
    expect(pageMeasures).toEqual(new Set(["44rem"]));
  });

  it("reserves the floating bar's band at the end of a main-scrolled page", () => {
    // The Shell's generated end block sits after the full-height host, not
    // after a page that overflows it, so it cannot clear the last action:
    // /profile/edit's Cancel came to rest under the floating capsule. The page
    // itself reserves the band, and only outside the window's own scroller.
    const rule = settingsRules.find(entry =>
      entry.selectors.some(selector =>
        selector ===
        '.fb-app-viewport[data-bottom-nav="true"] main.fb-route-scroller .fb-settings-page:not(.fb-settings-window-body *)',
      ),
    );
    expect(rule).toBeTruthy();
    expect(declaration(rule!.body, "padding-bottom")).toBe(
      "calc(1.5rem + var(--fb-nav-clearance))",
    );
  });

  it("adds no second inline inset inside the settings window", () => {
    const hosted = windowRules.filter(rule =>
      rule.selectors.some(selector =>
        selector === ".fb-settings-window-body .fb-settings-page"
        || selector === ".fb-settings-window-body > .fb-settings-page"),
    );
    // The window adds vertical chrome only; the page keeps the one gutter, so
    // the desktop window and the compact card inherit the same inline edge.
    expect(hosted.length).toBeGreaterThan(0);
    for (const rule of hosted) {
      expect(inlinePadding(rule.body)).toBeNull();
    }
  });
});
