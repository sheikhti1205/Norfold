// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import type { PublicUser } from "@norfold/shared";
import { readRememberedAccounts, rememberAccount, refreshRememberedAccount, removeRememberedAccount, subscribeRememberedAccounts } from "./rememberedAccounts";

const KEY = "norfold.rememberedAccounts";
const user = (id = "account-a"): PublicUser => ({ id, username: `person_${id}`, displayName: "A Person", email: `${id}@example.com`, phone: "private-phone", emailVerified: true, phoneVerified: false, avatarUrl: "https://example.com/signed?token=private", createdAt: "2026-01-01" });
const storageAvatar = (id = "account-a", file = "photo.jpg") => `https://refabc.supabase.co/storage/v1/object/public/norfold-images/avatars/${id}/${file}`;
const googleAvatar = "https://lh3.googleusercontent.com/a/photo";
beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

it("retains only explicitly projected presentation metadata after consent", () => {
  expect(rememberAccount({ ...user(), password: "private-password", access_token: "private-token" } as PublicUser)).toBe(true);
  expect(readRememberedAccounts()).toEqual([expect.objectContaining({ id: "account-a", username: "person_account-a", displayName: "A Person", loginEmail: "account-a@example.com", maskedEmail: "a…@example.com" })]);
  const saved = localStorage.getItem(KEY)!;
  expect(saved).not.toMatch(/private-|phone|password|token|avatarUrl|createdAt|emailVerified/);
});

it("does not silently remember a new identity during login or restore", () => {
  refreshRememberedAccount(user());
  expect(readRememberedAccounts()).toEqual([]);
  rememberAccount(user());
  refreshRememberedAccount({ ...user(), displayName: "Changed name" });
  expect(readRememberedAccounts()[0]?.displayName).toBe("Changed name");
});

it("updates one identity, bounds the list and keeps most recently used first", () => {
  for (let i = 0; i < 12; i++) rememberAccount(user(`account-${i}`));
  expect(readRememberedAccounts()).toHaveLength(6);
  expect(readRememberedAccounts()[0]?.id).toBe("account-11");
  rememberAccount({ ...user("account-10"), username: "updated" });
  expect(readRememberedAccounts()[0]?.username).toBe("updated");
  expect(readRememberedAccounts().filter(a => a.id === "account-10")).toHaveLength(1);
});

it("removes only the chosen metadata and never shared downloads or session owners", () => {
  rememberAccount(user()); rememberAccount(user("account-b"));
  localStorage.setItem("model-download", "retained");
  expect(removeRememberedAccount("account-a")).toBe(true);
  expect(readRememberedAccounts().map(a => a.id)).toEqual(["account-b"]);
  expect(localStorage.getItem("model-download")).toBe("retained");
});

it.each(["broken", '{"version":99,"accounts":[]}', '{"version":1,"accounts":[null,{"id":"x"}]}', "x".repeat(65000)])("ignores malformed or oversized storage", raw => {
  localStorage.setItem(KEY, raw);
  expect(readRememberedAccounts()).toEqual([]);
});

it("revalidates persisted identities and drops unrecognized fields on read", () => {
  rememberAccount(user());
  const stored = JSON.parse(localStorage.getItem(KEY)!);
  stored.accounts[0].password = "injected";
  stored.accounts.push({ ...stored.accounts[0], id: "bad\nidentity" });
  localStorage.setItem(KEY, JSON.stringify(stored));
  expect(readRememberedAccounts()).toHaveLength(1);
  expect(JSON.stringify(readRememberedAccounts())).not.toContain("injected");
});

it("signals same-tab updates and relevant cross-tab changes, then unsubscribes", () => {
  const listener = vi.fn(); const unsubscribe = subscribeRememberedAccounts(listener);
  rememberAccount(user()); expect(listener).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  expect(listener).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
  expect(listener).toHaveBeenCalledTimes(2);
  unsubscribe(); removeRememberedAccount("account-a");
  expect(listener).toHaveBeenCalledTimes(2);
});

it("degrades safely when browser storage is unavailable without pretending a write succeeded", () => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
  expect(rememberAccount(user())).toBe(false);
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
  expect(readRememberedAccounts()).toEqual([]);
});

it("does not certify a destructive removal or overwrite siblings when storage cannot be read", () => {
  rememberAccount(user());
  const read = Storage.prototype.getItem;
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
    if (key === KEY) throw new Error("read denied");
    return read.call(this, key);
  });
  expect(readRememberedAccounts()).toEqual([]); // Presentation remains forgiving.
  expect(removeRememberedAccount("account-a")).toBe(false);
  expect(rememberAccount(user("account-b"))).toBe(false);
});

it("round-trips the account's own public profile photo", () => {
  expect(rememberAccount({ ...user(), avatarUrl: ` ${storageAvatar()} ` })).toBe(true);
  expect(readRememberedAccounts()[0]?.avatarUrl).toBe(storageAvatar());
  expect(JSON.parse(localStorage.getItem(KEY)!).accounts[0].avatarUrl).toBe(storageAvatar());
  rememberAccount({ ...user(), avatarUrl: googleAvatar });
  expect(readRememberedAccounts()[0]?.avatarUrl).toBe(googleAvatar);
});

