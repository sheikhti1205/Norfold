// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract for the bottom bar's paint and the compact settings band.
 *
 * The bar is the navigation, not a second surface above the page: it paints no
 * plate, border or shadow. The selected destination keeps its own filled
 * highlight. While the compact settings window is open the bar stays live, so
 * the scrim must continue across its in-flow band instead of stopping at
 * `<main>` and leaving a bright strip under the card. Rendered proof at a phone
 * width remains a deployed-device check and is not claimed here.
 */
const css = readFileSync(new URL("./Shell.nav.css", import.meta.url), "utf8");

function body(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start).split("}")[0]!;
}

function declaration(source: string, property: string): string | null {
  return new RegExp(`(?:^|[;\\s])${property}\\s*:\\s*([^;]+);`).exec(source)?.[1]?.trim() ?? null;
}

describe("bottom bar surface", () => {
  it("paints no surface, border or shadow behind the navigation", () => {
    const pill = body(".fb-nav-pill");
    expect(declaration(pill, "background")).toBe("transparent");
    expect(declaration(pill, "border")).toBe("0");
    expect(declaration(pill, "box-shadow")).toBe("none");
    expect(pill).not.toContain("--fb-surface-container-low");
  });

  it("keeps the selected destination's own highlight", () => {
    const active = body(".fb-nav-active-bg");
    expect(declaration(active, "position")).toBe("absolute");
    expect(declaration(active, "box-shadow")).toBe("var(--shadow-sm)");
    // The highlight is the filled row, so the transparent plate cannot make
    // the current destination disappear.
    expect(body(".fb-nav-link-active")).toContain("font-weight: 600;");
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
