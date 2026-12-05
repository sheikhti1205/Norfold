// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract for the phone bottom bar and the compact settings band.
 *
 * The slot and the row paint nothing. The bottom bar's destinations sit on its
 * neutral control track (`--fb-surface-container`, the same family as the
 * filter row) and one measured capsule indicator paints the selection, per the
 * approved demo. That indicator is a child of the pill, inset 4px horizontally
 * and centred as a 40px thumb inside the 56px capsule, with a dark/AMOLED
 * override that mirrors the segmented control.
 *
 * Every demo declaration is scoped to `data-layout="bottom"`. The shared
 * `.fb-nav-link` / `.fb-nav-link-active` / `.fb-nav-active-bg` /
 * `.fb-nav-label` rules belong to the rail and the temporary drawer, which keep
 * their own geometry, accent highlight and icon emphasis.
 *
 * The bar floats over the page (`data-floating="true"`), including a wide chat
 * thread: the conversation page reserves the capsule's band inside its own box,
 * so no surface keeps an in-flow full-width strip. While the compact settings
 * window is open the scrim reaches the bottom of `<main>` - which now runs
 * behind the floating bar - and the nav lifts above that layer so it stays live
 * and bright. This is source inspection only: rendered geometry at a phone
 * width remains a deployed-device check and is not claimed here.
 */
const css = readFileSync(new URL("./Shell.nav.css", import.meta.url), "utf8");
const indexCss = readFileSync(new URL("../index.css", import.meta.url), "utf8");

/** Balanced-brace body of the rule opening at (or after) `index`. */
function blockAt(index: number): string {
  const open = css.indexOf("{", index);
  if (open < 0) return "";
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    else if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  return "";
}

