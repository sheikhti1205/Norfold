// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { emailConfirmationRedirect } from "./auth";

const { native } = vi.hoisted(() => ({ native: { value: false } }));
vi.mock("@capacitor/core", () => ({
  Capacitor: {
    isNativePlatform: () => native.value,
    getPlatform: () => (native.value ? "android" : "web"),
  },
}));

describe("emailConfirmationRedirect", () => {
  beforeEach(() => { native.value = false; });

  it("returns the confirm link to the browser origin's callback route", () => {
    expect(emailConfirmationRedirect()).toBe(`${window.location.origin}/auth/callback`);
    expect(new URL(emailConfirmationRedirect()).pathname).toBe("/auth/callback");
  });

  it("keeps the canonical App Link callback on a native shell", () => {
    native.value = true;
    expect(emailConfirmationRedirect()).toBe("https://findbackapp.social/auth/callback");
  });
});