it("keeps a legacy version-1 record readable without a photo", () => {
  localStorage.setItem(KEY, JSON.stringify({ version: 1, accounts: [{
    id: "legacy", username: "old_user", displayName: "Old User",
    loginEmail: "legacy@example.com", lastUsedAt: Date.now(),
  }] }));
  const [account] = readRememberedAccounts();
  expect(account).toEqual(expect.objectContaining({ id: "legacy", username: "old_user" }));
  expect(account?.avatarUrl).toBeUndefined();
  expect(removeRememberedAccount("legacy")).toBe(true);
});

it.each([
  { label: "non-https", url: "http://refabc.supabase.co/storage/v1/object/public/norfold-images/avatars/account-a/photo.jpg" },
  { label: "another account's object", url: storageAvatar("account-b") },
  { label: "lookalike host", url: "https://refabc.supabase.co.evil.com/storage/v1/object/public/norfold-images/avatars/account-a/photo.jpg" },
  { label: "multi-label supabase host", url: "https://a.b.supabase.co/storage/v1/object/public/norfold-images/avatars/account-a/photo.jpg" },
  { label: "foreign bucket", url: "https://refabc.supabase.co/storage/v1/object/public/other-bucket/avatars/account-a/photo.jpg" },
  { label: "dot traversal", url: "https://refabc.supabase.co/storage/v1/object/public/norfold-images/avatars/account-a/../account-b/photo.jpg" },
  { label: "encoded traversal", url: "https://refabc.supabase.co/storage/v1/object/public/norfold-images/avatars/account-a/%2e%2e/photo.jpg" },
  { label: "bare prefix", url: "https://refabc.supabase.co/storage/v1/object/public/norfold-images/avatars/account-a/" },
  { label: "lookalike google host", url: "https://googleusercontent.com.evil.com/a/photo" },
  { label: "unrelated host", url: "https://cdn.example.com/photo.jpg" },
  { label: "signed token URL", url: "https://example.com/signed?token=private" },
  { label: "oversized", url: `https://lh3.googleusercontent.com/a/${"x".repeat(2100)}` },
  { label: "Google URL with userinfo", url: "https://user:pass@lh3.googleusercontent.com/a/photo" },
  { label: "Google URL with query token", url: "https://lh3.googleusercontent.com/a/photo?token=private" },
  { label: "Google URL with fragment", url: "https://lh3.googleusercontent.com/a/photo#private" },
  { label: "app object URL with userinfo", url: storageAvatar().replace("https://", "https://user:pass@") },
  { label: "app object URL with query token", url: `${storageAvatar()}?token=private` },
  { label: "app object URL with fragment", url: `${storageAvatar()}#private` },
])("drops only an unusable photo, never the account: $label", ({ url }) => {
  expect(rememberAccount({ ...user(), avatarUrl: url })).toBe(true);
  expect(readRememberedAccounts()).toEqual([expect.objectContaining({ id: "account-a" })]);
  expect(readRememberedAccounts()[0]?.avatarUrl).toBeUndefined();
  expect(localStorage.getItem(KEY)).not.toMatch(/token=|user:pass@|#private/);
});

it("keeps each photo with its own account through refresh and removal", () => {
  rememberAccount({ ...user("account-a"), avatarUrl: storageAvatar("account-a") });
  rememberAccount({ ...user("account-b"), avatarUrl: googleAvatar });
  const photo = (id: string) => readRememberedAccounts().find(a => a.id === id)?.avatarUrl;
  expect(photo("account-a")).toBe(storageAvatar("account-a"));
  expect(photo("account-b")).toBe(googleAvatar);

  // A profile refresh updates the matching row only.
  refreshRememberedAccount({ ...user("account-a"), avatarUrl: storageAvatar("account-a", "second.jpg") });
  expect(photo("account-a")).toBe(storageAvatar("account-a", "second.jpg"));
  expect(photo("account-b")).toBe(googleAvatar);

  // Removing the photo clears it; a sibling keeps its own.
  refreshRememberedAccount({ ...user("account-a"), avatarUrl: null });
  expect(photo("account-a")).toBeUndefined();
  expect(photo("account-b")).toBe(googleAvatar);

  // A refresh never opts an unremembered account in.
  refreshRememberedAccount({ ...user("account-c"), avatarUrl: storageAvatar("account-c") });
  expect(readRememberedAccounts().map(a => a.id).sort()).toEqual(["account-a", "account-b"]);

  // Another account's photo URL is not imported onto a row.
  rememberAccount({ ...user("account-b"), avatarUrl: storageAvatar("account-a") });
  expect(readRememberedAccounts().find(a => a.id === "account-b")?.avatarUrl).toBeUndefined();

  // Removing the row removes its photo reference with it.
  expect(removeRememberedAccount("account-a")).toBe(true);
  expect(readRememberedAccounts().map(a => a.id)).toEqual(["account-b"]);
});
