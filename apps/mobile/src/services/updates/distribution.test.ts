import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  native: false,
  registerPlugin: vi.fn(),
  bridge: { getDistribution: vi.fn() },
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => core.native },
  registerPlugin: core.registerPlugin,
}));

vi.mock("@capacitor/app-launcher", () => ({
  AppLauncher: { openUrl: vi.fn() },
}));

import { AppLauncher } from "@capacitor/app-launcher";
import {
  PLAY_STORE_MARKET_URL,
  PLAY_STORE_WEB_URL,
  openPlayListing,
  readDistribution,
  resetDistributionForTests,
  resolveDistribution,
} from "./distribution";

beforeEach(() => {
  resetDistributionForTests();
  core.native = false;
  core.registerPlugin.mockReset();
  core.registerPlugin.mockReturnValue(core.bridge);
  core.bridge.getDistribution.mockReset();
  vi.mocked(AppLauncher.openUrl).mockReset();
});

afterEach(() => {
  resetDistributionForTests();
});

describe("distribution facts", () => {
  it("gives the web build nothing to install and never touches a native bridge", async () => {
    expect(await readDistribution()).toEqual({ distribution: "web", selfUpdateEnabled: false });
    expect(core.registerPlugin).not.toHaveBeenCalled();
  });

  it("never lets a Play build self-update, even if the flag disagrees", async () => {
    core.native = true;
    core.bridge.getDistribution.mockResolvedValue({
      distribution: "play",
      selfUpdateEnabled: true,
    });
    expect(await readDistribution()).toEqual({ distribution: "play", selfUpdateEnabled: false });
  });

  it("keeps self-update for a direct build", async () => {
    core.native = true;
    core.bridge.getDistribution.mockResolvedValue({
      distribution: "direct",
      selfUpdateEnabled: true,
    });
    expect(await readDistribution()).toEqual({ distribution: "direct", selfUpdateEnabled: true });
  });

  it("treats an unreachable bridge as the direct behaviour those builds shipped with", async () => {
    core.native = true;
    core.bridge.getDistribution.mockRejectedValue(new Error("plugin not implemented"));
    expect(await readDistribution()).toEqual({ distribution: "direct", selfUpdateEnabled: true });
  });

  it("reads the native facts once per process", async () => {
    core.native = true;
    core.bridge.getDistribution.mockResolvedValue({
      distribution: "play",
      selfUpdateEnabled: false,
    });
    const first = await readDistribution();
    const second = await readDistribution();
    expect(second).toBe(first);
    expect(core.bridge.getDistribution).toHaveBeenCalledTimes(1);
  });

  it("fails closed when the payload is malformed", () => {
    expect(resolveDistribution(null, true)).toEqual({ distribution: "direct", selfUpdateEnabled: true });
    expect(resolveDistribution({ distribution: "play", selfUpdateEnabled: "yes" }, true)).toEqual({
      distribution: "play",
      selfUpdateEnabled: false,
    });
    expect(resolveDistribution({ distribution: "play" }, false)).toEqual({
      distribution: "web",
      selfUpdateEnabled: false,
    });
  });
});

describe("Play listing action", () => {
  it("opens the Play Store listing", async () => {
    vi.mocked(AppLauncher.openUrl).mockResolvedValue({ completed: true });
    await openPlayListing();
    expect(AppLauncher.openUrl).toHaveBeenCalledWith({ url: PLAY_STORE_MARKET_URL });
  });

  it("falls back to the web listing when the store cannot be launched", async () => {
    vi.mocked(AppLauncher.openUrl)
      .mockResolvedValueOnce({ completed: false })
      .mockResolvedValueOnce({ completed: true });
    await openPlayListing();
    expect(vi.mocked(AppLauncher.openUrl).mock.calls).toEqual([
      [{ url: PLAY_STORE_MARKET_URL }],
      [{ url: PLAY_STORE_WEB_URL }],
    ]);
  });

  it("falls back to the web listing when the bridge rejects", async () => {
    vi.mocked(AppLauncher.openUrl)
      .mockRejectedValueOnce(new Error("no activity"))
      .mockResolvedValueOnce({ completed: true });
    await openPlayListing();
    expect(vi.mocked(AppLauncher.openUrl).mock.calls).toEqual([
      [{ url: PLAY_STORE_MARKET_URL }],
      [{ url: PLAY_STORE_WEB_URL }],
    ]);
  });
});
