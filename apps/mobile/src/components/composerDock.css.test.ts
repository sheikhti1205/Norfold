// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The peer row's second line at ≤ 20rem holds two trailing controls.
 *
 * The emoji trigger is always there; the microphone joins it while the draft is
 * empty. One selector used to claim every `.fb-peer-icon` for the same cell, so
 * the two controls resolved to one track and painted over each other at 320dp.
 * These assertions pin the declared mechanism only — four tracks, and a
 * distinct column for each of the three trailing controls — because jsdom has
 * no container queries and no layout engine. The rendered geometry remains a
 * deployed-browser check, not a claim from here.
 */
type Rule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./composerDock.css", import.meta.url), "utf8");
const PEER_QUERY = "@container composer (max-width: 20rem)";
const COMMENT_QUERY = "@container composer (max-width: 16rem)";

/** One at-rule's body, matched by brace depth; comments are removed first. */
function block(header: string): string {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  const start = source.indexOf(header);
  if (start < 0) throw new Error(`missing ${header}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, index);
    }
  }
  throw new Error(`unclosed block: ${header}`);
}

/** Selector/body pairs inside a block; no rule here nests braces. */
function rules(source: string): Rule[] {
  const found: Rule[] = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    found.push({
      selectors: (match[1] ?? "").split(",").map((part) => part.trim()).filter(Boolean),
      body: match[2] ?? "",
    });
  }
  return found;
}

const peer = rules(block(PEER_QUERY));

/** The declarations of one exact selector inside the peer block. */
function peerBody(selector: string): string {
  const hit = peer.filter((rule) => rule.selectors.includes(selector));
  expect(hit.length, `missing rule: ${selector}`).toBeGreaterThan(0);
  return hit.map((rule) => rule.body).join(" ");
}

function declaration(body: string, property: string): string | null {
  const match = body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`));
  return match?.[1]?.trim() ?? null;
}

const EMOJI = ".fb-peer-composer-row .fb-peer-icon:not(.fb-peer-send):not(.fb-peer-mic)";
const MIC = ".fb-peer-composer-row .fb-peer-mic";
const SEND = ".fb-peer-composer-row .fb-peer-send";

describe("the peer row's narrow second line", () => {
  it("gives the field its own line and four tracks to the controls", () => {
    // One flexible track for the shortcuts plus one real track per trailing
    // control: emoji, microphone, Send.
    expect(declaration(peerBody(".fb-peer-composer .fb-peer-composer-row"), "grid-template-columns"))
      .toBe("minmax(0, 1fr) auto auto auto");
  });

  it("keeps the shortcuts on the leading track of the second line", () => {
    const tray = peerBody(".fb-peer-composer-row .fb-attachment-tray");
    expect(declaration(tray, "grid-column")).toBe("1");
    expect(declaration(tray, "grid-row")).toBe("2");
  });

  it("places the emoji trigger, the microphone and Send in separate columns", () => {
    const columns = [EMOJI, MIC, SEND].map((selector) => declaration(peerBody(selector), "grid-column"));
    expect(columns).toEqual(["2", "3", "4"]);
    // Distinct columns are the whole point: two controls in one cell overlap.
    expect(new Set(columns).size).toBe(3);
    for (const selector of [EMOJI, MIC, SEND]) {
      expect(declaration(peerBody(selector), "grid-row")).toBe("2");
    }
    // Send stays pinned to the trailing edge of its own track, so the empty
    // microphone track can collapse without moving it.
    expect(declaration(peerBody(SEND), "justify-self")).toBe("end");
  });

  it("keeps the microphone out of the rule that claims the single trailing icon", () => {
    // Without the guard that selector matches the mic as well and returns it to
    // the emoji's cell, where it paints over the trigger at 320dp.
    expect(peer.some((rule) => rule.selectors.some((selector) =>
      selector === ".fb-peer-composer-row .fb-peer-icon:not(.fb-peer-send)"))).toBe(false);
  });

  it("leaves the comment composer's three-track row alone", () => {
    const comment = rules(block(COMMENT_QUERY));
    const row = comment.find((rule) => rule.selectors.includes(".fb-composer-shell .fb-composer-row"));
    expect(row, "missing the comment row").toBeTruthy();
    expect(declaration(row!.body, "grid-template-columns")).toBe("minmax(0, 1fr) auto auto");
  });
});
