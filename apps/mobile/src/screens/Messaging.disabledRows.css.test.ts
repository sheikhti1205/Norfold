// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Conversation-info rows that cannot be used must look that way, in the wide
 * details pane and the compact sheet alike, without fading the words into an
 * unreadable tint. These are declaration assertions: rendered contrast is a
 * browser measurement, and the suite only pins the contract that makes the
 * treatment uniform (one scoped rule, its own surface, ink left alone).
 */
const css = readFileSync(new URL("./Messaging.css", import.meta.url), "utf8");
const flat = css.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\s+/g, " ");

/** Declarations of the block whose selector text starts with `needle`. */
function block(needle: string): string {
  const at = flat.indexOf(needle);
  expect(at, `no rule for ${needle}`).toBeGreaterThanOrEqual(0);
  const open = flat.indexOf("{", at);
  const close = flat.indexOf("}", open);
  expect(open, `no block for ${needle}`).toBeGreaterThanOrEqual(0);
  return flat.slice(open + 1, close);
}

describe("disabled conversation-info rows", () => {
  it("replaces the primitive's half-opacity fade with one scoped surface", () => {
    const rule = block(".fb-chat-sheet .fb-chat-info-row:disabled");
    // The row itself stays fully opaque; the disabled state is carried by the
    // tinted surface and the muted decoration, not by fading the label.
    expect(rule).toMatch(/opacity:\s*1;/);
    expect(rule).toMatch(/background:\s*color-mix\(in srgb, var\(--fb-on-surface\) 6%/);
    expect(rule).toMatch(/cursor:\s*not-allowed;/);
    // Every call site shares it: the compact sheet, the wide pane, the mute
    // switch row and the transient Block/"Checking…" button.
    for (const selector of [
      ".fb-chat-details .fb-chat-info-row:disabled",
      ".fb-chat-sheet .fb-settings-row:disabled",
      ".fb-chat-details .fb-settings-row:disabled",
      ".fb-chat-info-block button:disabled",
    ]) {
      expect(rule, selector).toBeTruthy();
      expect(flat).toContain(selector);
    }
  });

  it("keeps label ink and dims only the non-text decoration", () => {
    const rule = block(".fb-chat-sheet .fb-chat-info-row:disabled");
    // No `color:` declaration: the label keeps the token it has when enabled,
    // which is what keeps the text above 4.5:1 on the tinted surface.
    expect(rule).not.toMatch(/(?:^|;|\s)color\s*:/);
    const decoration = block(".fb-chat-sheet .fb-chat-info-row:disabled > svg");
    expect(decoration).toMatch(/opacity:\s*\.55;/);
    // The switch's track and icon dim; its title span does not.
    expect(flat).toContain(".fb-chat-sheet .fb-settings-row:disabled .fb-setting-icon");
    expect(flat).toContain(".fb-chat-sheet .fb-settings-row:disabled .fb-switch-track");
    // The block's own icon dims while its button is unavailable.
    expect(flat).toContain(".fb-chat-info-block:has(button:disabled) > svg");
  });

  it("beats the settings primitive's disabled opacity by scoping to the chat surface", () => {
    const settings = readFileSync(new URL("../components/settings/settings.css", import.meta.url), "utf8");
    expect(settings).toMatch(/\.fb-settings-row:disabled[^{]*\{[^}]*opacity:\s*0\.5/);
    // Two chat-scoped classes outrank the primitive's one class plus :disabled,
    // so the mute row cannot inherit the faded 0.5 treatment.
    expect(flat).toContain(".fb-chat-sheet .fb-settings-row[aria-disabled=\"true\"]");
    expect(flat).toContain(".fb-chat-details .fb-settings-row[aria-disabled=\"true\"]");
  });
});
