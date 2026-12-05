// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Static ownership contract for the Android top cutout.
 *
 * Reserving the cutout with viewport padding left a permanent blank band above
 * every scrolling route: padding outside a scroller can never scroll away, so
 * the strip stayed empty and the first row sat below dead space. Content must
 * not be pulled up under the camera either, so the inset lives where it can
 * scroll away instead of above the content.
 *
 * The old contract put the top inset on `.fb-app-viewport`. The inset now
 * belongs to the route edge:
 *
 * - `.fb-route-scroller` goes on the element that actually scrolls the route
 *   (`<main>` itself, or a route's own full-height scroller). Padding on a
 *   scroll container is scrollable content: the first row sits below the camera
 *   at rest and scrolls under it, so no permanent band is left behind.
 * - `.fb-route-top-chrome` goes on a static top bar that sits above the
 *   route's scroller (Search, Help, chat, My reports). A route edge takes
 *   exactly one of the two, never both.
 * - a sticky route header that owns the edge pins at `top: 0` and carries the
 *   cutout in its own top padding, so its surface fills the camera band while
 *   its controls stay below it; the route's `.fb-route-scroller` then drops
 *   its own top padding. One inset per route: a static bar's padding or a
 *   sticky bar's own padding, never both the bar and the scroller.
 *
 * Every contract declaration reads the one `--fb-top-inset` token: `env()`
 * through `:root`, so a device with no cutout (and landscape, which reports 0)
 * stays inert, and the physical cutout while native immersive mode hides the status bar.
 * Declarations only: the rendered phone geometry remains a deployed-browser
 * acceptance item.
 */
type CssRule = { selectors: string[]; body: string };

function cssRules(css: string): CssRule[] {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, " ");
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

/** The bar's own sticky `top`, read at a declaration boundary. */
function stickyTop(body: string): string | undefined {
  return body.match(/(?:^|[;{])\s*top\s*:\s*([^;]*)/)?.[1]?.trim();
}

const indexCss = readFileSync(new URL("../index.css", import.meta.url), "utf8");
const shellTsx = readFileSync(new URL("../components/Shell.tsx", import.meta.url), "utf8");
const homeTsx = readFileSync(new URL("../screens/Home.tsx", import.meta.url), "utf8");
const reactionsTsx = readFileSync(new URL("../screens/Reactions.tsx", import.meta.url), "utf8");
const insightsTsx = readFileSync(new URL("../screens/Insights.tsx", import.meta.url), "utf8");
const searchTsx = readFileSync(new URL("../screens/SearchScreen.tsx", import.meta.url), "utf8");
const helpTsx = readFileSync(new URL("../screens/Help.tsx", import.meta.url), "utf8");
const myPostsTsx = readFileSync(new URL("../screens/MyPosts.tsx", import.meta.url), "utf8");
const transcriptTsx = readFileSync(new URL("../components/ChatTranscript.tsx", import.meta.url), "utf8");
const landingTsx = readFileSync(new URL("../components/assistant/AssistantLanding.tsx", import.meta.url), "utf8");
const editorTsx = readFileSync(new URL("../components/RichTextEditor.tsx", import.meta.url), "utf8");
const pullTsx = readFileSync(new URL("../components/PullToRefresh.tsx", import.meta.url), "utf8");
const newPostsPillTsx = readFileSync(new URL("../components/NewPostsPill.tsx", import.meta.url), "utf8");
const notificationsCss = readFileSync(new URL("../screens/Notifications.css", import.meta.url), "utf8");
const taskScreenCss = readFileSync(new URL("../components/TaskScreen.css", import.meta.url), "utf8");
const settingsCss = readFileSync(new URL("../components/settings/settings.css", import.meta.url), "utf8");

const TOP_INSET = "var(--fb-top-inset)";
const CHAT_HEADER = '.fb-chat-page:not([data-surface="dock"]) > .fb-chat-header';
const CHAT_BAR = '.fb-chat-page:not([data-surface="dock"]) > .fb-app-bar';
const COMPACT_CARD = '.fb-settings-layer[data-compact="true"] .fb-settings-window-compact';

describe("top cutout ownership", () => {
  it("keeps the bottom inset on the viewport and moves the top one off it", () => {
    const viewport = bodies(indexCss, ".fb-app-viewport");
    expect(viewport).toMatch(
      /padding-bottom:\s*var\(--safe-area-inset-bottom,\s*env\(safe-area-inset-bottom,\s*0px\)\)/,
    );
    expect(viewport).not.toMatch(/padding-top/);
    expect(viewport).not.toContain("safe-area-inset-top");
  });

  it("declares both route-edge classes with the one cutout token", () => {
    expect(indexCss.match(/\.fb-route-scroller\s*\{/g)).toHaveLength(1);
    expect(indexCss.match(/(^|\n)\.fb-route-top-chrome\s*\{/g)).toHaveLength(1);
    expect(bodies(indexCss, ".fb-route-scroller")).toMatch(/padding-top:\s*var\(--fb-top-inset\)/);
    expect(bodies(indexCss, ".fb-route-top-chrome")).toMatch(/padding-top:\s*var\(--fb-top-inset\)/);
    // `appBar.css`'s `padding` shorthand loads later; the compound selector
    // keeps the chrome contract without depending on bundle order.
    expect(bodies(indexCss, ".fb-app-bar.fb-route-top-chrome")).toMatch(
      /padding-top:\s*var\(--fb-top-inset\)/,
    );
  });

  it("puts <main> on the scroller branch only, and names every route that owns its scroll", () => {
    // The class rides beside `overflow-y-auto`, never on the locked branch.
    expect(shellTsx).toContain('"overflow-hidden" : "overflow-y-auto fb-route-scroller"');
    for (const route of [
      'pathname === "/"',
      'pathname === "/search"',
      'pathname.startsWith("/help")',
      'pathname.startsWith("/connections")',
      'pathname.startsWith("/chats")',
      'pathname === "/my"',
      'pathname === "/insights"',
      'pathname === "/reactions"',
      'pathname === "/recovered"',
    ]) {
      expect(shellTsx, route).toContain(route);
    }
  });

  it("gives each route-owned scroller exactly one inset", () => {
    expect(homeTsx.match(/fb-route-scroller/g)).toHaveLength(1);
    expect(homeTsx).toContain('className="fb-home-feed flex-1 fb-route-scroller"');
    expect(reactionsTsx.match(/fb-route-scroller/g)).toHaveLength(2);
    expect(reactionsTsx).toContain('className="h-full overflow-y-auto fb-route-scroller"');
    // Signed-out and signed-in are alternative branches, so the route renders
    // one scroller at a time; each branch must carry it exactly once.
    const [signedOutBranch, scopedBranch] = reactionsTsx.split("function ScopedReactions()");
    expect(signedOutBranch?.match(/fb-route-scroller/g)).toHaveLength(1);
    expect(scopedBranch?.match(/fb-route-scroller/g)).toHaveLength(1);
    expect(insightsTsx.match(/fb-route-scroller/g)).toHaveLength(1);
    expect(insightsTsx).toContain('className="fb-insights fb-route-scroller"');
  });

  it("gives the static top chrome the inset and leaves its scroller un-inset", () => {
    expect(searchTsx.match(/fb-route-top-chrome/g)).toHaveLength(2);
    expect(searchTsx).not.toContain("fb-route-scroller");
    expect(helpTsx.match(/fb-route-top-chrome/g)).toHaveLength(1);
    expect(helpTsx).not.toContain("fb-route-scroller");
    // My reports keeps a static app bar above its pull-to-refresh list, and the
    // list shrinks to fit, so <main> never scrolls there: the bar is the edge.
    expect(myPostsTsx.match(/fb-route-top-chrome/g)).toHaveLength(1);
    expect(myPostsTsx).not.toContain("fb-route-scroller");
    // These scrollers sit below static chrome: a class here would double it.
    expect(transcriptTsx).not.toContain("fb-route-scroller");
    expect(landingTsx).not.toContain("fb-route-scroller");
    expect(editorTsx).not.toContain("fb-route-scroller");
    // The detached editor overlay owns the inset itself (portal outside <main>).
    expect(editorTsx).toContain('paddingTop: "var(--safe-area-inset-top, env(safe-area-inset-top, 0px))"');
  });

  it("gives every top-sticky route header one inset in its own padding", () => {
    const headers: ReadonlyArray<readonly [string, string]> = [
      [notificationsCss, ".fb-notifications--full .fb-notification-header"],
      [taskScreenCss, ".fb-task-screen-header"],
      [settingsCss, ".fb-app-viewport main.fb-route-scroller .fb-settings-sticky"],
    ];
    for (const [css, selector] of headers) {
      const body = bodies(css, selector);
      // The surface may sit under the camera; the controls may not. So the
      // cutout is a padding, and the bar's own sticky offset is the edge.
      expect(body, selector).toMatch(/padding-top\s*:[^;]*var\(--fb-top-inset\)/);
      expect(stickyTop(body) ?? "", selector).not.toMatch(/(?:env\(safe-area-inset-top|var\(--fb-top-inset)/);
      expect(stickyTop(body) ?? "0", selector).toBe("0");
    }
    // Route-hosted settings pages stick to <main>; the window-hosted copy keeps
    // sticking to its own scroller inside the window, on the base `top: 0`.
    expect(bodies(settingsCss, ".fb-settings-sticky")).toMatch(/top:\s*0;/);
  });

  it("keeps the chat route edge on the bar, never on the page box", () => {
    expect(bodies(indexCss, CHAT_HEADER)).toMatch(/padding-top:\s*var\(--fb-top-inset\)/);
    expect(bodies(indexCss, CHAT_BAR)).toMatch(/padding-top:\s*var\(--fb-top-inset\)/);
    // The dock is a floating window with its own top edge, not a route surface.
    expect(indexCss).not.toMatch(/(^|\n)\.fb-chat-page\s*\{[^}]*padding-top/);
  });

  it("floats the top pills below the cutout and keeps the compact card clear", () => {
    expect(pullTsx).toContain("fb-refresh-pill");
    expect(pullTsx).not.toMatch(/sticky top-2/);
    // The capsule is inside the scroller, so it follows that scroller's own
    // edge variable: below the camera on a route scroller, 8px on a list that
    // sits below static chrome.
    expect(bodies(indexCss, ".fb-route-scroller")).toMatch(
      /--fb-route-edge-top:\s*var\(--fb-top-inset\)/,
    );
    expect(bodies(indexCss, ".fb-refresh-pill")).toMatch(
      /top:\s*calc\(var\(--fb-route-edge-top,\s*0px\) \+ 0\.5rem\)/,
    );
    // Home's new-posts pill is absolute in the route box, which now starts at
    // the cutout edge; it takes the token directly instead of a raw `top-2`.
    expect(newPostsPillTsx).toContain('"absolute inset-x-0 fb-overlay-pill"');
    expect(bodies(indexCss, ".fb-overlay-pill")).toMatch(
      /top:\s*calc\(var\(--fb-top-inset\) \+ 0\.5rem\)/,
    );
    expect(bodies(indexCss, COMPACT_CARD)).toMatch(
      /inset:\s*calc\(10px \+ var\(--fb-top-inset\)\) 10px 10px/,
    );
  });

  it("is inert through the shared token, whose fallback is 0 and which immersive zeroes", () => {
    const contractBodies = [
      bodies(indexCss, ".fb-route-scroller"),
      bodies(indexCss, ".fb-route-top-chrome"),
      bodies(indexCss, ".fb-app-bar.fb-route-top-chrome"),
      bodies(indexCss, CHAT_HEADER),
      bodies(indexCss, CHAT_BAR),
      bodies(indexCss, COMPACT_CARD),
      bodies(indexCss, ".fb-overlay-pill"),
      bodies(notificationsCss, ".fb-notifications--full .fb-notification-header"),
      bodies(taskScreenCss, ".fb-task-screen-header"),
      bodies(settingsCss, ".fb-app-viewport main.fb-route-scroller .fb-settings-sticky"),
    ];
    for (const body of contractBodies) {
      expect(body).toContain(TOP_INSET);
      // One source: no contract rule reads the raw env() again.
      expect(body).not.toContain("env(safe-area-inset-top");
    }
    // The token itself keeps the `0px` fallback for a device with no cutout
    // (and landscape, which reports 0).
    expect(bodies(indexCss, ":root")).toMatch(
      /--fb-top-inset:\s*env\(safe-area-inset-top,\s*0px\)/,
    );
    // The legacy read-through follows the same token for the editor and dock.
    expect(bodies(indexCss, ":root")).toMatch(/--safe-area-inset-top:\s*var\(--fb-top-inset\)/);
    // Hidden status bars do not remove the display cutout.
    expect(bodies(indexCss, 'html[data-immersive="true"]')).toMatch(
      /--fb-top-inset:\s*var\(--fb-display-cutout-top,\s*env\(safe-area-inset-top,\s*0px\)\)/,
    );
    // The capsule is inert on a scroller without the class, and reads the same
    // fallback when the scroller is the edge and the device reports no cutout.
    expect(bodies(indexCss, ".fb-refresh-pill")).toMatch(
      /var\(--fb-route-edge-top,\s*0px\)/,
    );
  });
});
