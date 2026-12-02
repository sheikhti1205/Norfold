// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static ownership contract for the route column beside the R19-4 nav rail.
 *
 * In the wide layout the rail is an inset `--fb-surface` card with the panes'
 * 20px corner, seated in its grey anchor with the same 20px corner, a 4px
 * inline frame and the same 8px foot outside it. The route column beside it
 * painted nothing at all, so it ended in a raw square edge on the same page
 * tone and the pair did not read as one row of cards. This file pins the fix as
 * a mechanism, not a measurement: the column takes the rail's own sources - the
 * surface token the rail paints, the rail's own corner, `--shadow-md`, the
 * anchor's 4px inline frame and shared 8px foot - and nothing else, so no page
 * or anchor colour can move and the two cannot drift apart.
 *
 * Two boundaries are pinned because they are the ones that could regress
 * silently: the rule exists only inside the rail's `min-width: 600px` block
 * (a phone's bottom bar never renders `.fb-rail-anchor > .fb-nav-rail`, so the
 * portrait column stays full-bleed), and the inset is a `margin`, never a
 * `padding` - `<main>` is the route's scroll container and the box
 * `useContentWidth` measures through `clientWidth`.
 *
 * Rendered geometry remains the lead's deployed-browser acceptance item;
 * jsdom has no layout engine and cannot measure a corner.
 */
const navCss = readFileSync(new URL("../components/Shell.nav.css", import.meta.url), "utf8");

const CONTENT = ".fb-app-viewport:has(.fb-rail-anchor > .fb-nav-rail) > main";
const CONTENT_WIDE = `${CONTENT}[data-canvas="wide"]`;
const RAIL_BREAKPOINT = "@media (min-width: 600px)";

type CssRule = { selectors: string[]; body: string };

/** Comments are removed, then every brace-free body is paired with its selectors. */
function cssRules(css: string): CssRule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, " ");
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

/** All bodies for one exact selector, including members of a selector list. */
function bodiesFor(rules: CssRule[], selector: string) {
  return rules.filter(rule => rule.selectors.includes(selector)).map(rule => rule.body);
}

