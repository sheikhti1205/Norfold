import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./Profile.css", import.meta.url), "utf8");
const flat = css.replace(/\s+/g, " ");

/**
 * The connected-account labels must stay on one line
 * at every width. The first repair gave every Profile row's title priority over
 * its value, which stopped long settings descriptions from shrinking and made
 * the page scroll horizontally at 320dp. These checks keep that exception on
 * the four connected rows and keep the full phone number visible there.
 */
describe("Profile connected-account row layout", () => {
  it("gives the title priority only on the connected rows", () => {
    expect(flat).toMatch(
      /\.fb-profile \.fb-settings-row\.fb-profile-account-row \.fb-settings-row-copy \{ flex: 1 0 auto;/,
    );
    expect(flat).not.toMatch(/\.fb-profile \.fb-settings-row-copy \{ flex: 1 0 auto;/);
  });

  it("keeps the full phone number by dropping the redundant chevron below 340px", () => {
    const narrow = flat.slice(flat.indexOf("@media (max-width: 340px)"));
    expect(narrow).toMatch(
      /\.fb-profile \.fb-settings-row\.fb-profile-account-row \.fb-settings-chevron \{ display: none;/,
    );
  });

  it("keeps connected rows on one line below 480px without hiding the title", () => {
    const phone = flat.slice(flat.indexOf("@media (max-width: 480px)"), flat.indexOf("@media (max-width: 360px)"));
    expect(phone).toMatch(/flex-wrap: nowrap/);
    expect(phone).toMatch(/text-overflow: ellipsis/);
    expect(phone).toMatch(/\.fb-settings-row-title \{ white-space: nowrap;/);
  });
});

describe("Profile inline editor and portrait controls", () => {
  it("styles the identity editor as a settings group with save/cancel actions", () => {
    expect(flat).toMatch(/\.fb-profile-identity-form \{ display: flex; flex-direction: column;/);
    expect(flat).toMatch(/\.fb-profile-identity-actions \{ display: flex; flex-wrap: wrap;/);
    expect(flat).toMatch(/\.fb-profile-identity-count \{/);
  });

  it("keeps preview, progress, error and removal beside the portrait", () => {
    expect(flat).toMatch(/\.fb-profile-portrait-editor \{ display: flex; flex-direction: column;/);
    expect(flat).toMatch(/\.fb-profile-portrait-status \{/);
    expect(flat).toMatch(/\.fb-profile-portrait-remove \{/);
    expect(flat).toMatch(/\.fb-profile-portrait-error \{/);
  });

  it("keeps the camera button's 48px hit area while it is a real button", () => {
    expect(flat).toMatch(/\.fb-profile-portrait-edit \{ position: absolute;/);
    expect(flat).toMatch(/\.fb-profile-portrait-edit \{ [^}]*padding: 0;/);
    expect(flat).toMatch(/\.fb-profile-portrait-edit::after \{ content: ""; position: absolute; inset: -8px;/);
  });
});
