// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * The model row is a settings row with one trailing control. Its indeterminate
 * verification mark is the only motion it adds, so the effective motion
 * preference has to stop it on both arms: the OS setting and the persisted
 * `html.fb-reduce-motion` override.
 */
const css = readFileSync(new URL("./DownloadedModels.css", import.meta.url), "utf8");

function reducedMotionBlocks(): string[] {
  return [...css.matchAll(/@media \(prefers-reduced-motion: reduce\)\s*\{([^}]*)\}/g)].map(
    (match) => match[1]!,
  );
}

describe("downloaded model row motion contract", () => {
  it("keeps the verification mark still under the OS preference", () => {
    const guarded = reducedMotionBlocks().some((block) =>
      /\.fb-model-row-spin\s*\{[^}]*animation:\s*none;/.test(block),
    );
    expect(guarded).toBe(true);
  });

  it("keeps it still under the persisted reduced-motion override", () => {
    expect(css).toMatch(/html\.fb-reduce-motion\s+\.fb-model-row-spin\s*\{[^}]*animation:\s*none;/);
  });

  it("never hardcodes a colour", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/\brgba?\(/i);
  });
});
