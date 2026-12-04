// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract for the chat list's filter and its conversation rows.
 *
 * The filter is the approved demo's one-line segmented row: a 48px track with
 * no rim of its own, a 40px thumb painted on a pseudo-element inset 4px inside
 * the pressed option, `--fb-surface` on `--fb-surface-container-high` (lifted by
 * the foreground tone in dark and AMOLED), and the icon-only 48px form in the
 * narrow desktop pane. Rows are full-bleed list lines, not inset cards: no
 * margin, no corner radius, and one hairline between neighbours only.
 *
 * These assertions read the shipped declarations in `Messaging.css`. The
 * rendered widths at 390, 320 and the 260px pane remain a deployed-browser
 * check and are not claimed here.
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
  it("is a 48px track that carries no rim of its own", () => {
    const track = body(".fb-chat-filter-track");
    expect(declaration(track, "height")).toBe("48px");
    expect(declaration(track, "padding")).toBe("0");
    expect(declaration(track, "background")).toBe("var(--fb-surface-container-high)");
    expect(declaration(track, "box-sizing")).toBe("border-box");
  });

  it("paints the pressed option's thumb as a 4px-inset pseudo-element on the surface", () => {
    const thumb = body('.fb-chat-filter-item[aria-pressed="true"]::before');
    expect(declaration(thumb, "content")).toBe('""');
    expect(declaration(thumb, "position")).toBe("absolute");
    expect(declaration(thumb, "inset")).toBe("4px");
    expect(declaration(thumb, "background")).toBe("var(--fb-surface)");
    expect(declaration(thumb, "z-index")).toBe("0");
    // The pseudo-element is positioned against the item itself.
    expect(declaration(body(".fb-chat-filter-item"), "position")).toBe("relative");
  });

  it("lifts the thumb by the foreground tone in dark and AMOLED", () => {
    const dark = body(':root.dark .fb-chat-filter-item[aria-pressed="true"]::before');
    expect(declaration(dark, "background")).toBe(
      "color-mix(in srgb, var(--fb-on-surface) 12%, var(--fb-surface-container-high))",
    );
    expect(declaration(dark, "box-shadow")).toBe(
      "0 1px 2px rgb(0 0 0 / .45), 0 2px 10px rgb(0 0 0 / .3)",
    );
  });

  it("keeps the icon and the label above the thumb", () => {
    const icon = body(".fb-chat-filter-icon");
    const label = body(".fb-chat-filter-label");
    expect(declaration(icon, "position")).toBe("relative");
    expect(declaration(icon, "z-index")).toBe("1");
    expect(declaration(label, "position")).toBe("relative");
    expect(declaration(label, "z-index")).toBe("1");
  });

  it("keeps the 48px target and paints no background on the item itself", () => {
    const item = body(".fb-chat-filter-item");
    expect(declaration(item, "min-height")).toBe("48px");
    expect(declaration(item, "background")).toBe("transparent");
    // The pressed thumb is the pseudo-element above, so the item adds no fill.
    expect(declaration(body('.fb-chat-filter-item[aria-pressed="true"]'), "background")).toBeNull();
  });

  it("keeps the icon-only form in the narrow desktop pane", () => {
    const compact = blockAt("@container (max-width: 300px)");
    expect(declaration(compact, "padding")).toBe(".25rem");
    expect(compact).toContain(".fb-chat-filter-item { min-width:0; }");
    expect(compact).toContain(
      '.fb-chat-filter-item[aria-pressed="true"] { flex:0 0 48px; width:48px; padding:0; }',
    );
    expect(compact).toContain(".fb-chat-filter-label { display:none; }");
  });
});

describe("conversation rows", () => {
  it("is a full-bleed line with no card margin or corner radius", () => {
    const row = body(".fb-chat-row");
    expect(declaration(row, "margin")).toBeNull();
    expect(declaration(row, "border-radius")).toBeNull();
    expect(declaration(row, "padding")).toBe(".7rem .75rem");
    expect(declaration(row, "min-height")).toBe("68px");
  });

  it("separates neighbours with one hairline and none at the list's edges", () => {
    expect(declaration(body(".fb-chat-list li + li > .fb-chat-row"), "border-top")).toBe(
      "1px solid var(--fb-outline-variant)",
    );
    // The row itself carries no edge line of its own, so the first and last
    // row cannot paint one.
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