function escapeSelector(selector: string): string {
  return selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The body of a rule whose selector starts a line, optionally indented inside a
 * media or container block. Matching the selector start (not any occurrence)
 * keeps a longer grouped selector that merely ends in the same text — such as
 * the floating hit-target `.fb-nav-slot[data-floating="true"] .fb-nav-pill {
 * ... }` — from standing in for the standalone `.fb-nav-pill` rule.
 */
function body(selector: string): string {
  const match = new RegExp(`(?:^|\\n)[ \\t]*${escapeSelector(selector)} \\{`).exec(css);
  expect(match, selector).not.toBeNull();
  return blockAt((match as RegExpExecArray).index);
}

/**
 * A rule whose selector starts a line, so a grouped selector such as
 * `.fb-nav-icon, .fb-nav-label { ... }` cannot claim the name first.
 */
function rule(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return blockAt(start + 1);
}

function declaration(source: string, property: string): string | null {
  return new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`).exec(source)?.[1]?.trim() ?? null;
}

describe("bottom bar surface", () => {
  it("paints nothing on the slot and the control track on the pill", () => {
    expect(declaration(body(".fb-nav-slot"), "background")).toBe("transparent");
    expect(declaration(body(".fb-nav-slot"), "position")).toBe("relative");
    // The floating arm is the shipped phone bar, and a wide chat thread floats
    // it too; the in-flow arm remains the non-floating fallback.
    expect(declaration(body('.fb-nav-slot[data-floating="true"]'), "position")).toBe("fixed");
    expect(declaration(body('.fb-nav-slot[data-floating="true"]'), "bottom")).toBe("0");
    expect(declaration(body(".fb-nav-row"), "background")).toBeNull();
    expect(declaration(body(".fb-nav-row"), "justify-content")).toBe("center");

    const pill = body(".fb-nav-pill");
    expect(declaration(pill, "background")).toBe("var(--fb-surface-container)");
    expect(declaration(pill, "border")).toBe("0");
    expect(declaration(pill, "box-shadow")).toBe("none");
    expect(declaration(pill, "padding")).toBe("0 3px");
    expect(declaration(pill, "align-items")).toBe("center");
    expect(declaration(pill, "justify-content")).toBe("space-between");
    // The capsule spans the row instead of hugging four fixed targets, so the
    // bar never floats as a narrow island with dead bands beside it.
    expect(declaration(pill, "flex")).toBe("1 1 auto");
    expect(declaration(pill, "width")).toBe("max-content");
    expect(declaration(pill, "max-width")).toBe("calc(100% - 60px)");
    expect(declaration(pill, "border-radius")).toBe("999px");
    // The capsule owns the measured indicator's containing block.
    expect(declaration(pill, "position")).toBe("relative");
  });

  it("keeps the transparent floating band from swallowing page presses", () => {
    // The fixed slot spans the whole viewport width; only its controls may take
    // a press, or the empty band above the capsule would eat taps on the page.
    expect(declaration(body('.fb-nav-slot[data-floating="true"]'), "pointer-events")).toBe("none");
    expect(declaration(body('.fb-nav-slot[data-floating="true"] .fb-nav-pill'), "pointer-events")).toBe("auto");
    expect(declaration(body('.fb-nav-slot[data-floating="true"] .fb-nav-more'), "pointer-events")).toBe("auto");
    // The open disclosure layer and its outside-press scrim stay interactive.
    expect(declaration(body('.fb-nav-slot[data-floating="true"] .fb-nav-scrim[data-open="true"]'), "pointer-events")).toBe("auto");
    expect(declaration(body('.fb-nav-slot[data-floating="true"] .fb-nav-panel[data-open="true"]'), "pointer-events")).toBe("auto");
  });

  it("keeps the bottom bar's painted highlight rule", () => {
    const active = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-active-bg');
    // The shared rule keeps the 4px inset for the rail/drawer highlight; the
    // capsule's own indicator overrides the box below.
    expect(declaration(active, "inset")).toBe("4px");
    expect(declaration(active, "border-radius")).toBe("999px");
    expect(declaration(active, "background")).toBe("var(--fb-surface)");

    const dark = body(':root.dark .fb-nav-slot[data-layout="bottom"] .fb-nav-active-bg');
    expect(declaration(dark, "background"))
      .toBe("color-mix(in srgb, var(--fb-on-surface) 12%, var(--fb-surface-container-high))");
    expect(declaration(dark, "box-shadow"))
      .toBe("0 1px 2px rgb(0 0 0 / 0.45), 0 2px 10px rgb(0 0 0 / 0.3)");

    // The shared rule is the rail's: full-inset, no paint of its own, so the
    // rail's Tailwind accent class stays the only thing colouring its nail.
    const shared = rule(".fb-nav-active-bg");
    expect(declaration(shared, "position")).toBe("absolute");
    expect(declaration(shared, "inset")).toBe("0");
    expect(declaration(shared, "border-radius")).toBe("inherit");
    expect(declaration(shared, "box-shadow")).toBe("var(--shadow-sm)");
    expect(declaration(shared, "background")).toBeNull();
  });

  it("sizes the bottom bar's inactive destinations at 48px and the active one by its word", () => {
    const link = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-link');
    expect(declaration(link, "width")).toBe("48px");
    expect(declaration(link, "flex")).toBe("0 0 48px");
    expect(declaration(link, "padding")).toBe("0");
    // The label's own margin supplies the gap, so a collapsed word does not
    // shift the inactive icon.
    expect(declaration(link, "gap")).toBe("0");

    const active = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-link-active');
    expect(declaration(active, "flex")).toBe("0 1 auto");
    expect(declaration(active, "width")).toBe("auto");
    expect(declaration(active, "padding")).toBe("0 10px");

    // A measured pill gives every destination an inline width; the flex
    // fallback above still applies when no layout pass exists.
    const measured = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-pill.measured .fb-nav-link');
    expect(declaration(measured, "flex")).toBe("0 0 auto");

    // The shared row is the rail's and keeps its 48px floor and weight.
    const shared = rule(".fb-nav-link");
    expect(declaration(shared, "flex")).toBe("1 1 0");
    expect(declaration(shared, "min-width")).toBe("48px");
    expect(declaration(shared, "min-height")).toBe("48px");
    expect(declaration(shared, "padding")).toBe("4px 2px");
    expect(declaration(rule(".fb-nav-link-active"), "font-weight")).toBe("600");
  });

  it("keeps every bottom word mounted and expands only the selected one", () => {
    const label = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-label');
    // Every destination renders its word; a resting one collapses to zero
    // while keeping the painted font and truncation rules for its expansion.
    expect(declaration(label, "max-width")).toBe("0");
    expect(declaration(label, "opacity")).toBe("0");
    expect(declaration(label, "margin-left")).toBe("0");
    expect(declaration(label, "font-size")).toBe("0.8125rem");
    expect(declaration(label, "font-weight")).toBe("650");
    // The demo's word tracking, and the same value the measurer falls back to.
    expect(declaration(label, "letter-spacing")).toBe("-0.01em");
    expect(declaration(label, "text-overflow")).toBe("ellipsis");

    const activeLabel = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-link-active .fb-nav-label');
    expect(declaration(activeLabel, "max-width")).toBe("130px");
    expect(declaration(activeLabel, "opacity")).toBe("1");
    expect(declaration(activeLabel, "margin-left")).toBe("6px");
    expect(activeLabel).not.toContain("position: absolute");

    // The shared label is the rail's: 12px, no truncation rule of its own.
    const shared = rule(".fb-nav-label");
    expect(declaration(shared, "font-size")).toBe("0.75rem");
    expect(shared).not.toContain("text-overflow");
    expect(shared).not.toContain("max-width");

    // The old phone-width query clipped the word into a 1x1 box; it is gone.
    expect(css).not.toContain("@container (max-width: 24rem)");
    expect(css).not.toContain("clip-path: inset(50%)");

    // The tight tier only shrinks padding, gap and the word; never a hide, and
    // it too is scoped to the bottom bar.
    const tight = body("@container (max-width: 21rem)");
    expect(declaration(tight, "padding")).toBe("0 8px");
    expect(declaration(tight, "font-size")).toBe("0.78125rem");
    expect(tight).toContain("margin-left: 4px");
    expect(tight).toContain('.fb-nav-slot[data-layout="bottom"]');
    expect(tight).not.toContain("position");
    expect(tight).not.toContain("width");
  });

  it("keeps one measured indicator for the whole capsule", () => {
    const indicator = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-pill > .fb-nav-active-bg');
    // The 40px thumb is centred in the 56px capsule: 8px above and below, on
    // the same axis as the icon and word it carries.
    expect(declaration(indicator, "top")).toBe("8px");
    expect(declaration(indicator, "height")).toBe("40px");
    expect(declaration(indicator, "left")).toBe("0");
    expect(declaration(indicator, "right")).toBe("auto");
    expect(declaration(indicator, "width")).toBe("0");
    expect(declaration(indicator, "pointer-events")).toBe("none");
    // The box slides on the demo's curve; the selected tab does not resize with
    // it, so the tab's only transition is its ink.
    expect(declaration(indicator, "transition"))
      .toContain("left 260ms cubic-bezier(.2,.9,.25,1.05)");
    expect(declaration(indicator, "transition"))
      .toContain("width 260ms cubic-bezier(.2,.9,.25,1.05)");
    expect(declaration(body('.fb-nav-slot[data-layout="bottom"] .fb-nav-link'), "transition"))
      .toBe("color 160ms");
    // The selected link no longer owns a thumb: the capsule does.
    expect(css).not.toContain(".fb-nav-link-active .fb-nav-active-bg {");
  });

  it("keeps the outside-press layer transparent and the More shadow tight", () => {
    // The owner's screenshots show the page at normal brightness behind the
    // open panel, so the layer that closes on an outside press paints nothing.
    const scrim = body(".fb-nav-scrim");
    expect(declaration(scrim, "background")).toBe("transparent");
    expect(css).not.toContain("background: var(--scrim)");
    // A short contact shadow instead of the wide raised shadow that spilled
    // into the gap between the capsule and the plus.
    expect(declaration(body(".fb-nav-more"), "box-shadow"))
      .toBe("0 2px 6px rgb(0 0 0 / 0.22)");
    expect(declaration(body(".fb-nav-more"), "box-shadow")).not.toContain("var(--shadow-md)");
  });

  it("commits measured geometry without transitions for one frame", () => {
    // Both selectors share one declaration; query the second, whose line ends
    // the group's selector list.
    const instant = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-pill.instant .fb-nav-label');
    expect(declaration(instant, "transition")).toBe("none !important");
    expect(css).toContain('.fb-nav-slot[data-layout="bottom"] .fb-nav-pill.instant > .fb-nav-active-bg');
  });

  it("lifts the floating bar above the compact settings scrim", () => {
    // <main> now reaches the bottom of the viewport, so the scrim dims the page
    // behind the bar; the bar itself must keep painting (and working) above it.
    expect(
      declaration(body(".fb-app-viewport[data-settings-open] .fb-nav-slot"), "z-index"),
    ).toBe("90");
    // The in-band dim and the recoloured capsule belonged to the in-flow bar;
    // with the scrim behind the whole box they would be a second treatment.
    expect(css).not.toContain(".fb-nav-slot::before");
    expect(css).not.toContain(".fb-app-viewport[data-settings-open] .fb-nav-pill");
    expect(css).not.toContain(".fb-nav-slot .fb-nav-link:not(.fb-nav-link-active)");
  });
});

/**
 * Phone bar disclosure paint. A jsdom test can find every cell while the panel
 * is blank in Chrome, so the resting visibility is pinned here as a CSS state:
 * the open selector is the settled value, and the closed selector keeps its
 * paint for the exit by delaying `visibility` instead of cutting it.
 */
describe("bottom bar disclosure paint", () => {
  it("keeps the closed panel mounted but hidden until the exit paints", () => {
    const panel = body(".fb-nav-panel");
    expect(declaration(panel, "visibility")).toBe("hidden");
    expect(declaration(panel, "opacity")).toBe("0");
    expect(declaration(panel, "transform")).toBe("translateY(10px)");
    expect(panel).toContain("visibility 0s linear 220ms");
  });

  it("settles the open panel and every tile from the open state", () => {
    const open = body('.fb-nav-panel[data-open="true"]');
    expect(declaration(open, "opacity")).toBe("1");
    expect(declaration(open, "visibility")).toBe("visible");
    expect(open).toContain("visibility 0s linear 0s");

    const cells = body('.fb-nav-panel[data-open="true"] .fb-nav-panel-cell');
    expect(declaration(cells, "opacity")).toBe("1");
    expect(declaration(cells, "transition-delay"))
      .toBe("calc(40ms + var(--i, 0) * 16ms)");
  });

  it("centres a compact tile grid and turns the More glyph into the close", () => {
    const panel = body(".fb-nav-panel");
    expect(declaration(panel, "width")).toBe("calc(100% - 24px)");
    expect(declaration(panel, "max-width")).toBe("22rem");
    expect(declaration(panel, "margin-inline")).toBe("auto");
    expect(declaration(panel, "border-radius")).toBe("24px");

    // The owner's tool-grid reference: four rounded tiles per row, labels under.
    const grid = body(".fb-nav-panel-grid");
    expect(declaration(grid, "grid-template-columns")).toBe("repeat(4, minmax(0, 1fr))");
    const tile = body(".fb-nav-panel-tile");
    expect(declaration(tile, "width")).toBe("48px");
    expect(declaration(tile, "height")).toBe("48px");
    expect(declaration(tile, "border-radius")).toBe("16px");

    // The leading Create report tile is the accent action, so the panel keeps
    // one obvious primary control without a second full-width row.
    const createTile = body(".fb-nav-panel-cell-create .fb-nav-panel-tile");
    expect(declaration(createTile, "background")).toBe("var(--fb-primary)");
    expect(declaration(createTile, "color")).toBe("var(--fb-on-primary)");

    // One plus glyph rotating into the close cross: the bar's More control is
    // the panel's own close, so there is no second control to swap in. Match the
    // rule by its declaration, because the reduced-motion arm earlier in the
    // sheet also names this selector with `transition: none`.
    expect(css).toContain(".fb-nav-more-icon { transition: transform 220ms");
    expect(css).toContain(
      '.fb-nav-more[data-open="true"] .fb-nav-more-icon { transform: rotate(135deg); }',
    );
    expect(css).not.toContain("rotate(180deg)");
  });

  it("removes the rejected visible heading rule", () => {
    expect(css).not.toContain(".fb-nav-panel-title");
  });

  it("makes the departing panel unable to swallow a press", () => {
    expect(css).toContain('.fb-nav-panel[data-open="false"] * { pointer-events: none; }');
    expect(css).toContain('.fb-nav-panel[data-open="false"],');
  });

  it("drops stagger, travel and delayed visibility under reduced motion", () => {
    // The OS arm excludes an explicit "full" override; the effective class is
    // still the final authority.
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?:root:not\(\[data-reduce-motion-override="full"\]\) \.fb-nav-scrim/,
    );
    expect(css).toContain("transition: none;");
    expect(css).toContain(
      'html.fb-reduce-motion .fb-nav-panel[data-open="true"] .fb-nav-panel-cell { transition-delay: 0s; }',
    );
  });
});

describe("app-level top header", () => {
  it("owns the status-bar inset and clears it from the route inside <main>", () => {
    expect(declaration(body(".fb-nav-top"), "padding"))
      .toBe("calc(6px + var(--fb-top-inset)) 16px 6px");
    // The header pays the cutout; the route chrome below inherits zero so no
    // second strip is reserved under a header that already cleared it.
    expect(declaration(body('.fb-app-viewport[data-nav-top="true"] > main'), "--fb-top-inset"))
      .toBe("0px");
    expect(body(".fb-nav-top-inner")).toContain("max-width: 44rem");
  });

  it("opens its disclosure below the header, not above the workspace", () => {
    const panel = body(".fb-nav-top .fb-nav-panel");
    expect(declaration(panel, "top")).toBe("calc(100% + 8px)");
    expect(declaration(panel, "bottom")).toBe("auto");
    const scrim = body(".fb-nav-top .fb-nav-scrim");
    expect(declaration(scrim, "top")).toBe("100%");
    expect(declaration(scrim, "bottom")).toBe("auto");
  });

  it("drops words at the narrow tiers but keeps a 48px-wide target", () => {
    // The active word survives until the smallest tier, where the row becomes
    // four 48px icon targets plus a 48px More control.
    expect(css).toContain("@container (max-width: 34rem)");
    expect(css).toContain("@container (max-width: 21rem)");
    expect(body(".fb-nav-top .fb-nav-link")).toContain("min-width: 48px");
  });

  it("keeps the compact 40px paint but gives every control a 44px target", () => {
    // Height stays 40px (the approved header shape); a transparent ::after
    // grows the hit box 2px above and below without widening the control, so
    // neighbours never overlap and the focus ring stays on the paint.
    expect(declaration(body(".fb-nav-top .fb-nav-link"), "height")).toBe("40px");
    expect(declaration(body(".fb-nav-top-more"), "height")).toBe("40px");
    // The sheet is CRLF, so match the grouped selector with whitespace, not a
    // bare newline.
    expect(css).toMatch(/\.fb-nav-top \.fb-nav-link,\s*\.fb-nav-top-more \{ position: relative; \}/);
    expect(css).toMatch(/\.fb-nav-top \.fb-nav-link::after,\s*\.fb-nav-top-more::after \{/);
    expect(css).toContain("inset-block: -2px; inset-inline: 0;");
  });
});

describe("floating bar clearance in the conversation", () => {
  it("counts the page padding once and clears the details pane", () => {
    // The route page already pads its foot, so the transcript's generated end
    // block must not reserve the same band a second time.
    expect(indexCss).toContain(
      '.fb-chat-page[aria-label="Conversation"]:not([data-surface="dock"]) {',
    );
    expect(indexCss).toContain(
      '.fb-chat-page[aria-label="Conversation"] .fb-chat-messages::after,',
    );
    // A floating dock window sits above the bar and inherits neither gap.
    expect(indexCss).toContain(".fb-chat-dock .fb-chat-messages::after,");
    expect(indexCss).toContain(".fb-chat-dock .fb-chat-list::after {");
    // The details pane is outside the page's padding, so it owns an end gap.
    expect(indexCss).toContain(
      "padding-block-end: calc(0.75rem + var(--fb-nav-clearance));",
    );
  });
});
