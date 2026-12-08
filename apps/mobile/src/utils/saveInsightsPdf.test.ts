// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({
  isNative: false,
  saveCalls: [] as { name: string; mime: string; base64: string }[],
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => native.isNative },
  registerPlugin: () => ({
    saveDocument: async (input: { name: string; mime: string; base64: string }) => {
      native.saveCalls.push(input);
      return { saved: true, name: input.name };
    },
  }),
}));

import { saveInsightsPdf, toBase64 } from "./saveInsightsPdf";

afterEach(() => {
  vi.restoreAllMocks();
  native.isNative = false;
  native.saveCalls.length = 0;
});

describe("toBase64", () => {
  it("round-trips every byte value", () => {
    const bytes = new Uint8Array([0, 1, 127, 128, 254, 255]);
    const decoded = atob(toBase64(bytes));
    expect([...decoded].map((char) => char.charCodeAt(0))).toEqual([...bytes]);
  });
});

describe("saveInsightsPdf", () => {
  beforeEach(() => {
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: vi.fn(() => "blob:pdf") });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  });

  it("hands the bytes to the native bridge on a device", async () => {
    native.isNative = true;
    const outcome = await saveInsightsPdf(new Uint8Array([37, 80, 68, 70]), "report.pdf");
    expect(outcome).toEqual({ status: "saved", name: "report.pdf" });
    expect(native.saveCalls).toHaveLength(1);
    const call = native.saveCalls[0];
    if (!call) throw new Error("native bridge was not called");
    expect(call).toMatchObject({ name: "report.pdf", mime: "application/pdf" });
    expect(atob(call.base64)).toBe("%PDF");
  });

  it("downloads a typed file in the browser", async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const outcome = await saveInsightsPdf(new Uint8Array([37, 80, 68, 70]), "report.pdf");
    expect(outcome).toEqual({ status: "downloaded", name: "report.pdf" });
    expect(click).toHaveBeenCalledTimes(1);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    expect(native.saveCalls).toHaveLength(0);
  });
});
