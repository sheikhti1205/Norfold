// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { migrateLegacyHashUrl } from "./legacyHashUrl";

const origin = "https://findbackapp.social";

function migrate(hash: string, search = "") {
  const replace = vi.fn();
  const target = migrateLegacyHashUrl({ hash, origin, search }, replace);
  return { target, replace };
}

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("legacy hash URL migration", () => {
  it("turns a hash route into its path", () => {
    const { target, replace } = migrate("#/settings");
    expect(target).toBe("/settings");
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith("/settings");
  });

  it("keeps the route's own query", () => {
    expect(migrate("#/search?q=a").target).toBe("/search?q=a");
  });

  it("keeps a page fragment that follows the route query", () => {
    expect(migrate("#/notifications?filter=all#older").target).toBe("/notifications?filter=all#older");
  });

  it("turns a bare hash root into the path and keeps the outer query", () => {
    expect(migrate("#/", "?q=outer").target).toBe("/?q=outer");
  });

  it("does not append the outer query twice when the route has its own", () => {
    expect(migrate("#/search?q=inner", "?q=outer").target).toBe("/search?q=inner");
  });

  it("leaves a page anchor untouched", () => {
    const { target, replace } = migrate("#detail-activity");
    expect(target).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it("leaves an ordinary path untouched", () => {
    const { target, replace } = migrate("");
    expect(target).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  });

  it("rewrites the live address by default", () => {
    window.history.replaceState(null, "", "/?q=outer#/search?q=inner");
    expect(migrateLegacyHashUrl()).toBe("/search?q=inner");
    expect(window.location.pathname).toBe("/search");
    expect(window.location.search).toBe("?q=inner");
    expect(window.location.hash).toBe("");
  });
});
