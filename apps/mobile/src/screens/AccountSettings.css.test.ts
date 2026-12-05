import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./AccountSettings.css", import.meta.url), "utf8");
const flat = css.replace(/\s+/g, " ");

/**
 * The phone row's initial Verify action is a sibling of the display-only
 * settings row, not a nested interactive control. Later Telegram states keep
 * their steps under the row, so those states are untouched.
 */
describe("Phone number row trailing verification", () => {
  it("keeps the action beside the row and wraps it only when the pane cannot fit both", () => {
    expect(flat).toMatch(/\.fb-phone--inline-verify \{ display: flex; flex-direction: row; flex-wrap: wrap;/);
    expect(flat).toMatch(/\.fb-phone--inline-verify > \.fb-settings-row \{ flex: 1 1 10rem; min-width: 0; flex-wrap: wrap;/);
    expect(flat).toMatch(/\.fb-phone--inline-verify > \.fb-settings-row \.fb-settings-row-copy \{ flex: 1 1 7rem;/);
    expect(flat).toMatch(/\.fb-phone--inline-verify > \.fb-settings-row \.fb-settings-row-badge \{ margin-inline-start: auto;/);
    expect(flat).toMatch(/\.fb-phone--inline-verify \.fb-phone-verify \{ flex: none; margin-inline-start: auto;/);
    expect(flat).toMatch(/\.fb-phone--inline-verify \.fb-phone-verify \{ [^}]*min-height: 48px;/);
    expect(flat).toMatch(/\.fb-phone--inline-verify > \.fb-phone-actions \{ flex-basis: 100%;/);
  });

  it("wraps from the container width, never from a viewport breakpoint", () => {
    // The same page can sit in a wide window or a narrow overlay on a desktop,
    // so the wrap decision belongs to the pane, not the screen.
    expect(flat).not.toMatch(/@media \(max-width: 430px\)/);
  });
});
