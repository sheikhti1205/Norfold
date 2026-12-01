// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  native: false,
  platform: "web" as string,
  capacitor: {} as {
    isNativePlatform?: () => boolean;
    getPlatform?: () => string;
  },
  bridge: {
    isImmersive: vi.fn(),
    setImmersive: vi.fn(),
    setBarAppearance: vi.fn(),
  },
  registerPlugin: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: m.capacitor,
  registerPlugin: (name: string) => m.registerPlugin(name),
}));

import {
  isImmersiveSupported,
  readImmersive,
  resetSystemBarsForTests,
  syncAppearance,
  writeImmersive,
} from "./systemBars";

beforeEach(() => {
  m.native = false;
  m.platform = "web";
  m.capacitor.isNativePlatform = () => m.native;
  m.capacitor.getPlatform = () => m.platform;
  m.registerPlugin.mockReset();
  m.registerPlugin.mockReturnValue(m.bridge);
  m.bridge.isImmersive.mockReset();
  m.bridge.setImmersive.mockReset();
  m.bridge.setBarAppearance.mockReset();
  resetSystemBarsForTests();
});

describe("system bars bridge", () => {
  it("is web-safe: no bridge is registered or invoked in a browser", async () => {
    expect(isImmersiveSupported()).toBe(false);
    await expect(readImmersive()).resolves.toBeNull();
    await expect(writeImmersive(false)).resolves.toBeNull();
    await expect(syncAppearance(true)).resolves.toBeNull();
    expect(m.registerPlugin).not.toHaveBeenCalled();
    expect(m.bridge.isImmersive).not.toHaveBeenCalled();
    expect(m.bridge.setImmersive).not.toHaveBeenCalled();
    expect(m.bridge.setBarAppearance).not.toHaveBeenCalled();
  });

  it("reads the native immersive value", async () => {
    m.native = true;
    m.platform = "android";
    m.bridge.isImmersive.mockResolvedValue({ enabled: false });
    expect(isImmersiveSupported()).toBe(true);
    await expect(readImmersive()).resolves.toBe(false);
    expect(m.registerPlugin).toHaveBeenCalledWith("NorfoldSystemBars");
  });

  it("writes the requested boolean and returns what native applied", async () => {
    m.native = true;
    m.platform = "android";
    m.bridge.setImmersive.mockResolvedValue({ enabled: false });
    await expect(writeImmersive(false)).resolves.toBe(false);
    expect(m.bridge.setImmersive).toHaveBeenCalledWith({ enabled: false });
  });

  it("pushes the resolved background and returns what native applied", async () => {
    m.native = true;
    m.platform = "android";
    m.bridge.setBarAppearance.mockResolvedValue({ darkBackground: true });
    await expect(syncAppearance(true)).resolves.toBe(true);
    expect(m.bridge.setBarAppearance).toHaveBeenCalledWith({ darkBackground: true });

    m.bridge.setBarAppearance.mockResolvedValue({ darkBackground: false });
    await expect(syncAppearance(false)).resolves.toBe(false);
    expect(m.bridge.setBarAppearance).toHaveBeenLastCalledWith({ darkBackground: false });
  });

  it("never throws into React when the bridge fails or answers nothing", async () => {
    m.native = true;
    m.platform = "android";
    m.bridge.isImmersive.mockRejectedValue(new Error("missing"));
    m.bridge.setImmersive.mockResolvedValue({});
    m.bridge.setBarAppearance.mockResolvedValue({});
    await expect(readImmersive()).resolves.toBeNull();
    await expect(writeImmersive(true)).resolves.toBeNull();
    await expect(syncAppearance(true)).resolves.toBeNull();

    m.bridge.setBarAppearance.mockRejectedValue(new Error("missing"));
    await expect(syncAppearance(false)).resolves.toBeNull();
  });

  it("resolves off the native path when the Capacitor probe is missing", async () => {
    m.native = true;
    m.platform = "android";
    delete m.capacitor.isNativePlatform;
    delete m.capacitor.getPlatform;
    await expect(syncAppearance(true)).resolves.toBeNull();
    expect(isImmersiveSupported()).toBe(false);
    expect(m.registerPlugin).not.toHaveBeenCalled();
    expect(m.bridge.setBarAppearance).not.toHaveBeenCalled();
  });
});