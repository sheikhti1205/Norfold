// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static ownership contract for the Option B navigation rail.
 *
 * The page is the ground (`--fb-surface-container`) and every column beside it
 * is a card (`--fb-surface`). The column (`.fb-rail-anchor`) paints nothing: it
 * owns only the space around the rail card - one 8px gutter on its inline end,
 * the same 8px plus the physical left cutout on its start, and the shell's full
 * content height - so the ground shows between the cards and the rail card and
 * the route card end on one line at the foot. The rail inside is the card: the
 * chat panes' 20px corner, no border and no shadow at rest, upgraded to the
 * avatars' superellipse where `corner-shape` exists while the absolute 20px
 * stays the whole shape elsewhere. Surface on ground is the only separation, so
 * no rule here may paint a hairline or a drop shadow; the hover/focus overlay
 * is a width change, not a lift.
 *
 * Every width on the column is a COLUMN width: the card's budget, the 8px
 * gutter and the cutout. The painted card is therefore the column minus two
 * gutters, which keeps the 56 / 184 / 188 surfaces and the 44px hit target. The
 * stored pinned width reaches the column through the root `--fb-rail-w`
 * variable; the rail itself must never carry an inline width, which would
 * out-rank the 100% card rule and cover that gutter. The in-rail wordmark is
 * 1.125rem/700 - the same size as an AppBar screen title, because the owner
 * rejected a name smaller than the Chat title. Collapsed, the rail shows only
 * its mark; the wordmark joins the head only when the panel is named (pinned,
 * hover- or focus-expanded), and no strip is reserved beside the column. The
 * phone drawer sits outside `.fb-rail-anchor`, so its full width and own border
 * are untouched. Rendered geometry remains the lead's deployed-browser
 * acceptance item.
 */
const navCss = readFileSync(new URL("../components/Shell.nav.css", import.meta.url), "utf8");
const outsideCss = readFileSync(new URL("../components/navOutsideBrand.css", import.meta.url), "utf8");
const avatarCss = readFileSync(new URL("../components/avatarShape.css", import.meta.url), "utf8");

const baseRail = /(?:^|\n)\.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railColumn = /\.fb-rail-anchor:has\(> \.fb-nav-rail\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const pinnedColumn = /\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="true"\]\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const hoverColumn = /\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\] :focus-visible\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railSurface = /\.fb-rail-anchor > \.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const pinnedSurface = /\.fb-rail-anchor > \.fb-nav-rail\[data-pinned="true"\] \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const hoverSurface = /\.fb-rail-anchor > \.fb-nav-rail\[data-pinned="false"\]:is\(\[data-hover-expanded="true"\], :has\(:focus-visible\)\) \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const drawerRail = /\.fb-nav-drawer-panel > \.fb-nav-rail \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railHeadInset = /\.fb-rail-anchor > \.fb-nav-rail > \.fb-nav-rail-head \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
const railWordmark = /\.fb-nav-wordmark \{([^}]*)\}/.exec(navCss)?.[1] ?? "";

/** The `@media (min-width: 600px)` body that owns `query`, not the first one. */
function desktopBody(css: string, query: string) {
  let from = 0;
  while (from < css.length) {
    const start = css.indexOf("@media (min-width: 600px)", from);
    if (start < 0) return "";
    const open = css.indexOf("{", start);
    if (open < 0) return "";
    let depth = 0;
    let end = -1;
    for (let index = open; index < css.length; index += 1) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") {
        depth -= 1;
        if (depth === 0) { end = index; break; }
      }
    }
    if (end < 0) return "";
    const body = css.slice(open + 1, end);
    if (body.includes(query)) return body;
    from = end + 1;
  }
  return "";
}

/** The `@supports (...)` body for `query`, found by brace matching. */
function supportsBody(css: string, query: string) {
  const start = css.indexOf(query);
  if (start < 0) return "";
  const open = css.indexOf("{", start);
  if (open < 0) return "";
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  return "";
}

