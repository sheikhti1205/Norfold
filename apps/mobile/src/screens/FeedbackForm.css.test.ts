// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The feedback screen's geometry is a product contract, not a style
 * preference: the rating is the chat filter's 48px track with a 40px pill
 * inset 4px, and every kind is a 14px card at a 48px+ target. jsdom has no
 * layout, so these read the declarations that own it. Rendered confirmation
 * in a phone and a wide settings window stays a deployed-browser check.
 */
const css = readFileSync(new URL("./FeedbackForm.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  if (!match) throw new Error(`missing ${selector}`);
  return match[1]!;
}

describe("feedback screen contract", () => {
  it("keeps the rating a 48px track with a 40px pill inset 4px", () => {
    const track = rule(".fb-feedback-rating-track");
    expect(track).toContain("height: 48px;");
    expect(track).toContain("border-radius: 999px;");
    expect(track).toContain("background: var(--fb-surface-container-high);");

    const pill = rule(".fb-feedback-rating-pill");
    expect(pill).toContain("position: absolute;");
    expect(pill).toContain("top: 4px;");
    expect(pill).toContain("left: 4px;");
    expect(pill).toContain("height: 40px;");
    expect(pill).toContain("width: calc((100% - 8px) / 5);");
    expect(pill).toContain("border-radius: 999px;");
    expect(pill).toContain("background: var(--fb-surface);");
  });

  it("moves the pill with the product's 260ms curve", () => {
    expect(rule(".fb-feedback-rating-pill")).toContain(
      "left 260ms cubic-bezier(.2, .9, .25, 1.05)",
    );
    expect(rule(".fb-feedback-rating-pill")).toContain(
      "width 260ms cubic-bezier(.2, .9, .25, 1.05)",
    );
    for (const score of [1, 2, 3, 4, 5]) {
      const mapped = rule(`.fb-feedback-rating-track[data-selected="${score}"] .fb-feedback-rating-pill`);
      expect(mapped).toContain("left:");
    }
  });

  it("makes a chosen kind a 14px filled card with a primary inset ring", () => {
    const card = rule(".fb-feedback-category");
    expect(card).toContain("min-height: 56px;");
    expect(card).toContain("border-radius: 14px;");
    expect(card).toContain("background 160ms ease");

    const chosen = rule('.fb-feedback-category[data-checked="true"]');
    expect(chosen).toContain("background: var(--fb-surface-container);");
    expect(chosen).toContain("box-shadow: inset 0 0 0 1px var(--fb-primary);");
  });

  it("uses the shared composer shell and keeps the action in its footer", () => {
    expect(rule(".fb-feedback-composer.fb-composer-shell")).toContain(
      "background: var(--fb-surface-container-low);",
    );
    expect(rule(".fb-feedback-composer-footer")).toContain("border-top:");
    expect(rule(".fb-feedback-message")).toContain("min-height: 132px;");
  });

  it("lifts the pill above the track on dark and AMOLED", () => {
    const dark = rule(":root.dark .fb-feedback-rating-pill");
    expect(dark).toContain("color-mix(in srgb, var(--fb-on-surface) 12%, var(--fb-surface-container-high))");
    expect(dark).toContain("box-shadow: var(--shadow-sm);");
  });

  it("never hardcodes a colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
  });

  it("honours reduced motion", () => {
    expect(css).toContain("@media (prefers-reduced-motion: reduce)");
    expect(css).toContain("html.fb-reduce-motion .fb-feedback-rating-pill");
    expect(css).toContain("transition: none;");
  });
});
