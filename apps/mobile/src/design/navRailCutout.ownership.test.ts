// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static ownership contract for the horizontal cutout beside the side rail.
 *
 * Measured on the retail phone (1080x2400 @440, landscape-primary, 872x392 CSS
 * viewport): `env(safe-area-inset-left)` is 44px and the camera pill sits on
 * the physical left edge, vertically centred. The rail column was flush to that
 * edge with 6px of padding, so every 48px row started at x=10 and the middle
 * band (Insights worst of all) sat under the pill.
 *
 * Only a surface is safe beneath an unknown camera shape, never text, an icon
 * or an image. So the rail keeps its surface flush to the physical edge and
 * grows by the inset, while its content column is pushed inward by the same
 * amount:
 *
 * - one `--fb-rail-cutout: env(safe-area-inset-left, 0px)` declaration feeds
 *   every rail width, so a single centre punch-hole (0), a left or right corner
 *   hole and a landscape double camera each resolve on their own device;
 * - the collapsed, hover/focus, pinned and stored `--fb-rail-w` widths all add
 *   the same term; because both widths carry it, it cancels out of the negative
 *   `margin-inline-end` difference, so that margin stays the plain
 *   expanded-vs-collapsed value and `<main>` never reflows;
 * - `.fb-app-viewport` pads the physical RIGHT edge instead, which is the
 *   mirrored landscape: that band is under the right-hand pill, not beside the
 *   page. The left inset is never padded there, or the cutout would double.
 *
 * Declarations only: rendered geometry (hit boxes starting at x >= inset) stays
 * a deployed-device acceptance item.
 *
 * The same stylesheet owns the column's frame: the anchor closes with the 20px
 * corner main uses, and it takes main's 8px foot as an outer margin instead of
 * an inner padding, so the rail's card and the chat card end on one line under
 * a single 8px band (owner 2026-12-02).
 */
const navCss = readFileSync(new URL("../components/Shell.nav.css", import.meta.url), "utf8");
const indexCss = readFileSync(new URL("../index.css", import.meta.url), "utf8");

