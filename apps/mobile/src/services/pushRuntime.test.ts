import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushAdapter } from "./pushNotifications";

const fake = vi.hoisted(() => ({
  adapter: null as unknown as PushAdapter,
  preferences: vi.fn(),
  registerToken: vi.fn(),
  unregisterToken: vi.fn(),
  thread: vi.fn(),
}));
vi.mock("./notificationPreferences", () => ({ fetchNotificationPreferences: () => fake.preferences() }));
vi.mock("./deviceTokens", () => ({
  registerDeviceToken: (...args: unknown[]) => fake.registerToken(...args),
  unregisterDeviceToken: (...args: unknown[]) => fake.unregisterToken(...args),
}));
vi.mock("./pushNotifications", async (original) => ({
  ...await original<typeof import("./pushNotifications")>(),
  createCapacitorPushAdapter: () => fake.adapter,
}));
vi.mock("./messaging/runtime", () => ({
  invalidateMessaging: vi.fn(),
  readMessagingThreadState: (...args: unknown[]) => fake.thread(...args),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

let registration: ((token: string) => void) | null;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  registration = null;
  fake.preferences.mockResolvedValue({ pushEnabled: true });
  fake.registerToken.mockResolvedValue(undefined);
  fake.unregisterToken.mockResolvedValue(1);
  fake.thread.mockResolvedValue({ messages: [], outbox: [], media: [] });
  fake.adapter = {
    isNative: () => true, platform: () => "android",
    checkPermission: vi.fn(async () => "granted" as const),
    requestPermission: vi.fn(async () => "granted" as const),
    register: vi.fn(async () => {}), deleteToken: vi.fn(async () => {}),
    onRegistration: async (cb) => { registration = cb; return () => {}; },
    onRegistrationError: async () => () => {}, onReceived: async () => () => {}, onAction: async () => () => {},
    listChatNotifications: vi.fn(async () => []),
    dismissChatNotifications: vi.fn(async () => {}),
  };
});

describe("sign-in push lifecycle", () => {
  it("does not bind native Chat or register tokens before device enrollment", async () => {
    const pending = deferred<void>();
    fake.adapter.setChatAccount = vi.fn(async () => {});
    const { startPushNotifications } = await import("./pushRuntime");
    const prepare = vi.fn(() => pending.promise);
    const start = startPushNotifications({ accountId: "A", sessionId: "session-1", isCurrent: () => true, prepare });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    expect(fake.adapter.setChatAccount).not.toHaveBeenCalledWith("A");
    expect(fake.adapter.register).not.toHaveBeenCalled();
    pending.resolve(); await start;
    expect(fake.adapter.setChatAccount).toHaveBeenCalledWith("A");
    expect(fake.adapter.register).toHaveBeenCalledOnce();
  });
  it("stops old same-account session callbacks and enrolls before its replacement", async () => {
    const { startPushNotifications } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", isCurrent: () => true, prepare: async () => {} });
    const oldRegistration = registration!, pending = deferred<void>();
    const next = startPushNotifications({ accountId: "A", sessionId: "session-2", isCurrent: () => true, prepare: () => pending.promise });
    oldRegistration("old-session-token");
    await Promise.resolve();
    expect(fake.registerToken).not.toHaveBeenCalled();
    pending.resolve(); await next;
    expect(fake.adapter.register).toHaveBeenCalledTimes(2);
  });
  it("keeps settings starts closed and stops waiting enrollment on logout", async () => {
    const pending = deferred<void>();
    const { startPushNotifications, stopPushNotifications, pushController } = await import("./pushRuntime");
    const start = startPushNotifications({ accountId: "A", sessionId: "session-1", isCurrent: () => true, prepare: () => pending.promise });
    await pushController().start({ requestPermission: true });
    await stopPushNotifications(); pending.resolve(); await start;
    expect(fake.adapter.register).not.toHaveBeenCalled();
    expect(fake.adapter.requestPermission).not.toHaveBeenCalled();
  });
  it("coalesces duplicate same-account sign-in effects", async () => {
    const { startPushNotifications } = await import("./pushRuntime");
    await Promise.all([
      startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true }),
      startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true }),
    ]);
    expect(fake.adapter.register).toHaveBeenCalledOnce();
    registration!("token");
    await vi.waitFor(() => expect(fake.registerToken).toHaveBeenCalledOnce());
  });

  it("fails closed if preferences cannot be read", async () => {
    fake.preferences.mockRejectedValue(new Error("offline"));
    const { startPushNotifications } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true });
    expect(fake.adapter.register).not.toHaveBeenCalled();
    expect(fake.adapter.requestPermission).not.toHaveBeenCalled();
  });

  it("fences settings-start callbacks too when the auth owner's account changes", async () => {
    let current = true;
    fake.adapter.checkPermission = vi.fn(async () => "prompt" as const);
    const { startPushNotifications, pushController } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => current });
    fake.adapter.checkPermission = vi.fn(async () => "granted" as const);
    await pushController().start({ requestPermission: true });
    current = false;
    registration!("late-settings-token");
    await Promise.resolve();
    expect(fake.registerToken).not.toHaveBeenCalled();
  });

  it("honours a saved master OFF after process restart", async () => {
    fake.preferences.mockResolvedValue({ pushEnabled: false });
    const { startPushNotifications } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true });
    expect(fake.preferences).toHaveBeenCalledOnce();
    expect(fake.adapter.register).not.toHaveBeenCalled();
    expect(fake.adapter.requestPermission).not.toHaveBeenCalled();
  });

  it.each(["prompt", "denied"] as const)("never prompts on sign-in when OS permission is %s", async (permission) => {
    fake.adapter.checkPermission = vi.fn(async () => permission);
    const { startPushNotifications } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true });
    expect(fake.adapter.requestPermission).not.toHaveBeenCalled();
    expect(fake.adapter.register).not.toHaveBeenCalled();
  });

  it("registers on granted permission without asking again", async () => {
    const { startPushNotifications } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true });
    expect(fake.adapter.register).toHaveBeenCalledOnce();
    expect(fake.adapter.requestPermission).not.toHaveBeenCalled();
  });

  it("does not start after a late preference read crosses sign-out", async () => {
    const pending = deferred<{ pushEnabled: boolean }>();
    fake.preferences.mockReturnValue(pending.promise);
    const { startPushNotifications, stopPushNotifications } = await import("./pushRuntime");
    const start = startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true });
    await vi.waitFor(() => expect(fake.preferences).toHaveBeenCalled());
    await stopPushNotifications();
    pending.resolve({ pushEnabled: true });
    await start;
    expect(fake.adapter.register).not.toHaveBeenCalled();
  });

  it("does not start after master OFF stops the controller during a preference read", async () => {
    const pending = deferred<{ pushEnabled: boolean }>();
    fake.preferences.mockReturnValue(pending.promise);
    const { startPushNotifications, pushController } = await import("./pushRuntime");
    const start = startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true });
    await vi.waitFor(() => expect(fake.preferences).toHaveBeenCalled());
    await pushController().stop();
    pending.resolve({ pushEnabled: true });
    await start;
    expect(fake.adapter.register).not.toHaveBeenCalled();
  });

  it("rejects A's late preference read and token callback after switching to B", async () => {
    const pending = deferred<{ pushEnabled: boolean }>();
    fake.preferences.mockReturnValueOnce(pending.promise).mockResolvedValue({ pushEnabled: true });
    let account = "A";
    const { startPushNotifications } = await import("./pushRuntime");
    const first = startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => account === "A" });
    await vi.waitFor(() => expect(fake.preferences).toHaveBeenCalledOnce());
    account = "B";
    await startPushNotifications({ accountId: "B", sessionId: "session-2", prepare: async () => {}, isCurrent: () => account === "B" });
    pending.resolve({ pushEnabled: true });
    await first;
    expect(fake.adapter.register).toHaveBeenCalledOnce();
    registration!("B-token");
    await vi.waitFor(() => expect(fake.registerToken).toHaveBeenCalledWith("B-token", "android"));
  });

  it("checks the auth owner's account guard again inside the token callback", async () => {
    let current = true;
    const { startPushNotifications } = await import("./pushRuntime");
    await startPushNotifications({ accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => current });
    const oldCallback = registration!;
    current = false; // auth SDK invalidates synchronously, before effects run
    oldCallback("A-late-token");
    await Promise.resolve();
    expect(fake.registerToken).not.toHaveBeenCalled();
  });
});

