// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static geometry for the shared-link card. These are CSS-declaration
 * assertions, so they live in a node-environment file; the jsdom suite covers
 * the DOM shape. They pin the card model: true source aspect ratio,
 * the full bubble width, the 62dvh / 48dvh scaling cap and the card width that
 * follows the picture it draws — and the absence of the retired 64px thumb,
 * 120px cap, 235px island and 2:3 crop.
 */
type CssRule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./GenericLinkPreview.css", import.meta.url), "utf8");
const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, " ");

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
  return cssRules(css)
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join("\n");
}

/** The body of one at-rule, found by brace matching so nesting is kept. */
function atRuleBody(query: string): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const start = clean.indexOf(query);
  if (start < 0) return "";
  const open = clean.indexOf("{", start);
  if (open < 0) return "";
  let depth = 0;
  for (let index = open; index < clean.length; index += 1) {
    if (clean[index] === "{") depth += 1;
    else if (clean[index] === "}") {
      depth -= 1;
      if (depth === 0) return clean.slice(open + 1, index);
    }
  }
  return "";
}

describe("GenericLinkPreview geometry", () => {
  it("fills the bubble and paints no outer surface", () => {
    const wrapper = bodies(".fb-linkp");
    expect(wrapper).toContain("width: 100%");
    expect(wrapper).toContain("max-width: 100%");
    expect(wrapper).toContain("min-width: 0");
    expect(wrapper).not.toContain("background");
    expect(wrapper).not.toContain("border");
    // The old island: a 420px cap and a max-content width are both retired.
    expect(wrapper).not.toContain("max-content");
    expect(wrapper).not.toContain("420px");
  });

  it("lets a text-only card hug its content", () => {
    expect(bodies(".fb-linkp-hug")).toContain("width: max-content");
  });

  it("keeps media at its source ratio, scaled by a 62dvh cap and never cropped", () => {
    const media = bodies(".fb-linkp-thumb");
    expect(media).toContain("max-width: 100%");
    expect(media).toContain("max-height: 62dvh");
    expect(media).toContain("width: auto");
    expect(media).toContain("height: auto");
    expect(media).not.toContain("object-fit");
    expect(media).not.toContain("aspect-ratio");
    // The retired 64px square is gone from the model, not just resized.
    expect(withoutComments).not.toContain("64px");
    expect(withoutComments).not.toContain("120px");
    expect(withoutComments).not.toContain("186px");
    expect(withoutComments).not.toContain("235px");
    expect(withoutComments).not.toContain("object-fit: cover");
    expect(withoutComments).not.toContain("aspect-ratio: 2 / 3");
    expect(withoutComments).not.toContain("aspect-ratio: 16 / 9");
  });

  it("centres the media inside the card", () => {
    const media = bodies(".fb-linkp-media");
    expect(media).toContain("justify-content: center");
    expect(media).toContain("width: 100%");
  });

  it("lowers the cap to 48dvh from 840px", () => {
    const desktop = atRuleBody("@media (min-width: 840px)");
    expect(desktop).toContain("max-height: 48dvh");
  });

  it("makes the card exactly as wide as the picture it draws", () => {
    // No query container: the copy sits under the picture, never beside it.
    expect(withoutComments).not.toContain("@container");
    expect(bodies(".fb-linkp-media-card")).not.toContain("container-type");
    const ratio = bodies(".fb-linkp-media-card.fb-linkp-ratio");
    expect(ratio).toContain("width: calc(62dvh * var(--fb-linkp-ratio))");
    expect(ratio).toContain("max-width: 100%");
    const ratioThumb = bodies(".fb-linkp-media-card.fb-linkp-ratio .fb-linkp-thumb");
    expect(ratioThumb).toContain("width: 100%");
    expect(ratioThumb).toContain("object-fit: contain");
    expect(atRuleBody("@media (min-width: 840px)"))
      .toContain("width: calc(48dvh * var(--fb-linkp-ratio))");
  });

  it("caps a profile or invite cover at 260px", () => {
    expect(bodies(".fb-linkp-profile")).toContain("max-width: 260px");
    expect(bodies(".fb-linkp-profile .fb-linkp-thumb")).toContain("max-height: 260px");
  });

  it("clamps the title at two lines and the description at two or three", () => {
    expect(bodies(".fb-linkp-title")).toContain("-webkit-line-clamp: 2");
    expect(bodies(".fb-linkp-description")).toContain("-webkit-line-clamp: 2");
    expect(bodies(".fb-linkp-article .fb-linkp-description")).toContain("-webkit-line-clamp: 3");
  });

  it("gives every card identity: an icon slot, a letter tile and a domain line", () => {
    expect(bodies(".fb-linkp-icon")).toContain("width: 16px");
    expect(bodies(".fb-linkp-icon")).toContain("height: 16px");
    expect(bodies(".fb-linkp-tile")).toContain("place-items: center");
    expect(bodies(".fb-linkp-tile-lg")).toContain("width: 2rem");
    expect(bodies(".fb-linkp-domain")).toContain("text-overflow: ellipsis");
  });

  it("styles the honest card and the typed file row", () => {
    expect(bodies(".fb-linkp-unavailable")).toContain("width: max-content");
    expect(bodies(".fb-linkp-unavailable-title")).toContain("font-weight: 600");
    expect(bodies(".fb-linkp-file-badge")).toContain("place-items: center");
    expect(bodies(".fb-linkp-file-meta")).toContain("text-overflow: ellipsis");
    // A file never borrows a picture slot.
    expect(bodies(".fb-linkp-file-row")).not.toContain("background-image");
  });

  it("keeps the pre-fetch chip a labelled, 44px-tall link line, never an empty box", () => {
    const chip = bodies(".fb-linkp-chip-link");
    expect(chip).toContain("min-height: 44px");
    expect(chip).not.toMatch(/(?:^|[;\s])border\s*:/);
    expect(chip).not.toContain("background: var");
    expect(chip).toContain("text-decoration: underline");
  });

  it("lets the declared aspect ratio own the embed frame height", () => {
    const frame = bodies(".fb-linkp-embed-frame");
    expect(frame).toContain("width: 100%");
    expect(frame).toContain("height: auto");
  });

  it("retires the old ladder classes and the 2:3 pin tile", () => {
    expect(withoutComments).not.toContain("fb-linkp-card");
    expect(withoutComments).not.toContain("fb-linkp-pin");
    expect(withoutComments).not.toContain("fb-linkp-wide");
    expect(withoutComments).not.toContain("fb-linkp-provider");
    expect(withoutComments).not.toContain("fb-linkp-banner");
  });
});
