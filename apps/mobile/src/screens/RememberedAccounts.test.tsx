// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import type { PublicUser } from "@norfold/shared";
import { SignedOutEntry } from "./RememberedAccounts";
import { rememberAccount } from "../services/rememberedAccounts";

const KEY = "norfold.rememberedAccounts";

const USER: PublicUser = {
  id: "u1",
  username: "route-tester",
  email: "routes@test.example",
  phone: "+15550001111",
  emailVerified: true,
  phoneVerified: false,
  avatarUrl: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

const ALICE_AVATAR = "https://refabc.supabase.co/storage/v1/object/public/norfold-images/avatars/alice-id/alice.jpg";
const BOB_AVATAR = "https://lh3.googleusercontent.com/a/bob";

afterEach(() => { cleanup(); localStorage.clear(); });

describe("remembered accounts touch targets", () => {
  it("keeps the row, remove and switch controls at 48px minimum", () => {
    expect(rememberAccount(USER)).toBe(true);
    render(<MemoryRouter><SignedOutEntry /></MemoryRouter>);
    expect(screen.getByRole("button", { name: "Continue as route-tester, @route-tester" }).className).toContain("min-h-14");
    const remove = screen.getByRole("button", { name: "Remove route-tester, @route-tester from this device" });
    expect(remove.className).toContain("h-12");
    expect(remove.className).toContain("w-12");
    expect(screen.getByRole("button", { name: "Use another account" }).className).toContain("min-h-[48px]");
  });
});

describe("remembered account photos", () => {
  it("shows each account's own profile picture on its own row", () => {
    // Identical display names: the photo must follow the account ID, not the name.
    expect(rememberAccount({ ...USER, id: "alice-id", username: "alice-photo", displayName: "Same Name", email: "alice@test.example", avatarUrl: ALICE_AVATAR })).toBe(true);
    expect(rememberAccount({ ...USER, id: "bob-id", username: "bob-photo", displayName: "Same Name", email: "bob@test.example", avatarUrl: BOB_AVATAR })).toBe(true);
    render(<MemoryRouter><SignedOutEntry /></MemoryRouter>);

    const alice = within(screen.getByRole("button", { name: "Continue as Same Name, @alice-photo" }));
    const bob = within(screen.getByRole("button", { name: "Continue as Same Name, @bob-photo" }));
    expect(alice.getByTestId("user-avatar").querySelector("img")?.getAttribute("src")).toBe(ALICE_AVATAR);
    expect(bob.getByTestId("user-avatar").querySelector("img")?.getAttribute("src")).toBe(BOB_AVATAR);
  });

  it("keeps legacy and unusable-photo rows usable with the initials fallback", () => {
    localStorage.setItem(KEY, JSON.stringify({ version: 1, accounts: [
      { id: "legacy-id", username: "legacy", displayName: "Legacy Person",
        loginEmail: "legacy@test.example", lastUsedAt: Date.now() },
      { id: "invalid-id", username: "invalid", displayName: "Invalid Photo",
        loginEmail: "invalid@test.example", avatarUrl: "https://example.com/signed?token=private",
        lastUsedAt: Date.now() - 1 },
    ] }));
    render(<MemoryRouter><SignedOutEntry /></MemoryRouter>);

    const legacy = within(screen.getByRole("button", { name: "Continue as Legacy Person, @legacy" }));
    const invalid = within(screen.getByRole("button", { name: "Continue as Invalid Photo, @invalid" }));
    for (const row of [legacy, invalid]) {
      const avatar = row.getByTestId("user-avatar");
      expect(avatar.querySelector("img")).toBeNull();
      expect(avatar.textContent).not.toBe("");
    }
    expect(legacy.getByTestId("user-avatar").textContent).toBe("LP");
    expect(invalid.getByTestId("user-avatar").textContent).toBe("IP");
    expect(screen.getByRole("button", { name: "Remove Legacy Person, @legacy from this device" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove Invalid Photo, @invalid from this device" })).toBeTruthy();
  });
});
