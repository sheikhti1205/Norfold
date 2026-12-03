// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static ownership contract for the route column beside the Option B nav rail.
 *
 * The page is the ground (`--fb-surface-container`) and every column beside it
 * is a card (`--fb-surface`). The route column is the same card as the rail
 * card: the same surface token, the same 20px corner, no shadow at rest and no
 * hairline, separated from it only by the shell's 8px gutter. A chat route
 * replaces that one card with the ground between its own panes; Settings keeps
 * the card, because its window is the surface.
 *
 * The gutter belongs to the viewport, not to either column: only the box that
 * wraps both the rail column and `<main>` can make them stop on one line at the
 * foot, and a per-column margin would leave one of them paying twice. That rule
 * is scoped to `min-width: 600px` AND the in-flow rail, because a phone's
 * bottom bar never renders `.fb-rail-anchor > .fb-nav-rail` - the portrait
 * column stays full-bleed with the base viewport rule untouched.
 *
 * `<main>` takes `margin-block: 0` and no padding at all: its block edges are
 * the card's, while the inline margins are left alone so a readable route's
 * `mx-auto` still centres its measure inside that card. It is the route's
 * scroll container and the box `useContentWidth` measures through
 * `clientWidth`, so its content box keeps the width it had and no screen's
 * column maths changes.
 *
 * Rendered geometry remains the lead's deployed-browser acceptance item;
 * jsdom has no layout engine and cannot measure a corner.
 */
const navCss = readFileSync(new URL("../components/Shell.nav.css", import.meta.url), "utf8");
const indexCss = readFileSync(new URL("../index.css", import.meta.url), "utf8");

const CONTENT = ".fb-app-viewport:has(.fb-rail-anchor > .fb-nav-rail) > main";
const CHAT_CARD = `${CONTENT}:has(.fb-chat-page)`;
const GROUND = ".fb-app-viewport:has(.fb-rail-anchor > .fb-nav-rail)";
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
const indexRules = cssRules(indexCss);
const card = bodiesFor(navRules, CONTENT);
const chatCard = bodiesFor(navRules, CHAT_CARD);
const ground = bodiesFor(indexRules, GROUND);
const baseViewport = bodiesFor(indexRules, ".fb-app-viewport");
const portraitCss = withoutDesktopBlocks(navCss);

const baseRail = /(?:^|\n)\.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railAnchor = /\.fb-rail-anchor:has\(> \.fb-nav-rail\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railCard = /\.fb-rail-anchor > \.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railLift = /\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\] :focus-visible\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";

describe("the route column beside the nav rail", () => {
  it("paints the rail's own surface and corner", () => {
    expect(card).toHaveLength(1);
    const body = card[0] ?? "";
    // Compared against the rail's own declarations, so a change to either side
    // has to move both or fail here.
    expect(declaration(body, "background")).toBe(declaration(baseRail, "background"));
    expect(declaration(body, "background")).toBe("var(--fb-surface)");
    expect(declaration(body, "border-radius")).toBe(declaration(railCard, "border-radius"));
    expect(declaration(body, "border-radius")).toBe("20px");
    // No shadow at rest: the tone change from ground to card is the whole edge.
    expect(declaration(railLift, "box-shadow")).toBeNull();
    expect(declaration(body, "box-shadow")).toBe("none");
    // The rail's superellipse upgrade stays on the rail: the column is a
    // surface, not an avatar, and one `corner-shape` declaration is the arm.
    expect(body).not.toContain("corner-shape");
  });

  it("owns no inline frame: no padding and a zero block margin", () => {
    expect(card).toHaveLength(1);
    const body = card[0] ?? "";
    // `<main>` is the scroll container and the `clientWidth` box the feed's
    // column maths reads: it must not carry an inset of its own. Only the block
    // edges are zeroed. An inline margin (or the `margin` shorthand) here would
    // out-rank Tailwind's `mx-auto` on a readable route and pin it to the rail
    // instead of centring it in the card.
    expect(declaration(body, "margin-block")).toBe("0");
    expect(declaration(body, "margin")).toBeNull();
    expect(declaration(body, "padding")).toBeNull();
    expect(declaration(body, "margin-inline")).toBeNull();
    expect(declaration(body, "margin-inline-start")).toBeNull();
    expect(declaration(body, "margin-inline-end")).toBeNull();
    // The wide-canvas inline frame of the rejected 4px model is gone.
    expect(navCss).not.toContain('main[data-canvas="wide"]');
  });

  it("turns only a chat route into the ground between its own cards", () => {
    expect(chatCard).toHaveLength(1);
    const body = chatCard[0] ?? "";
    expect(declaration(body, "background")).toBe("transparent");
    expect(declaration(body, "border-radius")).toBe("0");
    // The panes' own cards carry the surface and the corner; the route card's
    // fill and corner would paint over the gutters between them.
    expect(declaration(body, "box-shadow")).toBeNull();
    // Scoped on the chat page, never the shared split frame: `SplitView` is
    // also Settings' window, and a settings route must keep the shell card
    // behind its own frosted surface.
    expect(navCss).not.toContain("main:has(.fb-split-view)");
    expect(bodiesFor(navRules, `${CONTENT}:has(.fb-split-view)`)).toHaveLength(0);
  });

  it("lets the viewport own the one 8px gutter, on the rail layout only", () => {
    expect(ground).toHaveLength(1);
    const body = ground[0] ?? "";
    expect(declaration(body, "padding-top")).toBe("8px");
    expect(declaration(body, "padding-right")).toBe("calc(8px + env(safe-area-inset-right, 0px))");
    expect(declaration(body, "padding-bottom")).toBe("calc(8px + var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)))");
    // The left edge is the rail column's: it owns the cutout band, so padding
    // it here as well would spend the same inset twice.
    expect(declaration(body, "padding-left")).toBe("0");
    // Desktop only, so the rail column and <main> end on one line at the foot.
    expect(desktopBodyContaining(indexCss, "padding-bottom: calc(8px + var(--safe-area-inset-bottom"))
      .toContain(GROUND);
    // The base rule the phone uses is untouched: no top padding and no 8px
    // outer gutter, so the full-bleed single column stays full-bleed.
    expect(baseViewport).toHaveLength(1);
    expect(declaration(baseViewport[0] ?? "", "padding-top")).toBeNull();
    expect(declaration(baseViewport[0] ?? "", "padding-left")).toBeNull();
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
    // The column is the ground now: it paints nothing and has no corner.
    expect(declaration(railAnchor, "background")).toBe("transparent");
    expect(declaration(railAnchor, "border-radius")).toBe("0");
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
    expect(portraitCss).not.toContain(CHAT_CARD);
    const railDesktop = desktopBodyContaining(navCss, CONTENT);
    expect(railDesktop).toContain(CONTENT);
    expect(railDesktop).toContain(CHAT_CARD);
    expect(railDesktop).toContain(".fb-rail-anchor:has(> .fb-nav-rail)");
    // The column rule lives in the same block as the rail's own frame.
    expect(railDesktop).toContain("background: transparent;");
  });
});
