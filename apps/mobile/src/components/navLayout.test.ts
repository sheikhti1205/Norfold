// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE, saveAppearance, type NavLayout } from "../appearance";
import { COMPACT_MAX_PX } from "./responsive";
import { navRouteFor, resolveNavLayout, resolveNavLayoutForRoute, useNavLayout, useStoredNavLayout } from "./navLayout";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function storeNavLayout(navLayout: NavLayout) {
  localStorage.setItem(
    APPEARANCE_STORAGE_KEY,
    JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout }),
  );
}

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

describe("resolveNavLayout", () => {
  it("keeps a chosen rail on a narrow viewport (Shell renders the drawer)", () => {
    expect(resolveNavLayout("rail", false)).toBe("rail");
    expect(resolveNavLayout("auto", false)).toBe("bottom");
    expect(resolveNavLayout("bottom", false)).toBe("bottom");
  });

  it("honours a stored rail once the viewport is wide", () => {
    expect(resolveNavLayout("rail", true)).toBe("rail");
  });

  it("resolves Automatic to the rail on a wide viewport", () => {
    expect(resolveNavLayout("auto", true)).toBe("rail");
  });

  it("honours a stored bottom bar on wide viewports", () => {
    expect(resolveNavLayout("bottom", true)).toBe("bottom");
  });

  it("honours a stored top header on every viewport", () => {
    expect(resolveNavLayout("top", false)).toBe("top");
    expect(resolveNavLayout("top", true)).toBe("top");
  });
});

describe("navRouteFor", () => {
  it("names the chat list, active threads and everything else", () => {
    expect(navRouteFor("/chats")).toBe("chat-list");
    expect(navRouteFor("/chats/")).toBe("chat-list");
    // The legacy list address canonicalizes to /chats, so it classifies the
    // same way for the one commit it is visible.
    expect(navRouteFor("/connections")).toBe("chat-list");
    expect(navRouteFor("/connections/")).toBe("chat-list");
    expect(navRouteFor("/chats/thread-1")).toBe("chat-thread");
    expect(navRouteFor("/connections/thread-1")).toBe("chat-thread");
    expect(navRouteFor("/")).toBe("other");
    expect(navRouteFor("/my")).toBe("other");
  });
});

describe("resolveNavLayoutForRoute", () => {
  it("leaves Automatic at its own answer until the option is enabled", () => {
    expect(resolveNavLayoutForRoute("auto", false, "chat-list")).toBe("bottom");
    expect(resolveNavLayoutForRoute("auto", true, "chat-list")).toBe("rail");
    expect(resolveNavLayoutForRoute("auto", true, "chat-thread")).toBe("rail");
  });

  it("gives Automatic the top header in Chats once the option is enabled", () => {
    expect(resolveNavLayoutForRoute("auto", false, "chat-list", true)).toBe("top");
    expect(resolveNavLayoutForRoute("auto", true, "chat-list", true)).toBe("rail");
    expect(resolveNavLayoutForRoute("auto", true, "chat-thread", true)).toBe("rail");
  });

  it("keeps Automatic's responsive answer on routes outside Chats", () => {
    expect(resolveNavLayoutForRoute("auto", true, "other")).toBe("rail");
    expect(resolveNavLayoutForRoute("auto", false, "other")).toBe("bottom");
  });

  it("moves only Bottom to the top in Chats while the option is enabled", () => {
    expect(resolveNavLayoutForRoute("rail", false, "chat-list", true)).toBe("rail");
    expect(resolveNavLayoutForRoute("top", false, "chat-list", true)).toBe("top");
    expect(resolveNavLayoutForRoute("bottom", false, "chat-list", true)).toBe("top");
    expect(resolveNavLayoutForRoute("bottom", true, "chat-thread", true)).toBe("top");
    expect(resolveNavLayoutForRoute("bottom", true, "other", true)).toBe("bottom");
  });

  it("moves nothing once the option is off", () => {
    expect(resolveNavLayoutForRoute("rail", false, "chat-list", false)).toBe("rail");
    expect(resolveNavLayoutForRoute("bottom", false, "chat-list", false)).toBe("bottom");
    expect(resolveNavLayoutForRoute("bottom", true, "chat-thread", false)).toBe("bottom");
  });
});

