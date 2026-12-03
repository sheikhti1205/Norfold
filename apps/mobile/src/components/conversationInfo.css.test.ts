// @vitest-environment node
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

/**
 * Conversation info takes the page width; every other settings page keeps its
 * measure. A CSS-declaration assertion, so it runs in the node environment:
 * under jsdom `import.meta.url` is an `http:` URL and `readFileSync` refuses it.
 */
const CSS = readFileSync(new URL("./conversationInfo.css", import.meta.url), "utf8");

it("lets the conversation surface take the page width without widening other settings pages", () => {
  const flat = CSS.replace(/\s+/g, " ");
  expect(flat).toMatch(/\.fb-settings-page:has\(\.fb-conversation-info\) \{ max-width: none;/);
});

it("widens the shell's readable column only while the conversation sections are present", () => {
  const flat = CSS.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ");
  // <main>, not the settings page, carries the cap that actually binds; the
  // attribute + class + :has() compound outranks Tailwind's max-w-[44rem].
  expect(flat).toMatch(/(?:^|\}) \.fb-app-viewport main\[data-canvas="readable"\]:has\(\.fb-conversation-info\) \{ max-width: none; \}/);
  // Added alongside the settings-page rule, never moved over it.
  expect(flat).toMatch(/\.fb-settings-page:has\(\.fb-conversation-info\) \{ max-width: none; \}/);
  // Scoped by :has() and specificity, not by !important.
  expect(CSS).not.toMatch(/!important/);
});
