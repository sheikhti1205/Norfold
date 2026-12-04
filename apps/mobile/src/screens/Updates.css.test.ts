// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The version history sits inside the settings surface, so its disclosure row
 * is a product contract: the settings list's one 14px rounded geometry for
 * rest, hover, focus and open; its own tokens for each state; and no motion
 * when the user asked for none. jsdom has no layout, so these read the
 * declarations that own it. Rendered confirmation in a real settings window
 * stays a deployed-browser check.
 */
const css = readFileSync(new URL("./Updates.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing ${selector}`);
  return match[1]!;
}

/** Each `prefers-reduced-motion` block body, braces not included. */
function reducedMotionBlocks(): string[] {
  return [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([^}]*)\}/g)].map(
    (match) => match[1]!,
  );
}

describe("updates version-history row contract", () => {
  it("gives the summary the settings row's rounded hover surface", () => {
    const summary = rule(".fb-update-version > summary");
    expect(summary).toContain("border-radius: 14px;");
    expect(summary).toContain("transition: background-color 160ms cubic-bezier(.2, 0, 0, 1);");
    // The row keeps its own padding so the radius never clips the copy.
    expect(summary).toContain("padding: 0.75rem 0.25rem;");
  });

  it("paints hover with the settings list's low surface", () => {
    expect(rule(".fb-update-version > summary:hover")).toContain(
      "background: var(--fb-surface-container-low);",
    );
  });

  it("paints the open state as selected, not merely hovered", () => {
    const open = rule(".fb-update-version[open] > summary");
    expect(open).toContain("background: var(--fb-surface-container);");
    expect(open).toContain("box-shadow: inset 0 0 0 1px var(--fb-outline-variant);");
    expect(open).not.toContain("!important");
  });

  it("keeps hover and focus the same shape", () => {
    const focus = rule(".fb-update-version > summary:focus-visible");
    expect(focus).toContain("outline: 2px solid var(--fb-focus);");
    expect(focus).toContain("border-radius: 14px;");
  });

  it("turns the chevron on the row's own curve", () => {
    expect(rule(".fb-update-chevron")).toContain(
      "transition: transform 160ms cubic-bezier(.2, 0, 0, 1);",
    );
  });

  it("zeroes the row transition under reduced motion", () => {
    const guarded = reducedMotionBlocks().some((block) =>
      /\.fb-update-version > summary\s*\{[^}]*transition:\s*none;/.test(block),
    );
    expect(guarded).toBe(true);
  });

  it("never hardcodes a colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
  });
});
