// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The location field's example stops where typed text stops.
 *
 * The example itself is the shared `.fb-field-placeholder` node, and
 * Fields.css.test.ts owns its declarations (including `pointer-events: none`).
 * What is specific to this field is the room the in-field search control
 * takes: the input reserves 48px at its end, so the example must stop 49px
 * from the border — the same 48px plus the 1px border — or it would run under
 * the button. These assertions pin that pair, not the rendered result: the
 * 392px in-browser check is a deployed-browser check and is not claimed here.
 */
type Rule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./LocationPicker.css", import.meta.url), "utf8");

/**
 * Flat rules. This file has a media query and a keyframes block; the pattern
 * still picks up their nested selector/body pairs, which is all the assertions
 * below need.
 */
function rules(source: string): Rule[] {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  const found: Rule[] = [];
  const pattern = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(clean))) {
    found.push({
      selectors: (match[1] ?? "")
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean),
      body: match[2] ?? "",
    });
  }
  return found;
}

function rule(selector: string): string {
  const hit = rules(css).find(
    (candidate) => candidate.selectors.length === 1 && candidate.selectors[0] === selector,
  );
  expect(hit, `missing rule: ${selector}`).toBeTruthy();
  return hit!.body;
}

function declaration(body: string, property: string): string | null {
  const match = body.match(new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`));
  return match?.[1]?.trim() ?? null;
}

describe("the location example's stop before the search control", () => {
  it("stops the example where typed text stops", () => {
    const example = rule(".lp-field .fb-field-placeholder");
    expect(declaration(example, "padding-inline-end")).toBe("49px");
  });

  it("keeps the example's stop one border past the input's own reserve", () => {
    const field = rule(".lp-field input");
    const reserve = declaration(field, "padding-inline-end");
    expect(reserve).toBe("48px");
    // 48px of control room plus the input's 1px border: change one and the
    // example either runs under the button or stops short of typed text.
    const exampleStop = declaration(rule(".lp-field .fb-field-placeholder"), "padding-inline-end");
    expect(parseFloat(exampleStop!)).toBe(parseFloat(reserve!) + 1);
  });

  it("adjusts the shared node instead of declaring a second one", () => {
    // Fields.css owns `.fb-field-placeholder`; this file must only scope it,
    // so a copy of the shared rule here would be a fork of the mechanism.
    const local = rules(css).filter(
      (candidate) =>
        candidate.selectors.length === 1 && candidate.selectors[0] === ".fb-field-placeholder",
    );
    expect(local).toEqual([]);
  });
});
