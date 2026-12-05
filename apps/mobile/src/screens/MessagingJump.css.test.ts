// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * The jump control is an absolute overlay, not an in-flow row.
 *
 * These are CSS-declaration assertions, so this file runs in the node
 * environment: under jsdom `import.meta.url` is an `http:` URL and
 * `readFileSync` refuses it. The DOM ownership assertions live in
 * MessagingJumpGeometry.test.tsx; this sidecar owns only the stylesheet half.
 *
 * The old row was `display:flex; flex:none; padding:0 .9rem .25rem` — an
 * in-flow flex item that reserved 52px (48px target + 4px of padding) inside
 * the message viewport and shortened the scroller. The overlay must take no
 * space in that flex column, so the scroller runs to the composer's top edge,
 * and it must stay transparent to pointers so only the button is a target.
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

it("floats the jump row over the transcript instead of reserving a flex row", () => {
  const row = ruleBody(".fb-chat-jump-row");
  expect(row).toContain("position:absolute;");
  expect(row).toContain("pointer-events:none;");
  expect(row).toContain("padding:0;");
  expect(row).toContain("margin:0;");
  // The overlay is exactly the 48px target square at the viewport's end.
  expect(row).toContain("width:48px;");
  expect(row).toContain("height:48px;");
  expect(row).toContain("inset-block-end:.5rem;");
  expect(row).toContain("inset-inline-end:.9rem;");
  // No flex shorthand/property, and no background that would reserve or paint.
  expect(row).not.toMatch(/(?:^|[;\s])flex\s*:/);
  expect(row).not.toMatch(/(?:^|[;\s])background\s*:/);
});

it("keeps the button a transparent 48px target that still takes pointers", () => {
  const button = ruleBody(".fb-chat-jump");
  expect(button).toContain("pointer-events:auto;");
  expect(button).toContain("background:transparent;");
  expect(button).toContain("border:0;");
  expect(button).toContain("box-shadow:none;");
});

it("shadows only the glyph, never painting a disc around the target", () => {
  expect(ruleBody(".fb-chat-jump svg"))
    .toContain("filter: drop-shadow(0 1px 2px rgb(0 0 0 / .35));");
});

it("gives the day divider a full-row 48px chooser target", () => {
  const button = ruleBody(".fb-chat-day-button");
  // The whole divider row is the target: full width, 48px tall, transparent
  // (the chip inside paints), and the dialog relation is on the element itself.
  expect(button).toContain("width:100%;");
  expect(button).toContain("min-height:48px;");
  expect(button).toContain("background:transparent;");
  expect(ruleBody(".fb-chat-day-chip")).toContain("border-radius:var(--fb-shape-md);");
});

it("paints the jump cue once, on the bubble, and leaves the row as a focus hook", () => {
  // The row is the focus/state hook only: no ring and no radius of its own, so
  // it cannot double the bubble's cue into two concentric outlines.
  expect(ruleBody(".fb-chat-jump-target")).toBe("");
  expect(ruleBody(".fb-chat-jump-target:focus")).toContain("outline:none;");
  // The bubble's static ring is the cue, so it survives reduced motion.
  const ring = ruleBody(".fb-chat-flash-a");
  expect(ring).toContain("box-shadow:0 0 0 2px var(--fb-primary)");
  expect(ring).toContain("color-mix(in srgb, var(--fb-primary) 26%, transparent)");
  // Motion is an optional addition; the ring above is present either way.
  expect(css).toMatch(/@media \(prefers-reduced-motion:no-preference\) \{[\s\S]*?\.fb-chat-flash-a \{ animation:fb-chat-flash-a/);
});