/**
 * Dismissal follows a completed read and the local conversation state after it,
 * never presence and never a clock. A wake names no message, so only a wake the
 * state accounts for is named - one listed while its message was still on its
 * way survives the read that raced it and is swept by the read that covers it.
 */
describe("dismissing read notifications", () => {
  const CONVERSATION = "22222222-2222-4222-8222-222222222222";
  const WAKE = "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10";
  const OTHER_WAKE = "5b3d7e91-2c4f-4a8b-9d1e-6f0a2c4b8d31";
  const NEW_WAKE = "c6e1a4d2-7f3b-4c8e-a5d9-1b2c3d4e5f60";
  const PEER = "33333333-3333-4333-8333-333333333333";

  async function bound() {
    const runtime = await import("./pushRuntime");
    await runtime.startPushNotifications({
      accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true,
    });
    return runtime;
  }

  const wake = (notificationId: string, conversationId = CONVERSATION) => ({ notificationId, conversationId });
  const row = (sequence: number, read = true) => ({
    authorId: PEER, readLocally: read, server: { eventId: `event-${sequence}`, sequence },
  });
  const state = (...messages: ReturnType<typeof row>[]) => ({ messages, outbox: [], media: [] });
  /** The commit hook. Its verdict is deliberately not the decision any more. */
  const read = () => async () => false;

  it("snapshots the device, then commits, then judges - and names nothing yet", async () => {
    const { reportConversationRead } = await bound();
    const order: string[] = [];
    fake.adapter.listChatNotifications = vi.fn(async () => {
      order.push("snapshot");
      return [wake(WAKE)];
    });
    fake.thread.mockImplementation(async () => { order.push("state"); return state(row(5)); });
    fake.adapter.dismissChatNotifications = vi.fn(async () => { order.push("dismiss"); });
    await reportConversationRead("A", CONVERSATION, async () => { order.push("commit"); return false; });
    // The wake was first listed at the position it already sits at, so this
    // read cannot prove it covered.
    expect(order).toEqual(["snapshot", "commit", "state"]);
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("keeps a wake whose message is not local yet, then clears it on the read that covers it", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The wake is already on the device; the read commits; the message it
    // announces is still absent from local state at evidence time.
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The message arrives and the reader's next read reaches past it.
    fake.thread.mockResolvedValue(state(row(5), row(7)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("clears every wake this state accounts for", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE), wake(OTHER_WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    fake.thread.mockResolvedValue(state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE, OTHER_WAKE]);
  });

  it("keeps the wake while the conversation still has a peer message unread", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    // A message arrived after the read commit and is still unread.
    fake.thread.mockResolvedValue(state(row(5), row(6, false)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("keeps the wake for a peer row it cannot place", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    fake.thread.mockResolvedValue({ messages: [{ authorId: PEER }], outbox: [], media: [] });
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("never names a wake posted after the snapshot", async () => {
    const { reportConversationRead } = await bound();
    const snapshot = fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    // A push lands while the read is being judged: it is on the device now, but
    // the snapshot predates it.
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE), wake(NEW_WAKE)]);
    fake.thread.mockResolvedValue(state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(snapshot).toHaveBeenCalledOnce();
    // The new wake is first listed at 9, so it is not covered by this read.
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("keeps the wake when the state cannot be read", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    fake.thread.mockRejectedValue(new Error("store closed"));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("keeps the wake when the commit itself fails", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(9)));
    await reportConversationRead("A", CONVERSATION, async () => { throw new Error("commit refused"); });
    expect(fake.thread).not.toHaveBeenCalled();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("never reaches native when the commit is for another conversation", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [
      wake(OTHER_WAKE, "44444444-4444-4444-8444-444444444444"),
    ]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    fake.thread.mockResolvedValue(state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("does nothing once the account is no longer bound", async () => {
    const { reportConversationRead, stopPushNotifications } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => []);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    await stopPushNotifications();
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("does not dismiss when the account unbinds while the state is being read", async () => {
    const runtime = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await runtime.reportConversationRead("A", CONVERSATION, read());
    const pending = deferred<{ messages: ReturnType<typeof row>[]; outbox: unknown[]; media: unknown[] }>();
    fake.thread.mockImplementation(() => pending.promise);
    const report = runtime.reportConversationRead("A", CONVERSATION, read());
    await vi.waitFor(() => expect(fake.thread).toHaveBeenCalledTimes(2));
    await runtime.stopPushNotifications();
    pending.resolve(state(row(5), row(9)));
    await report;
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("ignores a read reported for a different account", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => []);
    await reportConversationRead("B", CONVERSATION, read());
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
  });
});
