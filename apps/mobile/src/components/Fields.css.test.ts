// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The report title's example elides instead of being cut mid-word.
 *
 * Chrome ignores overflow/text-overflow on ::placeholder, so the example is a
 * real node (TextField's `elidePlaceholder`) and the ellipsis must be declared
 * on that node. These assertions pin where the declaration lives: a field that
 * has not opted in must be unaffected, which is why no shared or element
 * selector may carry it. Rendered proof at 392px is a deployed-browser check
 * and is not claimed here.
 */
type Rule = { selectors: string[]; body: string };

const css = readFileSync(new URL("./Fields.css", import.meta.url), "utf8");

/** Flat rules: this file has no at-rules, so selector/body pairs are enough. */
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

describe("the example placeholder's ellipsis guard", () => {
  it("elides the example text on the opt-in node", () => {
    const text = rule(".fb-field-placeholder-text");
    expect(declaration(text, "overflow")).toBe("hidden");
    expect(declaration(text, "text-overflow")).toBe("ellipsis");
    expect(declaration(text, "white-space")).toBe("nowrap");
    expect(declaration(text, "min-width")).toBe("0");
  });

  it("lays the example over the input without taking its taps", () => {
    const node = rule(".fb-field-placeholder");
    expect(declaration(node, "position")).toBe("absolute");
    expect(declaration(node, "pointer-events")).toBe("none");
    expect(declaration(node, "align-items")).toBe("center");
  });

  it("declares elision nowhere else, so no shared field rule changes", () => {
    const eliding = rules(css)
      .filter((candidate) => /text-overflow\s*:\s*ellipsis/.test(candidate.body))
      .flatMap((candidate) => candidate.selectors)
      .sort();
    // .fb-select-value predates this change: the dropdown's chosen label.
    expect(eliding).toEqual([".fb-field-placeholder-text", ".fb-select-value"]);
  });
});
