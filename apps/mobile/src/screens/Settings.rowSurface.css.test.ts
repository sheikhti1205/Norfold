// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static contract for the settings navigator row's painted surface.
 *
 * A settings row is a full-bleed list line: it stays flush with the group's
 * separator hairlines, and the one rounded surface it paints on hover, focus
 * and selection is 14px. Only colour and the selected ring animate, at the
 * app's 160ms ease; the radius never animates, so a row cannot wobble as its
 * state changes. Both reduced-motion switches collapse that transition.
 */
const sharedCss = readFileSync(
  new URL("../components/settings/settings.css", import.meta.url),
  "utf8",
);
const rootCss = readFileSync(new URL("./Settings.css", import.meta.url), "utf8");

/** The declarations of the first rule whose prelude is exactly `selector`. */
function body(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return css.slice(start).split("}")[0]!;
}

/** The inside of the first block whose prelude contains `prelude`, braces balanced. */
function blockAt(css: string, prelude: string): string {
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

describe("settings navigator row surface", () => {
  it("gives the base row the shared squircle geometry", () => {
    expect(declaration(body(sharedCss, ".fb-settings-row"), "border-radius")).toBe("var(--fb-shape-md)");
  });

  it("fades hover and selection at 160ms without animating the radius", () => {
    const row = body(sharedCss, ".fb-settings-row");
    expect(declaration(row, "transition")).toBe(
      "background-color 160ms cubic-bezier(.2, 0, 0, 1), box-shadow 160ms cubic-bezier(.2, 0, 0, 1)",
    );
    // Radius and transform stay out, so a row never wobbles or scales on state.
    expect(declaration(row, "transition")).not.toMatch(/border-radius|transform/);
  });

  it("keeps hover and focus-visible at the same shared radius", () => {
    expect(
      declaration(
        body(sharedCss, "a.fb-settings-row:hover, button.fb-settings-row:hover:not(:disabled)"),
        "border-radius",
      ),
    ).toBe("var(--fb-shape-md)");
    expect(
      declaration(
        body(sharedCss, "a.fb-settings-row:focus-visible, button.fb-settings-row:focus-visible"),
        "border-radius",
      ),
    ).toBe("var(--fb-shape-md)");
  });

  it("paints the selected row on the container surface with an inset ring", () => {
    const selected = body(rootCss, '.fb-settings-root .fb-settings-row[aria-current="page"]');
    expect(declaration(selected, "background")).toBe("var(--fb-surface-container)");
    expect(declaration(selected, "border-radius")).toBe("var(--fb-shape-md)");
    expect(declaration(selected, "box-shadow")).toBe("inset 0 0 0 1px var(--fb-outline-variant)");
  });

  it("does not let the resting first/last resets flatten a painted row", () => {
    // Both the shared primitive and the root override scope their corner resets
    // to rows that are not hovered, focused or current.
    for (const css of [sharedCss, rootCss]) {
      expect(css).toContain(':not(:hover):not(:focus-visible):not([aria-current="page"])');
    }
  });

  it("collapses the row transition for reduced motion, OS or override", () => {
    const os = blockAt(sharedCss, "@media (prefers-reduced-motion: reduce)");
    expect(os).toContain(".fb-settings-row { transition: none; }");
    const overrideStart = sharedCss.indexOf("html.fb-reduce-motion .fb-settings-row");
    expect(overrideStart).toBeGreaterThanOrEqual(0);
    expect(
      sharedCss.slice(overrideStart, sharedCss.indexOf("}", overrideStart)),
    ).toContain("transition: none;");
  });
});
