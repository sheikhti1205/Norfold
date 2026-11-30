// @vitest-environment jsdom
/**
 * Boot reconciliation: a browser whose local switch is on and whose subscription
 * is live must get its server row back without touching the toggle. These tests
 * pin the guard order — opt-in, then permission, then an existing subscription —
 * and that boot can never become a second way to grant permission or subscribe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  register: vi.fn(async (_subscription: unknown) => {}),
  getRegistration: vi.fn(),
  getSubscription: vi.fn(),
  subscribe: vi.fn(),
}));

vi.mock("@capacitor/core", () => ({
  Capacitor: { isNativePlatform: () => false, getPlatform: () => "web" },
}));

vi.mock("./webPushTokens", () => ({
  registerWebPushSubscription: (subscription: unknown) => hoisted.register(subscription),
  unregisterWebPushSubscription: vi.fn(async () => 0),
}));

import { reconcileWebPush, webPushEnabled } from "./webPush";

const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const OPT_IN_KEY = "norfold:web-push-optin:v1";
const ENDPOINT = "https://push.example.test/subscription/1";
const KEYS = { p256dh: "p".repeat(87), auth: "a".repeat(22) };

const notification = { permission: "granted" as NotificationPermission, requestPermission: vi.fn() };
const subscription = { endpoint: ENDPOINT, toJSON: () => ({ endpoint: ENDPOINT, keys: KEYS }) };

function setOptIn(enabled: boolean): void {
  window.localStorage.setItem(OPT_IN_KEY, JSON.stringify(enabled ? { [ACCOUNT]: true } : {}));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("VITE_WEB_PUSH_PUBLIC_KEY", "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFg");
  window.localStorage.clear();
  notification.permission = "granted";
  vi.stubGlobal("Notification", notification);
  Object.defineProperty(window, "PushManager", { configurable: true, value: class {} });
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: hoisted.getRegistration },
  });
  hoisted.getRegistration.mockResolvedValue({
    pushManager: { getSubscription: hoisted.getSubscription, subscribe: hoisted.subscribe },
  });
  hoisted.getSubscription.mockResolvedValue(subscription);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).PushManager;
  delete (navigator as unknown as Record<string, unknown>).serviceWorker;
  window.localStorage.clear();
});

describe("reconcileWebPush", () => {
  it("re-registers once when the switch is on, permission granted and a subscription exists", async () => {
    setOptIn(true);
    expect(webPushEnabled(ACCOUNT)).toBe(true);
    await reconcileWebPush(ACCOUNT);
    expect(hoisted.register).toHaveBeenCalledTimes(1);
    expect(hoisted.register).toHaveBeenCalledWith({ endpoint: ENDPOINT, keys: KEYS });
    expect(notification.requestPermission).not.toHaveBeenCalled();
    expect(hoisted.subscribe).not.toHaveBeenCalled();
  });

  it("does nothing when the local switch is off", async () => {
    setOptIn(false);
    expect(webPushEnabled(ACCOUNT)).toBe(false);
    await reconcileWebPush(ACCOUNT);
    expect(hoisted.register).not.toHaveBeenCalled();
  });

  it("does nothing when permission is not granted", async () => {
    setOptIn(true);
    notification.permission = "default";
    expect(webPushEnabled(ACCOUNT)).toBe(false);
    await reconcileWebPush(ACCOUNT);
    notification.permission = "denied";
    await reconcileWebPush(ACCOUNT);
    expect(hoisted.register).not.toHaveBeenCalled();
  });

  it("does nothing without an existing browser subscription", async () => {
    setOptIn(true);
    hoisted.getSubscription.mockResolvedValue(null);
    expect(webPushEnabled(ACCOUNT)).toBe(true);
    await reconcileWebPush(ACCOUNT);
    expect(hoisted.register).not.toHaveBeenCalled();
    expect(hoisted.subscribe).not.toHaveBeenCalled();
  });
});
