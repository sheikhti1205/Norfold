// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Chat body clamp geometry. These are CSS-declaration assertions, so they live
 * in a node-environment file; the jsdom suite covers the measured expand/collapse
 * behaviour.
 */
const css = readFileSync(new URL("./ChatMessageText.css", import.meta.url), "utf8");

function ruleBody(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped} \\{([^}]*)\\}`, "m").exec(css)?.[1] ?? "";
}

describe("ChatMessageText clamp geometry", () => {
  it("clamps at 6 lines on the phone layout", () => {
    expect(ruleBody(".fb-chat-message-clamp")).toContain("-webkit-line-clamp: 6");
  });

  it("clamps at 8 lines at the existing 600px chat breakpoint", () => {
    const media = /@media \(min-width: 600px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(media).toContain(".fb-chat-message-clamp");
    expect(media).toContain("-webkit-line-clamp: 8");
  });

  it("makes See more a real 44px button inside the bubble", () => {
    const button = ruleBody(".fb-chat-message-see-more");
    expect(button).toContain("min-height: 44px");
    expect(button).toContain("border: 0");
    expect(button).toContain("background: none");
  });
});
