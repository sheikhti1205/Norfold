// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Generic link card geometry. These are CSS-declaration assertions, so they live
 * in a node-environment file: the jsdom suite above covers the DOM shape, this
 * one pins the bounded box, the tall Pinterest tile and the chip affordance.
 */
type CssRule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./GenericLinkPreview.css", import.meta.url), "utf8");

function cssRules(source: string): CssRule[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  const rules: CssRule[] = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selectorText = "", body = ""] = match;
    rules.push({
      selectors: selectorText.split(",").map((selector) => selector.replace(/\s+/g, " ").trim()),
      body,
    });
  }
  return rules;
}

function bodies(selector: string): string {
  return cssRules(css).filter((rule) => rule.selectors.includes(selector)).map((rule) => rule.body).join("\n");
}

describe("GenericLinkPreview geometry", () => {
  it("paints no outer surface and sizes to its content", () => {
    const wrapper = bodies(".fb-linkp");
    expect(wrapper).toContain("width: max-content");
    expect(wrapper).toContain("max-width: min(420px, 100%)");
    expect(wrapper).not.toContain("background");
    expect(wrapper).not.toContain("border");
  });

  it("bounds the ordinary card and keeps the 64px thumb", () => {
    expect(bodies(".fb-linkp-card")).toContain("max-height: 120px");
    const thumb = bodies(".fb-linkp-thumb");
    expect(thumb).toContain("width: 64px");
    expect(thumb).toContain("height: 64px");
    expect(thumb).toContain("margin-inline-end: 10px");
  });

  it("makes Pinterest a tall 2:3 tile inside the 280px picture cap", () => {
    const pin = bodies(".fb-linkp-pin");
    expect(pin).toContain("width: 186px");
    expect(pin).toContain("max-height: 400px");
    const image = bodies(".fb-linkp-pin-image");
    expect(image).toContain("aspect-ratio: 2 / 3");
    expect(image).toContain("object-fit: cover");
    // 186px wide at 2:3 is 279px high, under the 280px picture ceiling.
    expect(image).toContain("width: 100%");
  });

  it("keeps the chip a labelled, 44px-tall affordance", () => {
    const chip = bodies(".fb-linkp-chip-link");
    expect(chip).toContain("min-height: 44px");
    expect(chip).toMatch(/(?:^|[;\s])border\s*:/);
    expect(chip).not.toContain("background: var");
  });

  it("removes the 180px banner entirely", () => {
    expect(css).not.toContain("180px");
    expect(css).not.toContain("fb-linkp-banner");
    expect(css).not.toContain("fb-linkp-aspect");
  });

  it("clamps both text fields at two lines", () => {
    expect(bodies(".fb-linkp-title")).toContain("-webkit-line-clamp: 2");
    expect(bodies(".fb-linkp-description")).toContain("-webkit-line-clamp: 2");
  });
});