describe("useNavLayout", () => {
  it("defaults to Automatic, which is the rail on a wide viewport", () => {
    setWidth(1024);
    const { result } = renderHook(() => useNavLayout());
    expect(result.current).toBe("rail");
  });

  it("defaults to Automatic, which is the bottom bar on a phone", () => {
    setWidth(COMPACT_MAX_PX - 1);
    const { result } = renderHook(() => useNavLayout());
    expect(result.current).toBe("bottom");
  });

  it("resolves a stored rail to the rail below the breakpoint", () => {
    setWidth(COMPACT_MAX_PX - 1);
    storeNavLayout("rail");
    const { result } = renderHook(() => useNavLayout());
    expect(result.current).toBe("rail");
  });

  it("resolves a stored rail to the rail at the breakpoint", () => {
    setWidth(COMPACT_MAX_PX);
    storeNavLayout("rail");
    const { result } = renderHook(() => useNavLayout());
    expect(result.current).toBe("rail");
  });

  it("resolves a stored top header on both viewports", () => {
    storeNavLayout("top");
    setWidth(COMPACT_MAX_PX - 1);
    expect(renderHook(() => useNavLayout()).result.current).toBe("top");
    cleanup();
    setWidth(COMPACT_MAX_PX);
    expect(renderHook(() => useNavLayout()).result.current).toBe("top");
  });

  it("leaves Automatic at the bottom bar in Chats by default", () => {
    setWidth(COMPACT_MAX_PX - 1);
    const { result } = renderHook(() => useNavLayout("/chats"));
    expect(result.current).toBe("bottom");
  });

  it("gives Automatic the top header in Chats once the switch is on", () => {
    setWidth(COMPACT_MAX_PX - 1);
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, topNavInChats: true, topNavInChatsChosen: true }),
    );
    const { result } = renderHook(() => useNavLayout("/chats"));
    expect(result.current).toBe("top");
  });

  it("keeps Automatic responsive away from Chats even when a pathname is given", () => {
    setWidth(COMPACT_MAX_PX);
    const { result } = renderHook(() => useNavLayout("/my"));
    expect(result.current).toBe("rail");
  });

  it("re-resolves Automatic when the viewport crosses the breakpoint, without a reload", () => {
    setWidth(COMPACT_MAX_PX - 1);
    const { result } = renderHook(() => useNavLayout());
    expect(result.current).toBe("bottom");
    setWidth(COMPACT_MAX_PX);
    act(() => window.dispatchEvent(new Event("resize")));
    expect(result.current).toBe("rail");
  });
});

describe("useStoredNavLayout", () => {
  it("reports the bottom bar for Chats while the option is off", () => {
    setWidth(COMPACT_MAX_PX - 1);
    const chats = renderHook(() => useStoredNavLayout("/chats"));
    expect(chats.result.current).toBe("bottom");
    cleanup();
    const other = renderHook(() => useStoredNavLayout("/my"));
    expect(other.result.current).toBe("bottom");
  });

  it("reports the top header for Chats once the switch is on", () => {
    setWidth(COMPACT_MAX_PX - 1);
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, topNavInChats: true, topNavInChatsChosen: true }),
    );
    const { result } = renderHook(() => useStoredNavLayout("/chats"));
    expect(result.current).toBe("top");
  });

  it("updates both layout readers when a Bottom user opts out", () => {
    setWidth(1024);
    const settings = {
      ...DEFAULT_APPEARANCE,
      navLayout: "bottom",
      navLayoutChosen: true,
      topNavInChats: true,
      topNavInChatsChosen: true,
    } as const;
    saveAppearance(settings);
    const { result } = renderHook(() => [useNavLayout("/chats/peer"), useStoredNavLayout("/chats/peer")]);
    expect(result.current).toEqual(["top", "top"]);
    act(() => saveAppearance({ ...settings, topNavInChats: false }));
    expect(result.current).toEqual(["bottom", "bottom"]);
  });

  it("keeps the legacy answer when no route is supplied", () => {
    setWidth(1024);
    const { result } = renderHook(() => useStoredNavLayout());
    expect(result.current).toBe("rail");
  });
});