/** A rule's value for one declaration, or "" when it does not declare it. */
function valueOf(body: string, property: string) {
  return new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`).exec(body)?.[1]?.trim() ?? "";
}

/**
 * Split a value on whitespace that is outside any parentheses. A shorthand
 * pair such as `calc(8px + var(--fb-rail-cutout)) 8px` is two components, not
 * four: the spaces inside `calc()` and `var()` do not separate them.
 */
function splitTopLevel(value: string) {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") depth += 1;
    else if (char === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(char)) {
      if (current) { parts.push(current); current = ""; }
      continue;
    }
    current += char;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * The column's start and end gutters in px. Option B keeps them as one
 * `padding-inline` pair: `calc(8px + the cutout)` on the start, a bare 8px on
 * the end.
 */
function columnGutters() {
  const [start = "", end = ""] = splitTopLevel(valueOf(railColumn, "padding-inline"));
  expect(start).toBe("calc(8px + var(--fb-rail-cutout))");
  expect(end).toBe("8px");
  // Both block edges are 0: the viewport owns the shell's top and bottom
  // gutter, so the card never pays a second foot of its own.
  expect(valueOf(railColumn, "padding-block")).toBe("0");
  return { start: 8, end: 8 };
}

/**
 * The card a budget paints. The column is the budget plus one 8px gutter, and
 * the card sits inside both gutters, so the net subtraction is one 8px. The
 * cutout cancels the same way (column and start gutter both carry it).
 */
function cardOf(budget: number) {
  const gutter = 8;
  return budget + gutter - gutter * 2;
}

const railDesktop = desktopBody(navCss, ".fb-rail-anchor:has(> .fb-nav-rail)");

describe("Option B navigation rail", () => {
  it("keeps the column transparent and paints only the rail card", () => {
    expect(railColumn).toContain("background: transparent;");
    // The ground is what separates the cards; a column background would paint
    // over it and put the rail back in a plate.
    expect(valueOf(railColumn, "border-radius")).toBe("0");
    const gutters = columnGutters();
    expect(gutters.start).toBe(8);
    expect(gutters.end).toBe(8);
    // Full content height: the viewport's own 8px padding above and below is
    // the whole gutter, so the rail card and the route card end on one line.
    expect(valueOf(railColumn, "height")).toBe("100%");
    expect(valueOf(railColumn, "margin")).toBe("0");
    // The column still carries the rail's old stacking, so the hover/focus
    // overlay paints above <main> exactly as the rail's own z-index 30 did.
    expect(railColumn).toContain("z-index: 30;");
    expect(railColumn).not.toMatch(/(^|[;\n])\s*border\s*:/);
    // No shadow at rest anywhere on the anchor: surface on ground is the edge.
    expect(navCss).not.toMatch(/\.fb-rail-anchor[^{}]*\{[^}]*box-shadow:\s*var\(/);
    expect(railColumn).not.toContain("corner-shape");
    // The card: no border, the panes' absolute 20px corner, and no background
    // of its own - it inherits the base rail's `--fb-surface` paint.
    expect(railSurface).toContain("border: 0;");
    expect(railSurface).toContain("border-radius: 20px;");
    expect(railSurface).not.toContain("background");
    expect(railDesktop).toContain(".fb-rail-anchor:has(> .fb-nav-rail)");
    expect(railDesktop).toContain(".fb-rail-anchor > .fb-nav-rail");
    // The rejected mechanism was a border ring whose 24px outer corner and
    // 20px inner edge both drew on the surface-colored viewport. The floating
    // More panel is a separate card whose own 24px corner is covered by the
    // navigation surface contract, so this check stays scoped to the rail.
    expect(navCss).not.toContain("border-inline-width");
    expect(navCss).not.toContain("border-block-end-width");
    expect(railColumn).not.toContain("border-radius: 24px");
    expect(railSurface).not.toContain("border-radius: 24px");
  });

  it("shapes the rail with the canonical squircle and keeps the 20px fallback", () => {
    const shapeArm = supportsBody(navCss, "@supports (corner-shape: squircle)");
    expect(shapeArm).toContain(".fb-rail-anchor > .fb-nav-rail");
    expect(shapeArm).toContain("corner-shape: squircle;");
    // The arm upgrades the shape only: no engine loses the radius and no
    // second corner source competes with it.
    expect(shapeArm).not.toContain("border-radius");
    // The avatar's 32% belongs to a glyph box. The rail is a surface and keeps
    // the absolute 20px wherever the superellipse is unavailable.
    expect(railSurface).toContain("border-radius: 20px;");
    expect(railSurface).not.toMatch(/border-radius:[^;}]*%/);
    expect(avatarCss).toMatch(/\.fb-avatar-squircle \{[^}]*border-radius: var\(--fb-avatar-radius, 32%\);/);
    expect(avatarCss).toMatch(/@supports \(corner-shape: squircle\) \{[\s\S]*?corner-shape: squircle;/);
    // One surface takes the shape (the declaration, not the at-rule prelude):
    // the drawer, the right info pane and the chat cards keep their own.
    expect(navCss.match(/corner-shape: squircle;/g)?.length).toBe(1);
    expect(drawerRail).not.toContain("corner-shape");
  });

  it("keeps the 64/72px column, the stored pinned width and the hover cancellation", () => {
    expect(navCss).toMatch(/--fb-rail-collapsed: 64px;/);
    expect(navCss).toMatch(/@media \(min-width: 1200px\) \{[\s\S]*?--fb-rail-collapsed: 72px;/);
    expect(navCss).toMatch(/--fb-rail-expanded: 196px;/);
    // Column = card budget + one 8px gutter + the cutout band.
    expect(railColumn).toContain("width: calc(var(--fb-rail-collapsed) + 8px + var(--fb-rail-cutout));");
    expect(pinnedColumn).toContain("width: calc(var(--fb-rail-w, 192px) + 8px + var(--fb-rail-cutout));");
    expect(railDesktop).toMatch(/\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\]\[data-hover-expanded="true"\]\)/);
    expect(railDesktop).toMatch(/\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\] :focus-visible\)/);
    expect(hoverColumn).toContain("width: calc(var(--fb-rail-expanded) + 8px + var(--fb-rail-cutout));");
    expect(hoverColumn).toContain("margin-inline-end: calc(var(--fb-rail-collapsed) - var(--fb-rail-expanded));");
    // The overlay is a width change, not a lift: no shadow on either arm.
    expect(hoverColumn).not.toContain("box-shadow");
    // The base rail keeps its own width because the phone drawer renders it
    // outside the column; only the column's card override moves inside.
    expect(baseRail).toContain("width: calc(var(--fb-rail-collapsed) + var(--fb-rail-cutout));");
    // The card fills the column's content box in every state, so the column
    // never adds width and <main> never reflows.
    expect(railSurface).toContain("width: 100%;");
    expect(pinnedSurface).toContain("width: 100%;");
    expect(hoverSurface).toContain("width: 100%;");
    expect(hoverSurface).toContain("margin-inline-end: 0;");
    expect(hoverSurface).toContain("box-shadow: none;");
  });

  it("derives every surface from the column and never from an inline width", () => {
    const shellSource = readFileSync(new URL("../components/Shell.tsx", import.meta.url), "utf8");
    const { start, end } = columnGutters();
    expect(start + end).toBe(16);
    // One width owner: the stored value is published as the root variable and
    // the column reads it. A React inline width on the rail out-ranks the
    // `100%` card rule, so the stored width would paint inside the already
    // inset column and cover the gutter to the list.
    expect(shellSource).not.toMatch(/\bwidth:\s*railWidthState/);
    expect(shellSource).toContain('setProperty("--fb-rail-w", `${railWidthState}px`)');
    // The resize handle still reports the stored column width.
    expect(shellSource).toContain("aria-valuenow={railWidthState}");
    expect(shellSource).toContain("aria-valuetext={`${railWidthState} pixels`}");
    // Card = budget + gutter - both gutters. The stored pinned (192), hover
    // (196) and collapsed (64/72) budgets therefore paint 184/188/56/64.
    expect(cardOf(192)).toBe(184);
    expect(cardOf(196)).toBe(188);
    expect(cardOf(64)).toBe(56);
    expect(cardOf(72)).toBe(64);
    expect(pinnedSurface).not.toMatch(/width:\s*var\(--fb-rail-w/);
  });

  it("keeps the card's start cutout padding cancelled, never doubled", () => {
    // The column's start gutter already holds `8px + cutout`; the card sits
    // inside it, so repeating the term on the card would shift every hit box
    // inward by the inset.
    expect(valueOf(railSurface, "padding-inline-start")).toBe("6px");
    expect(valueOf(pinnedSurface, "padding-inline-start")).toBe("10px");
    // The base rail (the phone drawer) keeps the cutout term it needs.
    expect(baseRail).toContain("padding-inline-start: calc(6px + var(--fb-rail-cutout));");
    expect(drawerRail).toContain("padding-inline-start: calc(10px + var(--fb-rail-cutout));");
  });

  it("still fits the 44px hit target and keeps the icon axis on the gutter", () => {
    const gutter = columnGutters().start;
    const paddingInline = Number(/\.fb-nav-rail \{[^}]*padding: \d+px (\d+)px;/.exec(navCss)?.[1] ?? "");
    expect(paddingInline).toBe(6);
    // The card is the column minus both gutters; the rail's own 6px padding
    // then leaves the 44px hit box unchanged.
    const narrowContent = cardOf(64) - paddingInline * 2;
    const wideContent = cardOf(72) - paddingInline * 2;
    expect(narrowContent).toBe(44);
    expect(wideContent).toBe(52);
    // Icon axis from the physical left: the 8px gutter, the rail's 6px
    // padding and half the content box.
    expect(gutter + paddingInline + narrowContent / 2).toBe(36);
    expect(gutter + paddingInline + wideContent / 2).toBe(40);
  });

  it("moves only the in-flow rail's head clear of the status bar", () => {
    // The page is edge-to-edge, so the in-flow rail's head starts under the
    // status bar; the route-edge contract does not cover it. The shared
    // `--fb-top-inset` token is 0px in immersive mode, so the same declaration
    // is the mode gate.
    expect(valueOf(railHeadInset, "margin-block-start")).toBe("var(--fb-top-inset)");
    // The drawer already carries the inset as panel padding; a head margin there
    // would spend the same band twice.
    expect(drawerRail).toContain("padding-block-start: calc(10px + var(--fb-top-inset));");
    expect(drawerRail).not.toMatch(/margin-block-start/);
    expect(navCss).not.toMatch(/(?:^|\n)\.fb-nav-rail-head \{[^}]*margin-block-start/);
  });

  it("keeps the 28px mark on the icon axis inside the narrowed column", () => {
    const brand = /\.fb-nav-brand \{([^}]*)\}/.exec(navCss)?.[1] ?? "";
    expect(brand).toContain("justify-content: center;");
    expect(brand).toContain("padding: 0 10px;");
    expect(navCss).toMatch(/\.fb-nav-rail\[data-pinned="false"\] \.fb-nav-rail-head \{[^}]*justify-content: center;/);
  });

  it("keeps the 32px head centre and the anchor's flex box", () => {
    expect(navCss).toMatch(/--fb-rail-head-center: 32px;/);
    expect(navCss).toMatch(/\.fb-nav-rail-head \{[^}]*min-height: 48px;/);
    // No block inset at all on the column: the head centre stays the rail's
    // 8px padding plus half the 48px head, and the viewport owns the shell's
    // top and bottom gutter instead of a per-column margin.
    expect(valueOf(railColumn, "padding-block")).toBe("0");
    expect(railColumn).not.toMatch(/padding-top|padding-block-start|padding-bottom|padding-block-end/);
    // Declaration-scoped: the `transition` value names `margin-inline-end` and
    // must not read as a margin of its own.
    expect(railColumn).not.toMatch(/(?:^|[;\s])margin-(?:block|inline|top|bottom|left|right)(?:-(?:start|end))?\s*:/);
    expect(outsideCss).toMatch(/\.fb-rail-anchor \{[^}]*min-width: 0;/);
    expect(outsideCss).not.toMatch(/\.fb-rail-anchor \{[^}]*padding/);
  });

  it("keeps one 1.125rem wordmark matching the AppBar title", () => {
    expect(railWordmark).toContain("font-size: 1.125rem;");
    expect(railWordmark).not.toContain("font-size: 1rem;");
    expect(railWordmark).toContain("font-weight: 700;");
    expect(railWordmark).toContain("letter-spacing: -0.02em;");
    expect(railWordmark).toContain("line-height: 1.2;");
    // Parity is with the title's size, not its weight: 1.125rem is 18px at a
    // 16px root. The name keeps its own 700 so it still reads as a wordmark.
    const appBarCss = readFileSync(new URL("../components/appBar.css", import.meta.url), "utf8");
    expect(appBarCss).toMatch(/\.fb-app-bar-title :is\(h1, h2\) \{[^}]*font-size: 1\.125rem;/);
  });

  it("reserves no strip beside the rail", () => {
    // The wordmark lives inside the expanded panel; the collapsed column is
    // followed directly by <main>, one 8px gutter after the rail card.
    expect(outsideCss).not.toContain("fb-nav-outside-brand");
    expect(outsideCss).not.toMatch(/margin-inline-end:\s*5rem/);
    expect(navCss).not.toMatch(/margin-inline-end:\s*5rem/);
    expect(navCss).not.toMatch(/5rem \+ var\(--fb-rail/);
    expect(navCss).not.toMatch(/@media \(min-width: 900px\)/);
    // Hover/focus widens the column by 132px; the shell cancels exactly that, so
    // <main> never moves while the panel overlays. Both width terms carry the
    // 8px gutter and the cutout, so those cancel out of the difference too.
    expect(hoverColumn).toContain("margin-inline-end: calc(var(--fb-rail-collapsed) - var(--fb-rail-expanded));");
    expect(outsideCss).not.toContain("--fb-reader-gutter");
    expect(outsideCss).not.toMatch(/\.fb-notification-header/);
    expect(outsideCss).not.toMatch(/\.fb-saved-reports-header/);
    expect(outsideCss).not.toMatch(/\.fb-settings-sticky/);
    expect(outsideCss).not.toContain("--fb-outside-band");
    expect(outsideCss).not.toMatch(/\.fb-rail-anchor[^{}]*::after/);
    expect(outsideCss).not.toMatch(/> main \{\s*padding-block-start/);
  });

  it("keeps no outside-name or chat-rail band exception", () => {
    // The collapsed conversation list no longer swaps a duplicate name: there is
    // no outside name to yield, so its old band exception is gone too.
    expect(outsideCss).not.toContain("fb-split-list");
    expect(outsideCss).not.toContain("fb-chat-rail");
    expect(outsideCss).not.toMatch(/\.fb-chat-rail-header/);
    // No new named wordmark or header copy was introduced under the rail.
    expect(outsideCss).not.toMatch(/\.fb-chat-rail-header \.fb-nav/);
  });

  it("turns the column and card transitions off with reduced motion", () => {
    expect(navCss).toMatch(/@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.fb-rail-anchor:has\(> \.fb-nav-rail\) \{ transition: none;/);
    expect(navCss).toMatch(/html\.fb-reduce-motion \.fb-rail-anchor:has\(> \.fb-nav-rail\) \{ transition: none;/);
  });

  it("matches hover and focus without nesting :has, and hides the column in the editor", () => {
    // `:has()` is invalid inside `:has()`, so a nested guard is dropped whole
    // and the 196px overlay would silently never open.
    expect(navCss).not.toMatch(/\.fb-rail-anchor[^{}]*:has\([^)]*:has\(/);
    // The fullscreen editor hides the rail; the column that now owns its
    // gutters must go with it or the editor loses a strip of canvas.
    expect(navCss).toMatch(/body:has\(#report-editor-overlay\) \.fb-rail-anchor,\s*body:has\(#report-editor-overlay\) \.fb-nav-rail \{ display: none; \}/);
  });

  it("leaves the phone drawer's own width and border alone", () => {
    expect(drawerRail).toContain("width: 100%;");
    expect(drawerRail).toContain("border-inline-end: 1px solid var(--fb-outline-variant);");
    expect(railSurface).not.toContain("data-drawer");
    expect(railColumn).not.toContain("data-drawer");
    expect(navCss).toMatch(/\.fb-nav-drawer \{[^}]*z-index: 65;/);
    expect(navCss).not.toMatch(/body:has\(\.fb-nav-drawer\)\s+\.fb-hover-label/);
  });
});
