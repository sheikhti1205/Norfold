// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ native: false }));
vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => platform.native },
}));

import {
  closeExternalWindow,
  openExternalWindow,
  reserveExternalWindow,
} from "./externalWindow";

function fakeWindow() {
  const replace = vi.fn();
  const close = vi.fn();
  return { replace, close, window: { location: { replace }, close } as unknown as Window };
}

afterEach(() => {
  vi.restoreAllMocks();
  platform.native = false;
});

describe("external window reservation", () => {
  it("reserves a tab on the web before the async work starts", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(fakeWindow().window);
    expect(reserveExternalWindow()).not.toBeNull();
    expect(open).toHaveBeenCalledWith("", "_blank");
  });

  it("keeps the native in-app browser instead of a tab", () => {
    platform.native = true;
    const open = vi.spyOn(window, "open");
    expect(reserveExternalWindow()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("navigates the reserved tab and never opens a second one", async () => {
    const reserved = fakeWindow();
    const fallback = vi.fn(async () => undefined);
    await openExternalWindow(reserved.window, "https://t.me/Norfold_auth_bot?start=abc", fallback);
    expect(reserved.replace).toHaveBeenCalledWith("https://t.me/Norfold_auth_bot?start=abc");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back to the opener when the browser refused the reservation", async () => {
    const fallback = vi.fn(async () => undefined);
    await openExternalWindow(null, "https://t.me/Norfold_auth_bot", fallback);
    expect(fallback).toHaveBeenCalledWith("https://t.me/Norfold_auth_bot");
  });

  it("falls back to the opener when the reader closed the reserved tab", async () => {
    const reserved = fakeWindow();
    reserved.replace.mockImplementation(() => {
      throw new Error("closed");
    });
    const fallback = vi.fn(async () => undefined);
    await openExternalWindow(reserved.window, "https://t.me/Norfold_auth_bot", fallback);
    expect(fallback).toHaveBeenCalledWith("https://t.me/Norfold_auth_bot");
  });

  it("survives closing a tab that is already gone", () => {
    const reserved = fakeWindow();
    reserved.close.mockImplementation(() => {
      throw new Error("closed");
    });
    expect(() => closeExternalWindow(reserved.window)).not.toThrow();
    expect(() => closeExternalWindow(null)).not.toThrow();
  });
});
