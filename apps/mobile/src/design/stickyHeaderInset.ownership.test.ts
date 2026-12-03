// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * A sticky route header that never scrolls away owns exactly one top inset.
 *
 * The bar's own surface may sit under the camera; its controls may not. So the
 * bar pins at the physical top (`top: 0`) and carries the cutout in its own
 * top padding, while the route's `.fb-route-scroller` must stop padding the
 * same inset. If both pad and offset, the header parks one inset below the top
 * at zero scroll and its opaque surface covers whatever the route put in the
 * first band.
 *
 * jsdom has no layout engine, so these are declaration assertions; the
 * rendered phone geometry remains a deployed-browser acceptance item.
 */
type CssRule = { selectors: string[]; body: string };

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, " ");
}

function cssRules(css: string): CssRule[] {
  const clean = stripComments(css);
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

/** Every declaration body for an exact selector (comments removed). */
function bodies(css: string, selector: string): string {
  return cssRules(css)
    .filter((rule) => rule.selectors.includes(selector))
    .map((rule) => rule.body)
    .join("\n");
}

const taskCss = readFileSync(new URL("../components/TaskScreen.css", import.meta.url), "utf8");
const settingsCss = readFileSync(new URL("../components/settings/settings.css", import.meta.url), "utf8");
const notificationsCss = readFileSync(new URL("../screens/Notifications.css", import.meta.url), "utf8");
const indexCss = readFileSync(new URL("../index.css", import.meta.url), "utf8");

const TASK_HEADER = ".fb-task-screen-header";
const SETTINGS_HOSTED = ".fb-app-viewport main.fb-route-scroller .fb-settings-sticky";
const NOTIFICATIONS_FULL = ".fb-notifications--full .fb-notification-header";

const TASK_SCOPE = "main.fb-route-scroller:has(.fb-task-screen-header)";
const SETTINGS_SCOPE = "main.fb-route-scroller:has(.fb-settings-sticky)";
const NOTIFICATIONS_SCOPE = "main.fb-route-scroller:has(.fb-notification-header)";

/**
 * The bar's own sticky offset, read at a declaration boundary so the
 * `top:` inside `padding-top:` / `border-top:` is never mistaken for the
 * bar's pin position.
 */
function stickyOffset(body: string): string | undefined {
  return body.match(/(?:^|[;{])\s*top\s*:\s*([^;]*)/)?.[1]?.trim();
}

/** The inset is a padding concern for these bars, never their sticky offset. */
function ownsInsetInPadding(body: string): void {
  expect(body).toMatch(/padding-top\s*:[^;]*var\(--fb-top-inset\)/);
  expect(stickyOffset(body) ?? "").not.toMatch(/(?:env\(safe-area-inset-top|var\(--fb-top-inset)/);
}

describe("sticky route header owns exactly one top inset", () => {
  it("pins the task header at the top edge and pads its controls below the cutout", () => {
    const header = bodies(taskCss, TASK_HEADER);
    expect(header).toMatch(/position\s*:\s*sticky/);
    expect(stickyOffset(header)).toBe("0");
    // The exact compact row (`8px` top and bottom) is pinned by
    // `TaskScreen.test.tsx`; this file keeps the cross-route invariant.
    ownsInsetInPadding(header);
  });

  it("adds the cutout to the main-hosted settings bar's padding, not its top", () => {
    const hosted = bodies(settingsCss, SETTINGS_HOSTED);
    expect(hosted).toMatch(/padding-top\s*:\s*calc\(0\.5rem \+ var\(--fb-top-inset\)\)/);
    ownsInsetInPadding(hosted);
    // The scoped rule may leave `top` to the shared base; if it sets one it
    // must be the physical edge.
    expect(stickyOffset(hosted) ?? "0").toBe("0");
    // The window-hosted copy keeps the shared base (top edge of its own
    // scroller, base gutter) and is never given the system inset.
    const base = bodies(settingsCss, ".fb-settings-sticky");
    expect(stickyOffset(base)).toBe("0");
    // The bar's inline gutter is the shared page inset (16px), so its own
    // negative margin cancels exactly the page's padding.
    expect(base).toMatch(/padding\s*:\s*0\.5rem 16px/);
    expect(base).not.toContain("safe-area-inset-top");
  });

  it("adds the cutout to the full notification header's padding, not its top", () => {
    const full = bodies(notificationsCss, NOTIFICATIONS_FULL);
    expect(full).toMatch(/position\s*:\s*sticky/);
    expect(stickyOffset(full)).toBe("0");
    // The exact 6.4px row inset is pinned by `Notifications.inset.css.test.ts`;
    // this file keeps the cross-route invariant.
    ownsInsetInPadding(full);
    // The quick-inbox preview keeps the shared non-sticky, un-inset header.
    const previewHeader = bodies(notificationsCss, ".fb-notification-header");
    expect(previewHeader).not.toContain("safe-area-inset-top");
    expect(previewHeader).toMatch(/padding\s*:\s*\.4rem \.75rem/);
  });

  it("drops the scroller's own top padding on each of those three routes", () => {
    expect(bodies(taskCss, TASK_SCOPE)).toMatch(/padding-top\s*:\s*0/);
    expect(bodies(settingsCss, SETTINGS_SCOPE)).toMatch(/padding-top\s*:\s*0/);
    expect(bodies(notificationsCss, NOTIFICATIONS_SCOPE)).toMatch(/padding-top\s*:\s*0/);
  });

  it("never spends the inset twice and never hard-codes a device number", () => {
    const touched = [
      bodies(taskCss, TASK_HEADER),
      bodies(settingsCss, SETTINGS_HOSTED),
      bodies(settingsCss, SETTINGS_SCOPE),
      bodies(notificationsCss, NOTIFICATIONS_FULL),
      bodies(notificationsCss, NOTIFICATIONS_SCOPE),
    ];
    for (const body of touched) {
      expect(stickyOffset(body) ?? "").not.toMatch(/(?:env\(safe-area-inset-top|var\(--fb-top-inset)/);
      expect(body).not.toMatch(/\b(44|43|119)px\b/);
    }
    // No surface reads the raw env() again: the token is the one source.
    for (const css of [taskCss, settingsCss, notificationsCss]) {
      expect(css).not.toContain("env(safe-area-inset-top");
    }
    // The shared token keeps the `0px` fallback, and native immersive mode
    // zeroes it so the status-bar band is removed instead of reserved.
    expect(indexCss).toMatch(/--fb-top-inset:\s*env\(safe-area-inset-top,\s*0px\)/);
    expect(indexCss).toMatch(/html\[data-immersive="true"\]\s*\{\s*--fb-top-inset:\s*0px/);
  });
});