/** One declaration's value, tolerant only of spacing around ':' and ';'. */
function declaration(body: string, property: string) {
  return new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`).exec(body)?.[1]?.trim() ?? null;
}

/**
 * A rule's `padding` shorthand expanded to its four sides, or null when the
 * rule declares none. Two values are block/inline; three are top, inline,
 * bottom; four are top, right, bottom, left. A bare `0` is reported as `0px`,
 * so a zero length has one spelling for the assertions below.
 */
function paddingParts(body: string) {
  const value = declaration(body, "padding");
  const parts = (value ?? "").split(/\s+/).filter(Boolean);
  const top = parts[0];
  if (top === undefined) return null;
  const right = parts[1] ?? top;
  const bottom = parts[2] ?? top;
  const left = parts[3] ?? right;
  const px = (side: string) => (side === "0" ? "0px" : side);
  return { top: px(top), right: px(right), bottom: px(bottom), left: px(left) };
}

/** The sides of a rule that declares no padding at all. */
const NO_PADDING = { top: "", right: "", bottom: "", left: "" };

/** Index of the `}` matching the `{` at `open`, or -1. */
function closeOf(css: string, open: number) {
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

/** The `@media (min-width: 600px)` body that contains `needle`, not the first one. */
function desktopBodyContaining(css: string, need: string) {
  let from = 0;
  while (from < css.length) {
    const start = css.indexOf(RAIL_BREAKPOINT, from);
    if (start < 0) return "";
    const open = css.indexOf("{", start);
    if (open < 0) return "";
    const end = closeOf(css, open);
    if (end < 0) return "";
    const body = css.slice(open + 1, end);
    if (body.includes(need)) return body;
    from = end + 1;
  }
  return "";
}

/** The file with every rail-breakpoint block removed: the portrait/phone CSS. */
function withoutDesktopBlocks(css: string) {
  let kept = "";
  let from = 0;
  while (from < css.length) {
    const start = css.indexOf(RAIL_BREAKPOINT, from);
    if (start < 0) return kept + css.slice(from);
    const open = css.indexOf("{", start);
    const end = open < 0 ? -1 : closeOf(css, open);
    if (end < 0) return kept + css.slice(from);
    kept += css.slice(from, start);
    from = end + 1;
  }
  return kept;
}

const navRules = cssRules(navCss);
const card = bodiesFor(navRules, CONTENT);
const cardWide = bodiesFor(navRules, CONTENT_WIDE);
const portraitCss = withoutDesktopBlocks(navCss);

const baseRail = /(?:^|\n)\.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railAnchor = /\.fb-rail-anchor:has\(> \.fb-nav-rail\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railCard = /\.fb-rail-anchor > \.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railLift = /\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\] :focus-visible\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";

describe("the route column beside the nav rail", () => {
  it("paints the rail's own surface, corner and shadow", () => {
    expect(card).toHaveLength(1);
    const body = card[0] ?? "";
    // Compared against the rail's own declarations, so a change to either side
    // has to move both or fail here.
    expect(declaration(body, "background")).toBe(declaration(baseRail, "background"));
    expect(declaration(body, "background")).toBe("var(--fb-surface)");
    expect(declaration(body, "border-radius")).toBe(declaration(railCard, "border-radius"));
    expect(declaration(body, "border-radius")).toBe("20px");
    expect(declaration(railLift, "box-shadow")).toBe("var(--shadow-md)");
    expect(declaration(body, "box-shadow")).toBe(declaration(railLift, "box-shadow"));
    // The rail's superellipse upgrade stays on the rail: the column is a
    // surface, not an avatar, and one `corner-shape` declaration is the arm.
    expect(body).not.toContain("corner-shape");
  });

  it("mirrors the anchor's frame as an inset, never as padding", () => {
    expect(card).toHaveLength(1);
    const body = card[0] ?? "";
    // The frame is inline only: 4px either side, both block values 0. The foot
    // moved out of the shorthand into the shared outer margin below, so the
    // square plate's `padding: 0 4px 8px` is not a frame this test accepts.
    const frame = paddingParts(railAnchor) ?? NO_PADDING;
    expect(frame.top).toBe("0px");
    expect(frame.bottom).toBe("0px");
    expect(frame.left).toBe(frame.right);
    const inlineFrame = Number.parseFloat(frame.right);
    expect(inlineFrame).toBe(4);
    // The foot is a declaration too, and it is main's: both columns stop on one
    // line under a single 8px band of the page.
    const mainFoot = declaration(body, "margin-block-end");
    expect(mainFoot).toMatch(/^\d+px$/);
    expect(declaration(railAnchor, "margin-block-end")).toBe(mainFoot);
    // `<main>` is the scroll container and the `clientWidth` box the feed's
    // column maths reads: an inset must not touch its content box, and an
    // inline margin on the base rule would replace a readable page's `mx-auto`
    // centring instead of narrowing it.
    expect(declaration(body, "padding")).toBeNull();
    expect(declaration(body, "margin")).toBeNull();
    expect(declaration(body, "margin-inline")).toBeNull();
    expect(declaration(body, "margin-inline-start")).toBeNull();
    expect(declaration(body, "margin-inline-end")).toBeNull();
    // Only the wide canvas fills the row and needs its own inline frame; the
    // anchor's 4px already stands between the two cards.
    expect(cardWide).toHaveLength(1);
    expect(declaration(cardWide[0] ?? "", "margin-inline-end")).toBe(`${inlineFrame}px`);
  });

  it("introduces no colour of its own", () => {
    const body = card[0] ?? "";
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(body).not.toMatch(/\b(?:rgba?|hsla?|oklch|oklab|lab)\(/i);
    expect(body).not.toMatch(/\b(?:white|black|grey|gray|transparent)\b/i);
    // Both faces stay the same surface token, so no canvas turns grey.
    expect(body).toContain("var(--fb-surface)");
  });

  it("leaves the rail, its anchor and the drawer untouched", () => {
    expect(declaration(railAnchor, "background")).toBe("var(--fb-surface-container)");
    // The anchor now closes with main's own corner, read from the same sheet:
    // not a literal, and not "absent". This block refuses to let the
    // route-column rule invent a different corner; the full corner-and-foot
    // contract is pinned in navRailCutout.ownership.test.ts.
    const mainRadius = declaration(card[0] ?? "", "border-radius");
    expect(mainRadius).not.toBeNull();
    expect(declaration(railAnchor, "border-radius")).toBe(mainRadius);
    expect(declaration(railCard, "background")).toBeNull();
    expect(declaration(railCard, "box-shadow")).toBeNull();
    expect(declaration(railCard, "border-radius")).toBe("20px");
    // The phone drawer renders the same rail outside the anchor and keeps its
    // own full width and border.
    const drawer = /\.fb-nav-drawer-panel > \.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
    expect(declaration(drawer, "width")).toBe("100%");
    expect(navCss.match(/\.fb-app-viewport:has\(\.fb-rail-anchor > \.fb-nav-rail\) > main/g)?.length).toBe(2);
  });

  it("never reaches the portrait column", () => {
    // The scope names the in-flow rail, and a phone's bottom bar never renders
    // `.fb-rail-anchor > .fb-nav-rail`; the breakpoint is the rail's own 600px,
    // so the compact layout has no path to this paint at all.
    expect(portraitCss).not.toContain(CONTENT);
    expect(portraitCss).not.toContain(CONTENT_WIDE);
    const railDesktop = desktopBodyContaining(navCss, CONTENT);
    expect(railDesktop).toContain(CONTENT);
    expect(railDesktop).toContain(CONTENT_WIDE);
    expect(railDesktop).toContain(".fb-rail-anchor:has(> .fb-nav-rail)");
    // The column rule lives in the same block as the rail's own frame.
    expect(railDesktop).toContain("background: var(--fb-surface-container);");
  });
});
