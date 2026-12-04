// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { SETTINGS_INDEX, searchSettings } from "./settingsIndex";

describe("settingsIndex", () => {
  it("filters search by the same signed-in context as Settings rows", () => {
    expect(searchSettings("theme", { platform: "web", signedIn: false, capabilities: [] })).toEqual([]);
    expect(searchSettings("theme", { platform: "web", signedIn: true, capabilities: [] }).map(row => row.id))
      .toContain("appearance");
  });
  it("never offers the on-device model destinations to the web build", () => {
    // The local tools and their downloads exist only in the Android build, so a
    // web search must not surface a destination whose route redirects away.
    const web = { platform: "web" as const, signedIn: true, capabilities: [] };
    const android = { ...web, platform: "android" as const };
    for (const term of ["downloaded models", "local tools", "models"]) {
      const routes = searchSettings(term, web).map((row) => row.route);
      expect(routes).not.toContain("/settings/local-intelligence/downloads");
      expect(routes).not.toContain("/settings/local-intelligence");
    }
    expect(searchSettings("downloaded models", android).map((row) => row.id))
      .toContain("downloaded-models");
  });
  it("covers every settings row target from route_map.csv", () => {
    const routes = SETTINGS_INDEX.map((entry) => entry.route).sort();
    expect(routes).toEqual(
      [
        "/settings/about",
        "/profile",
        "/settings/account",
        "/settings/updates",
        "/settings/accessibility",
        // Device management (the consumer surface) postdates the
        // 2026-10-03 route map like the rows above.
        "/settings/devices",
        "/settings/ai",
        "/settings/ai/connections",
        "/settings/ai/privacy",
        "/settings/appearance",
        "/settings/diagnostics",
        // CF-010 (§6, §23): the feed layout preference is a settings
        // row like the others. It postdates the 2026-10-03 route map this test
        // was written against.
        "/settings/feed-layout",
        // Local intelligence (§1/§6) is the consumer owner of the
        // on-device local tools; it also postdates that route map.
        "/settings/local-intelligence",
        // The consumer AI screens added with the cloud-only Chat and the
        // local-download owner; they postdate that route map too.
        "/settings/local-intelligence/downloads",
        "/settings/ai/chat-models",
        "/settings/help",
        "/settings/notifications",
        "/settings/privacy",
        // The merged Chat row owns contact rules, backup and media uploads and
        // is indexed from the shared destination catalogue.
        "/settings/privacy/messages",
        "/settings/privacy/appeals",
        "/settings/privacy/blocked",
        "/settings/privacy/reports",
        "/settings/feedback",
        // The three consumer documents. They postdate the 2026-10-03 route map
        // this test was written against, like the local-intelligence rows.
        "/settings/terms",
        "/settings/privacy-policy",
        "/settings/community-guidelines",
        "/onboarding?replay=1",
      ].sort(),
    );
  });

  it("indexes every Settings-placed destination from the catalogue", () => {
    expect(SETTINGS_INDEX.some((entry) => entry.id === "chat-preferences")).toBe(true);
    expect(searchSettings("who can contact").map((entry) => entry.id)).toContain("chat-preferences");
  });

  it("finds the three legal documents by the words a reader would type", () => {
    expect(searchSettings("terms").map((r) => r.id)).toContain("terms");
    expect(searchSettings("guidelines").map((r) => r.id)).toContain("community-guidelines");
    expect(searchSettings("privacy policy").map((r) => r.id)).toContain("privacy-policy");
  });

  it("finds consumer safety and trust destinations without advertising restricted setup", () => {
    expect(searchSettings("blocked").map((r) => r.route)).toContain("/settings/privacy/blocked");
    expect(searchSettings("safety reports").map((r) => r.route)).toContain("/settings/privacy/reports");
    expect(searchSettings("feedback").map((r) => r.route)).toContain("/settings/feedback");
    expect(SETTINGS_INDEX.some((r) => typeof r.route === "string" && (
      r.route === "/settings/administrator" || r.route.startsWith("/settings/team") || r.route.startsWith("/settings/moderation")
    ))).toBe(false);
  });

  it("no longer offers recovered items now that it is a page, not a setting", () => {
    // Recovered sits beside My reports and Saved, so Settings search must not
    // advertise it or send the reader to a settings address for it.
    expect(SETTINGS_INDEX.map((entry) => entry.id)).not.toContain("recovered-items");
    for (const term of ["recovered", "recovery", "rating"]) {
      expect(searchSettings(term).map((row) => row.route), term).not.toContain("/recovered");
      expect(searchSettings(term).map((row) => row.id), term).not.toContain("recovered-items");
    }
  });

  it("matches alias terms from settings_search_index.csv", () => {
    // theme -> Appearance
    expect(searchSettings("theme").map((r) => r.id)).toContain("appearance");
    // text size -> Accessibility
    expect(searchSettings("text size").map((r) => r.id)).toContain("accessibility");
    // key -> Cloud connections
    expect(searchSettings("key").map((r) => r.id)).toContain("connections");
    // version/build -> About
    expect(searchSettings("version").map((r) => r.id)).toContain("about");
    // push -> Notifications
    expect(searchSettings("push").map((r) => r.id)).toContain("notifications");
    // photo quality -> merged Chat row
    expect(searchSettings("photo quality").map((r) => r.id)).toContain("chat-preferences");
    // backup -> merged Chat row
    expect(searchSettings("backup").map((r) => r.id)).toContain("chat-preferences");
  });

  it("finds device management by the words a reader would use", () => {
    expect(searchSettings("device").map((r) => r.id)).toContain("devices");
    expect(searchSettings("remove device").map((r) => r.id)).toContain("devices");
    expect(searchSettings("sign out").map((r) => r.id)).toContain("devices");
  });

  it("finds profile and existing sign-in controls without advertising 2FA", () => {
    for (const term of ["profile", "telegram", "mobile"]) {
      expect(searchSettings(term).map(row => row.route)).toContain("/profile");
    }
    for (const term of ["security", "password", "delete", "email"]) {
      expect(searchSettings(term).map(row => row.route)).toContain("/settings/account");
    }
    expect(searchSettings("2fa")).toEqual([]);
  });

  it("is case-insensitive and trims whitespace", () => {    expect(searchSettings("  THEME ").map((r) => r.id)).toContain("appearance");
    expect(searchSettings("Ai").map((r) => r.id)).toEqual(
      expect.arrayContaining(["ai", "connections"]),
    );
  });

  it("returns no matches for unknown terms", () => {
    expect(searchSettings("zxqv-nonexistent")).toEqual([]);
    expect(searchSettings("   ")).toEqual([]);
  });

  it("gives every result a real subtitle instead of repeating its section", () => {
    for (const result of searchSettings("a")) {
      expect(typeof result.description).toBe("string");
      expect((result.description as string).length).toBeGreaterThan(0);
    }
    // A row that only repeated the section name ("Chat / Chat") told the
    // reader nothing; the subtitle is the destination's own summary.
    const chat = searchSettings("chat").find((result) => result.id === "chat-preferences");
    expect(chat?.description).toBe("Who can contact you, chat backup and media uploads.");
  });

  it("groups entries under the W4 root structure", () => {
    const groups = new Map(SETTINGS_INDEX.map((entry) => [entry.id, entry.group]));
    expect(groups.has("account")).toBe(false);
    for (const id of ["appearance", "accessibility", "notifications"]) {
      expect(groups.get(id)).toBe("Preferences");
    }
    for (const id of ["ai", "connections"]) {
      expect(groups.get(id)).toBe("Intelligence");
    }
    expect(groups.get("privacy")).toBe("Privacy");
    // Contact rules, backup and media uploads share one Chat row.
    expect(groups.get("chat-preferences")).toBe("Chat");
    expect(groups.get("diagnostics")).toBe("Advanced");
    for (const id of ["help", "replay", "about"]) {
      expect(groups.get(id)).toBe("Help & about");
    }
  });
});
