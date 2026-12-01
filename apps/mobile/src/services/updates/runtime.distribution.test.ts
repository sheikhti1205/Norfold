import { afterEach, describe, expect, it, vi } from "vitest";

const distribution = vi.hoisted(() => ({
  facts: { distribution: "play" as "play" | "direct", selfUpdateEnabled: false },
}));

vi.mock("./distribution", () => ({
  readDistribution: async () => distribution.facts,
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => true },
  registerPlugin: () => ({}),
}));

import { checkForUpdates, resetUpdateController, updateController } from "./runtime";

afterEach(() => {
  resetUpdateController();
});

describe("update checks by distribution", () => {
  it("never reads the catalogue in a Play build", async () => {
    distribution.facts = { distribution: "play", selfUpdateEnabled: false };
    const check = vi.spyOn(updateController(), "check");
    const snapshot = await checkForUpdates(true);
    expect(check).not.toHaveBeenCalled();
    expect(snapshot).toBe(updateController().getSnapshot());
  });

  it("still checks in a direct build", async () => {
    distribution.facts = { distribution: "direct", selfUpdateEnabled: true };
    const check = vi
      .spyOn(updateController(), "check")
      .mockResolvedValue(updateController().getSnapshot());
    await checkForUpdates(true);
    expect(check).toHaveBeenCalledWith(true);
  });
});
