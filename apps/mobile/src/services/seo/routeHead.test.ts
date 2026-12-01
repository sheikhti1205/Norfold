// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyRouteHead, resolveRouteHead } from "./routeHead";

const ORIGIN = "https://example.test";

describe("resolveRouteHead", () => {
  it("indexes the home page with a self-referencing canonical", () => {
    const head = resolveRouteHead("/", ORIGIN);
    expect(head.robots).toBe("index,follow");
    expect(head.canonical).toBe("https://example.test/");
  });

  it("keeps each legal and deletion page indexable under its own canonical", () => {
    for (const path of ["/privacy", "/terms", "/community-guidelines", "/delete-account"]) {
      const head = resolveRouteHead(path, ORIGIN);
      expect(head.robots).toBe("index,follow");
      expect(head.canonical).toBe(`${ORIGIN}${path}`);
      expect(head.title).not.toBe("Norfold");
      expect(head.description).toBeTruthy();
    }
  });

  it("keeps reports, profiles and app screens out of search", () => {
    for (const path of ["/posts/abc", "/u/Admin", "/shared/abc", "/my", "/chats", "/settings"]) {
      const head = resolveRouteHead(path, ORIGIN);
      expect(head.robots).toBe("noindex,nofollow");
      expect(head.canonical).toBeNull();
    }
  });

  it("ignores a query, a hash and a trailing slash", () => {
    expect(resolveRouteHead("/privacy/?x=1#top", ORIGIN).canonical).toBe(`${ORIGIN}/privacy`);
  });
});

describe("applyRouteHead", () => {
  it("writes a self canonical for a public page", () => {
    applyRouteHead(resolveRouteHead("/privacy", ORIGIN));
    expect(document.title).toBe("Privacy policy · Norfold");
    expect(document.head.querySelector('link[rel="canonical"]')?.getAttribute("href"))
      .toBe(`${ORIGIN}/privacy`);
    expect(document.head.querySelector('meta[name="robots"]')?.getAttribute("content"))
      .toBe("index,follow");
  });

  it("drops the canonical and the description on a non-indexable route", () => {
    applyRouteHead(resolveRouteHead("/posts/1", ORIGIN));
    expect(document.head.querySelector('meta[name="robots"]')?.getAttribute("content"))
      .toBe("noindex,nofollow");
    expect(document.head.querySelector('link[rel="canonical"]')).toBeNull();
    expect(document.head.querySelector('meta[name="description"]')).toBeNull();
  });
});