/** Comments removed, so a prose mention of 44px can never satisfy a rule check. */
const nav = navCss.replace(/\/\*[\s\S]*?\*\//g, " ");
const index = indexCss.replace(/\/\*[\s\S]*?\*\//g, " ");

const CUTOUT = "var(--fb-rail-cutout)";

/** One rule body by an exact selector prefix (single-rule arms only). */
function arm(css: string, pattern: RegExp) {
  return pattern.exec(css)?.[1] ?? "";
}

const declaredCutout = arm(nav, /(?:^|\n)\.fb-nav-rail,\s*\.fb-rail-anchor,\s*\.fb-app-viewport \{([^}]*)\}/);
const baseRail = arm(nav, /(?:^|\n)\.fb-nav-rail \{([^}]*)\}/);
const anchorCollapsed = arm(nav, /\.fb-rail-anchor:has\(> \.fb-nav-rail\) \{([^}]*)\}/);
const anchorPinned = arm(nav, /\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="true"\]\) \{([^}]*)\}/);
const anchorHover = arm(
  nav,
  /\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\]\[data-hover-expanded="true"\]\),\s*\.fb-rail-anchor:has\(> \.fb-nav-rail\[data-pinned="false"\] :focus-visible\) \{([^}]*)\}/,
);
const railHover = arm(
  nav,
  /(?:^|\n)\.fb-nav-rail\[data-pinned="false"\]:is\(\[data-hover-expanded="true"\], :has\(:focus-visible\)\) \{([^}]*)\}/,
);
const railPinned = arm(nav, /(?:^|\n)\.fb-nav-rail\[data-pinned="true"\] \{([^}]*)\}/);
const drawerRail = arm(nav, /\.fb-nav-drawer-panel > \.fb-nav-rail \{([^}]*)\}/);
const viewport = arm(index, /(?:^|\n)\.fb-app-viewport \{([^}]*)\}/);
const mainCard = arm(nav, /\.fb-app-viewport:has\(\.fb-rail-anchor > \.fb-nav-rail\) > main \{([^}]*)\}/);
const wideCancel = arm(nav, /@media \(min-width: 900px\) \{[\s\S]*?margin-inline-end: ([^;]*);/);

describe("side rail and the horizontal cutout", () => {
  it("declares the physical left inset once, from env(), with a 0px fallback", () => {
    expect(declaredCutout).toContain("--fb-rail-cutout: env(safe-area-inset-left, 0px);");
    // One declaration: every width below reads the same value, so the rail can
    // never grow by one inset and move its content by another.
    expect(nav.match(/--fb-rail-cutout:/g)).toHaveLength(1);
    // The rail consumes it through the variable and never repeats env() in a
    // width rule, so the value cannot drift between the two sides.
    for (const body of [baseRail, anchorCollapsed, anchorPinned, anchorHover, railHover, railPinned, drawerRail]) {
      expect(body).toContain(CUTOUT);
      expect(body).not.toContain("env(safe-area-inset-left");
    }
  });

  it("keeps the rail's surface flush and moves only its content column", () => {
    // The surface stays at x=0 and simply gets wider, so the band behind the
    // camera is the rail's own paint, not a blank strip.
    expect(baseRail).toMatch(/width: calc\(var\(--fb-rail-collapsed\) \+ var\(--fb-rail-cutout\)\)/);
    expect(baseRail).not.toMatch(/margin-inline-start|inset-inline-start/);
    // Only the content column moves: block padding and the inline-end padding
    // are untouched, so the 44px hit box and the icon axis are preserved.
    expect(baseRail).toContain("padding: 8px 6px;");
    expect(baseRail).toMatch(/padding-inline-start: calc\(6px \+ var\(--fb-rail-cutout\)\)/);
  });

  it("adds the same cutout to every width the column and the rail take", () => {
    expect(anchorCollapsed).toMatch(/width: calc\(var\(--fb-rail-collapsed\) \+ var\(--fb-rail-cutout\)\)/);
    expect(anchorPinned).toMatch(/width: calc\(var\(--fb-rail-w, 192px\) \+ var\(--fb-rail-cutout\)\)/);
    expect(anchorHover).toMatch(/width: calc\(var\(--fb-rail-expanded\) \+ var\(--fb-rail-cutout\)\)/);
    expect(railHover).toMatch(/width: calc\(var\(--fb-rail-expanded\) \+ var\(--fb-rail-cutout\)\)/);
    // The stored pinned width reaches the rail itself too, and its 10px gutter
    // moves inward with the content.
    expect(railPinned).toMatch(/width: calc\(var\(--fb-rail-w, 192px\) \+ var\(--fb-rail-cutout\)\)/);
    expect(railPinned).toMatch(/padding-inline-start: calc\(10px \+ var\(--fb-rail-cutout\)\)/);
    // The drawer is the same rail on a narrow viewport: its content column
    // clears the cutout while the panel surface covers the edge.
    expect(drawerRail).toMatch(/padding-inline-start: calc\(10px \+ var\(--fb-rail-cutout\)\)/);
  });

  it("keeps both hover cancellations exact and free of the cutout term", () => {
    // The cutout cancels out of the difference (both widths carry it), so the
    // margin stays the plain rest-to-expanded difference and <main> cannot
    // reflow when the overlay opens on a cutout device.
    for (const [name, body] of [
      ["anchor", anchorHover],
      ["rail", railHover],
    ] as const) {
      const margin = /margin-inline-end: ([^;]*);/.exec(body)?.[1] ?? "";
      expect(margin, name).toBe("calc(var(--fb-rail-collapsed) - var(--fb-rail-expanded))");
      expect(margin, name).not.toContain("--fb-rail-cutout");
    }
    // No separate 900px band arm remains: the plain difference is the only
    // hover cancellation, and nothing is reserved beside the column.
    expect(wideCancel).toBe("");
    expect(nav).not.toMatch(/@media \(min-width: 900px\)/);
    expect(nav).not.toMatch(/margin-inline-end:\s*5rem/);
    expect(nav).not.toMatch(/5rem \+ var\(--fb-rail/);
  });

  it("pads the viewport's physical right edge only", () => {
    expect(viewport).toContain("padding-right: env(safe-area-inset-right, 0px);");
    // The rail absorbs the left side; padding it here as well would double it.
    expect(viewport).not.toMatch(/padding-left|safe-area-inset-left/);
    // The top inset still belongs to the route edge, never to this box.
    expect(viewport).not.toMatch(/padding-top|safe-area-inset-top/);
  });

  it("bakes no device number into any of these rules", () => {
    const rules = [
      declaredCutout,
      baseRail,
      anchorCollapsed,
      anchorPinned,
      anchorHover,
      railHover,
      railPinned,
      drawerRail,
      viewport,
    ].filter(Boolean);
    expect(rules).toHaveLength(9);
    for (const body of rules) {
      // The measured phone's 44 / 43 / 119 must never be hard-coded: a centre
      // punch-hole, a corner hole and a double camera all resolve differently.
      expect(body).not.toMatch(/\b(?:44|43|119)px\b/);
    }
    // Every env() that is used keeps a 0px fallback, so a device with no cutout
    // resolves the contract to zero.
    for (const match of nav.matchAll(/env\(safe-area-inset-left([^)]*)\)/g)) {
      expect(match[1], match[0]).toMatch(/,\s*0px/);
    }
    for (const match of index.matchAll(/env\(safe-area-inset-right([^)]*)\)/g)) {
      expect(match[1], match[0]).toMatch(/,\s*0px/);
    }
  });

  it("closes the rail column with main's corner and one shared foot", () => {
    // Both columns are the same construction: a 20px frame around a 20px
    // surface. Read main's value out of this stylesheet instead of pinning the
    // number on both sides, so the two can never drift apart.
    const mainRadius = /border-radius: ([^;]+);/.exec(mainCard)?.[1] ?? "";
    const anchorRadius = /border-radius: ([^;]+);/.exec(anchorCollapsed)?.[1] ?? "";
    expect(mainRadius).not.toBe("");
    expect(anchorRadius).not.toBe("");
    expect(anchorRadius).toBe(mainRadius);

    // The foot is main's, not a second inner gutter: the column takes the same
    // margin and subtracts it from an explicit height, so both frames stop on
    // one line and the band under them is a single strip of the page.
    const mainFoot = /margin-block-end: ([^;]+);/.exec(mainCard)?.[1] ?? "";
    expect(mainFoot).toMatch(/^\d+px$/);
    const anchorFoot = /margin-block-end: ([^;]+);/.exec(anchorCollapsed)?.[1] ?? "";
    expect(anchorFoot).toBe(mainFoot);
    expect(anchorCollapsed).toContain(`height: calc(100% - ${mainFoot})`);

    // No second 8px stacked at the foot: the padding shorthand keeps a single
    // inline value, and the only block-end inset in the rule is that margin.
    const footFree = anchorCollapsed
      .replace(/height: [^;]*;/g, "")
      .replace(/margin-block-end: [^;]*;/g, "");
    const padding = /(?:^|[;\s])padding: ([^;]+);/.exec(anchorCollapsed)?.[1] ?? "";
    expect(padding.trim().split(/\s+/)).toHaveLength(2);
    expect(footFree).not.toContain("padding-block-end");
    expect(footFree).not.toContain(mainFoot);
  });
});
