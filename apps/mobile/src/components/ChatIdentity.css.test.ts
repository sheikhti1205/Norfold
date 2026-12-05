// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Chat identity, compact-width contract.
 *
 * At 390px the header gave the relationship line 38px for 41px of text, so
 * "Friends" rendered as "Frien…". The name is the line that should ellipsise;
 * the relationship vocabulary is short and fixed and must never be truncated.
 * These assertions pin the real declarations inside the `max-width: 900px`
 * block: the status paragraph refuses to shrink (`flex: 0 0 auto`) but keeps a
 * `max-width: 100%` fail-safe so it clips in its own box instead of overflowing
 * the header, while the name still shrinks first.
 *
 * Static declarations only; rendered proof is a deployed-browser check and is
 * not claimed here. Rules are parsed from the media block itself, so a rule
 * moved out of it fails these assertions.
 */
type Rule = { selectors: string[]; body: string };

const source = readFileSync(new URL("./ChatIdentity.css", import.meta.url), "utf8");
const clean = source.replace(/\/\*[\s\S]*?\*\//g, " ");

const MEDIA = "@media (max-width: 900px)";

/**
 * Split the first block whose prelude starts at `prelude` into its inner body
 * and the source with that block removed, matched by brace depth.
 */
function splitBlock(text: string, prelude: string): { body: string; outside: string } {
  const start = text.indexOf(prelude);
  if (start === -1) throw new Error(`Missing block: ${prelude}`);
  const open = text.indexOf("{", start);
  if (open === -1) throw new Error(`Missing opening brace: ${prelude}`);
  let depth = 0;
  for (let cursor = open; cursor < text.length; cursor += 1) {
    if (text.charAt(cursor) === "{") depth += 1;
    else if (text.charAt(cursor) === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: text.slice(open + 1, cursor),
          outside: text.slice(0, start) + text.slice(cursor + 1),
        };
      }
    }
  }
  throw new Error(`Unbalanced block: ${prelude}`);
}

/** Flat rules (selector list + declaration body) from a block with no nesting. */
function rulesIn(body: string): Rule[] {
  const rules: Rule[] = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    rules.push({
      selectors: (match[1] ?? "").split(",").map(part => part.replace(/\s+/g, " ").trim()),
      body: match[2] ?? "",
    });
  }
  return rules;
}

function declaration(body: string, property: string): string | null {
  return new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim() ?? null;
}

/** The single rule whose selector list contains one ending with `suffix`. */
function ruleEndingWith(rules: Rule[], suffix: string): Rule {
  const matches = rules.filter(rule => rule.selectors.some(selector => selector.endsWith(suffix)));
  expect(matches, suffix).toHaveLength(1);
  const [match] = matches;
  if (!match) throw new Error(`No rule ending with ${suffix}`);
  return match;
}

const NAMES = ".fb-chat-heading > h1";
const RELATIONSHIP = ".fb-chat-heading > p.fb-chat-secondary";

const { body: compactBody, outside } = splitBlock(clean, MEDIA);
const compactRules = rulesIn(compactBody);
const outerRules = rulesIn(outside);

describe("ChatIdentity compact header contract", () => {
  it("pins the relationship line at its natural width", () => {
    const body = ruleEndingWith(compactRules, RELATIONSHIP).body;
    // `flex: none` is not what the file says, so demand the explicit triple.
    expect(declaration(body, "flex")).toBe("0 0 auto");
    // A fail-safe so the pathological row clips in its own box, never overflows.
    expect(declaration(body, "max-width")).toBe("100%");
  });

  it("still clips and ellipsises the relationship line instead of wrapping", () => {
    const body = ruleEndingWith(compactRules, RELATIONSHIP).body;
    expect(declaration(body, "overflow")).toBe("hidden");
    expect(declaration(body, "text-overflow")).toBe("ellipsis");
    expect(declaration(body, "white-space")).toBe("nowrap");
  });

  it("leaves the name as the shrinking child", () => {
    const body = ruleEndingWith(compactRules, NAMES).body;
    expect(declaration(body, "min-width")).toBe("0");
    expect(declaration(body, "flex")).toBe("0 1 auto");
  });

  it("keeps the relationship fix inside the 900px media query", () => {
    // The parsed media body actually holds the rule...
    expect(compactBody).toContain(RELATIONSHIP);
    expect(compactRules.filter(rule => rule.selectors.some(selector => selector.endsWith(RELATIONSHIP)))).toHaveLength(1);
    // ...and it is not duplicated at top level, where it would not apply.
    expect(outerRules.filter(rule => rule.selectors.some(selector => selector.endsWith(RELATIONSHIP)))).toHaveLength(0);
    expect(outerRules.filter(rule => rule.selectors.some(selector => selector.endsWith(NAMES)))).toHaveLength(0);
  });

  it("keeps the route's cutout inset additive on the compact bar", () => {
    // `padding-block: .125rem` used to replace the route's `padding-top`
    // outright, so the identity row sat under the camera on a cutout device
    // while every other surface cleared it. The compact bar may tighten its
    // own block padding, never remove the safe inset it is given.
    const matches = compactRules.filter(rule =>
      rule.selectors.some(selector => selector.includes(".fb-chat-header:has(> .fb-chat-heading)")));
    expect(matches).toHaveLength(1);
    const [match] = matches;
    if (!match) throw new Error("No compact header rule");
    expect(declaration(match.body, "padding-block")).toBe("calc(.125rem + var(--fb-top-inset, 0px)) .125rem");
  });
});
