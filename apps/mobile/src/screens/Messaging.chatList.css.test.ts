// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract for the chat list's filter and its conversation rows.
 *
 * The filter is the approved demo's measured segmented row: a 48px track with
 * no rim of its own, one absolutely positioned 40px pill at `top:4px` that
 * slides between four tabs, `--fb-surface` on `--fb-surface-container-high`
 * (lifted by the foreground tone in dark), every label kept in the DOM but
 * collapsed to zero width except the selected one, and the demo's own
 * 260/160/140/180 ms transitions. The component measures the container and
 * writes the widths; these assertions read the shipped declarations only.
 *
 * Rows are inset chips: the list's own track carries the inset and the gap, a
 * row has no margin and keeps the shared squircle radius, and neighbours are
 * separated by space rather than a full-bleed hairline.
 */
const css = readFileSync(new URL("./Messaging.css", import.meta.url), "utf8");

/** The declarations of the first rule whose prelude is exactly `selector`. */
function body(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start).split("}")[0]!;
}

/** The inside of the first block whose prelude contains `prelude`, braces balanced. */
function blockAt(prelude: string): string {
  const start = css.indexOf(prelude);
  expect(start, prelude).toBeGreaterThanOrEqual(0);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`unbalanced block: ${prelude}`);
}

function declaration(source: string, property: string): string | null {
  return new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`).exec(source)?.[1]?.trim() ?? null;
}

describe("chat list filter", () => {
  it("is a 48px measured track that carries no rim of its own", () => {
    const track = body(".fb-chat-filter-track");
    expect(declaration(track, "height")).toBe("48px");
    expect(declaration(track, "padding")).toBe("0");
    expect(declaration(track, "background")).toBe("var(--fb-surface-container-high)");
    expect(declaration(track, "box-sizing")).toBe("border-box");
    expect(declaration(track, "position")).toBe("relative");
    expect(declaration(track, "transition")).toBe("width 260ms cubic-bezier(.2,.9,.25,1.05)");
  });

  it("keeps the demo's host gutters and compact inset", () => {
    expect(declaration(body(".fb-chat-filter-host"), "padding")).toBe(".25rem .75rem");
    expect(declaration(body(".fb-chat-filter-host.compact"), "padding")).toBe(".25rem");
  });

  it("paints one absolutely positioned pill on the surface", () => {
    const pill = body(".fb-chat-filter-pill");
    expect(declaration(pill, "position")).toBe("absolute");
    expect(declaration(pill, "top")).toBe("4px");
    expect(declaration(pill, "left")).toBe("4px");
    expect(declaration(pill, "height")).toBe("40px");
    expect(declaration(pill, "background")).toBe("var(--fb-surface)");
    expect(declaration(pill, "box-shadow")).toBe("var(--shadow-sm)");
    expect(declaration(pill, "z-index")).toBe("0");
    expect(declaration(pill, "transition")).toBe(
      "left 260ms cubic-bezier(.2,.9,.25,1.05), width 260ms cubic-bezier(.2,.9,.25,1.05)",
    );
  });

  it("lifts the pill by the foreground tone in dark and AMOLED", () => {
    const dark = body(":root.dark .fb-chat-filter-pill");
    expect(declaration(dark, "background")).toBe(
      "color-mix(in srgb, var(--fb-on-surface) 12%, var(--fb-surface-container-high))",
    );
    expect(declaration(dark, "box-shadow")).toBe(
      "0 1px 2px rgb(0 0 0 / .45), 0 2px 10px rgb(0 0 0 / .3)",
    );
  });

  it("replaces the pressed pseudo-element and the container query with the pill", () => {
    expect(css).not.toContain('.fb-chat-filter-item[aria-pressed="true"]::before');
    expect(css).not.toContain("@container (max-width: 300px)");
    // The item itself adds no fill: the pill is the only painted background.
    expect(declaration(body('.fb-chat-filter-item[aria-pressed="true"]'), "background")).toBeNull();
    expect(css).toContain(".fb-chat-filter-track.instant, .fb-chat-filter-track.instant * { transition:none !important; }");
  });

  it("animates tab width and colour and keeps every label mounted", () => {
    const item = body(".fb-chat-filter-item");
    expect(declaration(item, "position")).toBe("relative");
    expect(declaration(item, "flex")).toBe("0 0 auto");
    expect(declaration(item, "transition")).toBe("width 260ms cubic-bezier(.2,.9,.25,1.05), color 160ms");
    const label = body(".fb-chat-filter-label");
    expect(declaration(label, "max-width")).toBe("0");
    expect(declaration(label, "opacity")).toBe("0");
    expect(declaration(label, "transition")).toBe("max-width 260ms cubic-bezier(.2,.9,.25,1.05), opacity 140ms");
    const active = body('.fb-chat-filter-item[aria-pressed="true"] .fb-chat-filter-label');
    expect(declaration(active, "max-width")).toBe("150px");
    expect(declaration(active, "opacity")).toBe("1");
    // Without a measurement the tabs still share the row.
    expect(declaration(body(".fb-chat-filter-track:not(.measured) .fb-chat-filter-item"), "flex")).toBe("1 1 0");
  });

  it("uses the demo's 20/18px icon, 6px gap and 14px active padding", () => {
    const icon = body(".fb-chat-filter-icon svg");
    expect(declaration(icon, "width")).toBe("20px");
    expect(declaration(icon, "height")).toBe("20px");
    expect(declaration(icon, "transition")).toBe("width 180ms, height 180ms");
    const activeIcon = body('.fb-chat-filter-item[aria-pressed="true"] .fb-chat-filter-icon svg');
    expect(declaration(activeIcon, "width")).toBe("18px");
    expect(declaration(activeIcon, "height")).toBe("18px");
    expect(declaration(body('.fb-chat-filter-item[aria-pressed="true"] .fb-chat-filter-icon'), "margin-right")).toBe("6px");
    expect(declaration(body('.fb-chat-filter-item[aria-pressed="true"]'), "padding")).toBe("0 14px");
  });

  it("shows the selected word and hides the selected icon when compact", () => {
    expect(declaration(
      body('.fb-chat-filter-track.compact .fb-chat-filter-item[aria-pressed="true"] .fb-chat-filter-icon'),
      "display",
    )).toBe("none");
    expect(declaration(
      body('.fb-chat-filter-track.compact .fb-chat-filter-item[aria-pressed="true"]'),
      "padding",
    )).toBe("0 10px");
  });

  it("drops to the icons-only form with a 48px active target", () => {
    expect(declaration(
      body(".fb-chat-filter-track.icons .fb-chat-filter-item .fb-chat-filter-label"),
      "display",
    )).toBe("none");
    expect(declaration(
      body('.fb-chat-filter-track.icons .fb-chat-filter-item[aria-pressed="true"]'),
      "padding",
    )).toBe("0");
    expect(declaration(
      body('.fb-chat-filter-track.icons .fb-chat-filter-item[aria-pressed="true"] .fb-chat-filter-icon'),
      "display",
    )).toBe("grid");
  });

  it("paints the Requests badge as the demo's 18px chip", () => {
    const badge = body(".fb-chat-filter-item .fb-chat-count");
    expect(declaration(badge, "min-width")).toBe("18px");
    expect(declaration(badge, "height")).toBe("18px");
    expect(declaration(badge, "border-radius")).toBe("999px");
    expect(declaration(badge, "background")).toBe("var(--fb-primary)");
    expect(declaration(badge, "margin-left")).toBe("4px");
  });

  it("collapses every transition for reduced motion, OS or override", () => {
    const os = blockAt("@media (prefers-reduced-motion: reduce)");
    expect(os).toContain(".fb-chat-filter-pill");
    expect(os).toContain(".fb-chat-filter-label");
    expect(os).toContain("transition:none;");
    // `blockAt` returns only the braces' contents, so the override's selector
    // list (which lives in the prelude) is outside it. Pin the selectors on the
    // file and the body by slicing the rule up to its closing brace.
    expect(css).toContain("html.fb-reduce-motion .fb-chat-filter-pill");
    expect(css).toContain("html.fb-reduce-motion .fb-chat-filter-label");
    const overrideStart = css.indexOf("html.fb-reduce-motion");
    expect(css.slice(overrideStart, css.indexOf("}", overrideStart))).toContain("transition:none;");
  });
});

describe("conversation rows", () => {
  it("is a chip with no margin of its own, shaped by the shared token", () => {
    const row = body(".fb-chat-row");
    // The inset belongs to the list's track, not to each row, so the stretched
    // link still covers the full rounded chip.
    expect(declaration(row, "margin")).toBeNull();
    expect(declaration(row, "border-radius")).toBe("var(--fb-shape-md)");
    expect(declaration(row, "padding")).toBe(".7rem .75rem");
    expect(declaration(row, "min-height")).toBe("68px");
  });

  it("insets the row track and separates neighbours with space, not a hairline", () => {
    const track = body(".fb-chat-list > ul");
    expect(declaration(track, "display")).toBe("flex");
    expect(declaration(track, "flex-direction")).toBe("column");
    expect(declaration(track, "gap")).toBe("2px");
    expect(declaration(track, "padding")).toBe(".15rem .375rem .5rem");
    // No row paints an edge line of its own and no neighbour rule reintroduces
    // one: the 2px gap is the only separation.
    expect(css).not.toContain(".fb-chat-list li + li > .fb-chat-row");
    expect(declaration(body(".fb-chat-row"), "border-top")).toBeNull();
    expect(declaration(body(".fb-chat-row"), "border-bottom")).toBeNull();
  });

  it("adds no literal colour to the filter or the row", () => {
    const region = css.slice(
      css.indexOf(".fb-chat-filter-host"),
      css.indexOf(".fb-chat-row-avatar"),
    );
    expect(region).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });
});
