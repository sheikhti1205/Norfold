// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Reduced motion has two arms. The first is the OS setting, read through
 * `prefers-reduced-motion`. The second is the reader's own choice in Appearance,
 * which the appearance layer persists as `html.fb-reduce-motion`
 * (`services/appearance.ts`). A stylesheet that honours one arm and not the
 * other leaves a reader who turned motion down inside the app still animating
 * on a phone whose OS setting allows it — the exact case the override exists
 * for.
 *
 * This is a whole-app invariant rather than a per-surface one: it walks every
 * stylesheet under `src` and fails on the first one that guards motion for a
 * single arm. It names the file, so the fix is local and obvious.
 */
const SRC = fileURLToPath(new URL("..", import.meta.url));

function stylesheets(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...stylesheets(full));
    } else if (entry.name.endsWith(".css")) {
      found.push(full);
    }
  }
  return found;
}

const files = stylesheets(SRC).map((path) => ({
  path,
  name: relative(SRC, path),
  css: readFileSync(path, "utf8"),
}));

const guarded = files.filter((file) => file.css.includes("prefers-reduced-motion"));
const singleArm = guarded.filter((file) => !file.css.includes("fb-reduce-motion"));

describe("reduced-motion parity", () => {
  it("checks a plausible number of stylesheets", () => {
    // A broken walk would pass the parity check by finding nothing.
    expect(files.length).toBeGreaterThan(50);
    expect(guarded.length).toBeGreaterThan(20);
  });

  it("honours both arms wherever it honours either", () => {
    expect(singleArm.map((file) => file.name)).toEqual([]);
  });
});
