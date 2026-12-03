// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * The conversation-media sheet is a contact sheet, not a lightbox. The QA
 * sweep measured 128px tiles with heights 90/128/90/58/284px and radius 0
 * inside a rounded sheet. jsdom has no layout engine, so the declared grid is
 * pinned here: equal auto-fill columns, one square cell per attachment, the
 * picture covering the cell, and the outer corners on the sheet's own radius.
 *
 * These are CSS-declaration assertions, so this file runs in the node
 * environment: under jsdom `import.meta.url` is an `http:` URL and
 * `readFileSync` refuses it. The rendered geometry stays a deployed-browser
 * check.
 */
const css = readFileSync(new URL("./Messaging.css", import.meta.url), "utf8");

/** One exact selector's declarations, comments stripped. */
function ruleBody(selector: string) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const [, selectorText = "", body = ""] = match;
    if (selectorText.split(",").map(part => part.replace(/\s+/g, " ").trim()).includes(selector)) return body;
  }
  return "";
}

it("lays equal, square cells that cover the frame", () => {
  // auto-fill, not auto-fit: a lone photo keeps one cell instead of stretching
  // across the pane, so every column stays equal.
  expect(ruleBody(".fb-chat-gallery")).toContain("repeat(auto-fill,minmax(min(8rem,100%),1fr))");
  const tile = ruleBody(".fb-chat-gallery .fb-chat-photo");
  // The cell fills its track and overrides the per-attachment inline ratio, so
  // no tile claims a second row's height.
  expect(tile).toContain("width:100%;");
  expect(tile).toContain("aspect-ratio:1 / 1 !important;");
  expect(tile).toContain("max-height:none;");
  expect(tile).toContain("border-radius:0;");
  expect(ruleBody(".fb-chat-gallery .fb-chat-photo img")).toContain("object-fit:cover;");
});

it("puts the sheet's radius on the grid's outer corners only", () => {
  expect(ruleBody(".fb-chat-gallery")).toContain("border-radius:20px;");
  expect(ruleBody(".fb-chat-gallery")).toContain("overflow:hidden;");
  // No tile rounds its own corners, so every inner edge stays square.
  expect(ruleBody(".fb-chat-gallery .fb-chat-photo")).not.toContain("border-radius:12px");
});
