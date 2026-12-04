// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract for the phone bottom bar and the compact settings band.
 *
 * The slot and the row paint nothing. The bottom bar's destinations sit on its
 * neutral control track (`--fb-surface-container`, the same family as the
 * filter row) and one measured capsule indicator paints the selection, per the
 * approved demo. That indicator is a child of the pill, inset 4px inside the
 * 40px band, with a dark/AMOLED override that mirrors the segmented control.
 *
 * Every demo declaration is scoped to `data-layout="bottom"`. The shared
 * `.fb-nav-link` / `.fb-nav-link-active` / `.fb-nav-active-bg` /
 * `.fb-nav-label` rules belong to the rail and the temporary drawer, which keep
 * their own geometry, accent highlight and icon emphasis.
 *
 * While the compact settings window is open the bar stays live, so the scrim
 * must continue across its in-flow band instead of stopping at `<main>` and
 * leaving a bright strip under the card; the painted capsule dims with the
 * band so the track cannot read as a lit plate. This is source inspection only:
 * rendered geometry at a phone width remains a deployed-device check and is not
 * claimed here.
 */
const css = readFileSync(new URL("./Shell.nav.css", import.meta.url), "utf8");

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

function body(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return blockAt(start);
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
    expect(declaration(body(".fb-nav-row"), "background")).toBeNull();

    const pill = body(".fb-nav-pill");
    expect(declaration(pill, "background")).toBe("var(--fb-surface-container)");
    expect(declaration(pill, "border")).toBe("0");
    expect(declaration(pill, "box-shadow")).toBe("none");
    expect(declaration(pill, "padding")).toBe("0 3px");
    expect(declaration(pill, "align-items")).toBe("center");
    expect(declaration(pill, "justify-content")).toBe("space-between");
    expect(declaration(pill, "flex")).toBe("1 1 0");
    expect(declaration(pill, "border-radius")).toBe("999px");
    // The capsule owns the measured indicator's containing block.
    expect(declaration(pill, "position")).toBe("relative");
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
    expect(declaration(indicator, "top")).toBe("4px");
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

  it("commits measured geometry without transitions for one frame", () => {
    // Both selectors share one declaration; query the second, whose line ends
    // the group's selector list.
    const instant = body('.fb-nav-slot[data-layout="bottom"] .fb-nav-pill.instant .fb-nav-label');
    expect(declaration(instant, "transition")).toBe("none !important");
    expect(css).toContain('.fb-nav-slot[data-layout="bottom"] .fb-nav-pill.instant > .fb-nav-active-bg');
  });

  it("dims the bar's band while the compact settings window is open", () => {
    expect(declaration(body(".fb-app-viewport[data-settings-open] .fb-nav-slot"), "position"))
      .toBe("relative");
    const scrim = body(".fb-app-viewport[data-settings-open] .fb-nav-slot::before");
    expect(declaration(scrim, "position")).toBe("absolute");
    expect(declaration(scrim, "z-index")).toBe("0");
    expect(declaration(scrim, "pointer-events")).toBe("none");
    expect(declaration(scrim, "background"))
      .toBe("color-mix(in srgb, var(--scrim) 62%, transparent)");
    // The painted capsule dims with the band; a bright track would read as a
    // lit plate on the scrim, which is what this dim exists to prevent.
    expect(
      declaration(body(".fb-app-viewport[data-settings-open] .fb-nav-pill"), "background"),
    ).toBe("color-mix(in srgb, var(--scrim) 62%, var(--fb-surface-container))");
    // The band reaches through the viewport's safe-area padding.
    expect(declaration(scrim, "inset"))
      .toContain("calc(-1 * var(--safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)))");
    // Controls stay above the scrim and readable on the dimmed composite.
    expect(declaration(body(".fb-app-viewport[data-settings-open] .fb-nav-row"), "z-index"))
      .toBe("1");
    expect(
      declaration(
        body(".fb-app-viewport[data-settings-open] .fb-nav-slot .fb-nav-link:not(.fb-nav-link-active)"),
        "color",
      ),
    ).toBe("var(--fb-on-surface)");
  });
});

/**
 * Phone bar disclosure paint. A jsdom test can find all six links while the
 * panel is blank in Chrome, so the resting visibility is pinned here as a CSS
 * state: the open selector is the settled value, and the closed selector keeps
 * its paint for the exit by delaying `visibility` instead of cutting it.
 */
describe("bottom bar disclosure paint", () => {
  it("keeps the closed panel mounted but hidden until the exit paints", () => {
    const panel = body(".fb-nav-panel");
    expect(declaration(panel, "visibility")).toBe("hidden");
    expect(declaration(panel, "opacity")).toBe("0");
    expect(declaration(panel, "transform")).toBe("translateY(10px)");
    expect(panel).toContain("visibility 0s linear 220ms");
  });

  it("settles the open panel and all six cells from the open state", () => {
    const open = body('.fb-nav-panel[data-open="true"]');
    expect(declaration(open, "opacity")).toBe("1");
    expect(declaration(open, "visibility")).toBe("visible");
    expect(open).toContain("visibility 0s linear 0s");

    const cells = body('.fb-nav-panel[data-open="true"] .fb-nav-panel-cell');
    expect(declaration(cells, "opacity")).toBe("1");
    expect(declaration(cells, "transition-delay"))
      .toBe("calc(40ms + var(--i, 0) * 16ms)");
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
