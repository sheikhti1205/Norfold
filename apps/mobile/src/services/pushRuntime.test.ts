// @vitest-environment jsdom
// jsdom supplies `document.visibilityState`, which is the only foreground signal
// available to the WebView. The service never reads it off-native.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PushAdapter } from "./pushNotifications";

/** jsdom reports "visible"; a test flips it and restores it in beforeEach. */
let visibility: DocumentVisibilityState = "visible";
function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
}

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
let received: ((data: Record<string, string>) => void) | null;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  setVisibility("visible");
  fake.thread.mockReset();
  registration = null;
  received = null;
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
    onRegistrationError: async () => () => {},
    onReceived: async (cb) => { received = cb; return () => {}; },
    onAction: async () => () => {},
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
 * Dismissal follows a completed read and the local conversation state on both
 * sides of it, never presence and never a clock. The read clears only for the
 * conversation the reader can see on screen, however it got there: a navigation,
 * a dock window, the wake's own tap, uncovering a sheet and resuming the app onto
 * the thread all count the same. A read taken while the app is hidden, a read of
 * another conversation and a resume onto the feed name no wake. A wake that names
 * its own message is proven by that message being read; a wake that names nothing
 * is proven by movement instead: the read position after the read stands past the
 * position captured while the conversation was still before it. A wake whose
 * message is still on its way moves nothing, so the read that races it leaves the
 * wake and the read that covers it sweeps it.
 */
describe("dismissing read notifications", () => {
  const CONVERSATION = "22222222-2222-4222-8222-222222222222";
  const WAKE = "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10";
  const OTHER_WAKE = "5b3d7e91-2c4f-4a8b-9d1e-6f0a2c4b8d31";
  const PEER = "33333333-3333-4333-8333-333333333333";
  /** The bridge parses a tap and a push by their UUID fields, so the tests that
   *  go through either use a UUID account instead of the plain "A". */
  const ACCOUNT = "11111111-1111-4111-8111-111111111111";

  async function bound() {
    const runtime = await import("./pushRuntime");
    runtime.resetChatWakeFloorsForTests();
    await runtime.startPushNotifications({
      accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true,
    });
    // A read can only clear a notification for the conversation the router is
    // showing, so every ordinary case starts with that screen open.
    await runtime.reportVisibleChats({ route: CONVERSATION });
    return runtime;
  }

  type Row = { id?: string; authorId: string; readLocally?: boolean; server?: { eventId: string; sequence: number } };
  const wake = (notificationId: string, conversationId = CONVERSATION, messageId?: string) =>
    ({ notificationId, conversationId, ...(messageId ? { messageId } : {}) });
  const row = (sequence: number, read = true, id?: string): Row => ({
    authorId: PEER, readLocally: read, server: { eventId: `event-${sequence}`, sequence },
    ...(id ? { id } : {}),
  });
  const state = (...messages: Row[]) => ({ messages, outbox: [], media: [] });
  /** One report reads the local state twice: before the commit and after it. */
  const reading = (before: ReturnType<typeof state>, after: ReturnType<typeof state>) => {
    fake.thread.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
  };
  /** The commit hook. Its verdict is deliberately not the decision any more. */
  const read = () => async () => false;

  it("reads the device and the state around the commit, then judges", async () => {
    const { reportConversationRead } = await bound();
    const order: string[] = [];
    fake.adapter.listChatNotifications = vi.fn(async () => {
      order.push("snapshot");
      return [wake(WAKE)];
    });
    let reads = 0;
    fake.thread.mockImplementation(async () => {
      order.push(reads++ === 0 ? "before" : "after");
      return reads === 1 ? state(row(5)) : state(row(5), row(7));
    });
    fake.adapter.dismissChatNotifications = vi.fn(async () => { order.push("dismiss"); });
    await reportConversationRead("A", CONVERSATION, async () => { order.push("commit"); return false; });
    expect(order).toEqual(["snapshot", "before", "commit", "after", "dismiss"]);
  });

  it("anchors a wake first seen by the report, and clears it once the state stands past it", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // No earlier observation captured this wake, so the report anchors it at the
    // state it finds (5) and the post-commit state (7) proves it. In production
    // the marking precedes the report, so the captures are what clear the
    // ordinary case; this pins the report's own ordering.
    reading(state(row(5)), state(row(5), row(7)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("clears a named wake only when its own message is read", async () => {
    const { reportConversationRead } = await bound();
    const MESSAGE = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE, CONVERSATION, MESSAGE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The position advances, but the wake's own message is not in local state, so
    // nothing proves the message the reader was told about.
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The message arrives and this read marks it: the wake names it exactly.
    reading(state(row(5), row(9)), state(row(5), row(9, true, MESSAGE)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("keeps a wake whose own message sits above the read position", async () => {
    const { reportConversationRead } = await bound();
    const MESSAGE = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE, CONVERSATION, MESSAGE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The wake names a message the read did not reach: it is in local state at 9
    // and still unread, so the notification stays.
    reading(state(row(5)), state(row(5), row(9, false, MESSAGE)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The read that reaches it proves exactly that message.
    reading(state(row(5), row(9, false, MESSAGE)), state(row(5), row(9, true, MESSAGE)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("captures the wake position when its notification is tapped", async () => {
    const runtime = await import("./pushRuntime");
    runtime.resetChatWakeFloorsForTests();
    await runtime.startPushNotifications({
      accountId: ACCOUNT, sessionId: "session-1", prepare: async () => {}, isCurrent: () => true,
    });
    fake.adapter.takeChatTap = vi.fn(async () => ({
      type: "CHAT_REQUEST", recipientId: ACCOUNT, conversationId: CONVERSATION, notificationId: WAKE,
    }));
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.thread.mockResolvedValue(state(row(5)));
    // The tap is consumed before the handler navigates, so this is the state the
    // conversation stands at before the screen it opens marks the read.
    await expect(runtime.takeChatPushTap(ACCOUNT)).resolves.toMatchObject({ conversationId: CONVERSATION });
    // The tap handler then navigates; the screen reports its route, which is
    // what puts the conversation on screen for the dismissal.
    await runtime.reportVisibleChats({ route: CONVERSATION });
    fake.thread.mockResolvedValue(state(row(5), row(7)));
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    await runtime.reportConversationRead(ACCOUNT, CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith(ACCOUNT, [WAKE]);
  });

  it("captures the wake position when the conversation is opened", async () => {
    const { reportVisibleChats, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.thread.mockResolvedValue(state(row(5)));
    // Leaving the thread and coming back is what puts it on screen anew, so the
    // wake it already holds gets a position captured before the read that follows.
    await reportVisibleChats({ route: null });
    await reportVisibleChats({ route: CONVERSATION });
    fake.thread.mockResolvedValue(state(row(5), row(7)));
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("captures a route reported before the account bound, at the bind", async () => {
    const runtime = await import("./pushRuntime");
    runtime.resetChatWakeFloorsForTests();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.thread.mockResolvedValue(state(row(5)));
    // A cold start lands on the thread before sign-in finishes, so the route is
    // reported while there is no account that could list its notifications.
    await runtime.reportVisibleChats({ route: CONVERSATION });
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
    await runtime.startPushNotifications({
      accountId: ACCOUNT, sessionId: "session-1", prepare: async () => {}, isCurrent: () => true,
    });
    expect(fake.adapter.listChatNotifications).toHaveBeenCalledOnce();
    fake.thread.mockResolvedValue(state(row(5), row(7)));
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    await runtime.reportConversationRead(ACCOUNT, CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith(ACCOUNT, [WAKE]);
  });

  it("captures the wake position for a push that reaches the conversation on screen", async () => {
    const runtime = await import("./pushRuntime");
    runtime.resetChatWakeFloorsForTests();
    await runtime.startPushNotifications({
      accountId: ACCOUNT, sessionId: "session-1", prepare: async () => {}, isCurrent: () => true,
    });
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.thread.mockResolvedValue(state(row(5)));
    await runtime.reportVisibleChats({ route: CONVERSATION });
    // Native presented this wake only because the app was not foreground, so the
    // reported route still names the conversation when the event reaches JS.
    received?.({ type: "CHAT_REQUEST", recipientId: ACCOUNT, conversationId: CONVERSATION, notificationId: WAKE });
    await vi.waitFor(() => expect(fake.adapter.listChatNotifications).toHaveBeenCalledTimes(2));
  });

  it("keeps a wake whose message is not local yet, then clears it on the read that covers it", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The wake is already on the device; the read commits; the message it
    // announces is still absent from local state at evidence time.
    reading(state(row(5)), state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The message arrives and the reader's next read reaches past it.
    reading(state(row(5)), state(row(5), row(7)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("clears every wake one read covers", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE), wake(OTHER_WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE, OTHER_WAKE]);
  });

  it("keeps the wake while the conversation still has a positioned message unread", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The read advanced to 7, but a message at 9 arrived and is still unread:
    // the wake may be the one that announces it.
    reading(state(row(5)), state(row(5), row(7), row(9, false)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("keeps the wake for a peer row it cannot place until the position advances", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    const unpositioned: Row = { authorId: PEER };
    reading(state(row(5)), state(row(5), unpositioned));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // Nothing can mark an unpositioned row read, so the wake is released by the
    // read position advancing past the floor instead of being held forever.
    reading(state(row(5), unpositioned), state(row(5), row(7), unpositioned));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("records the floor once, so a later read still knows where the wake started", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // First read: the state is already caught up but nothing moved, so the floor
    // anchors at 5 and the wake stays.
    reading(state(row(5)), state(row(5)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The next read starts at 5 and ends at 9. Re-recording the floor from the
    // state before *this* read would still be 5, but re-recording it after the
    // commit would be 9 and the advance could never hold.
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("still commits the read, and keeps the wake, when the state the report finds cannot be read", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockRejectedValueOnce(new Error("store closed"));
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    // The reader's own read is not the dismissal's to lose.
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("commits without reading the local state when nothing is listed", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => []);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.thread).not.toHaveBeenCalled();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("keeps the wake when the state after the commit cannot be read", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValueOnce(state(row(5))).mockRejectedValueOnce(new Error("store closed"));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("keeps the wake when the commit itself fails", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, async () => { throw new Error("commit refused"); });
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("never reaches native when the commit is for another conversation", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [
      wake(OTHER_WAKE, "44444444-4444-4444-8444-444444444444"),
    ]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // Another conversation's wake is not this read's to name, so there is no
    // floor to record and no state to read.
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.thread).not.toHaveBeenCalled();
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

  it("does not dismiss when the account unbinds while the state after the commit is being read", async () => {
    const runtime = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    reading(state(row(5)), state(row(5)));
    await runtime.reportConversationRead("A", CONVERSATION, read());
    const pending = deferred<{ messages: Row[]; outbox: unknown[]; media: unknown[] }>();
    fake.thread.mockResolvedValueOnce(state(row(5))).mockImplementationOnce(() => pending.promise);
    const report = runtime.reportConversationRead("A", CONVERSATION, read());
    await vi.waitFor(() => expect(fake.thread).toHaveBeenCalledTimes(4));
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

  it("dismisses on the read after the app resumes onto the chat", async () => {
    const { captureChatWakeFloorsOnResume, reportVisibleChats, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The thread stood at 5 while the app was suspended, and the wake the device
    // listed is still there when it resumes. The screen captures the position
    // before the read it triggers, and that read is a read of a chat the reader
    // is looking at, so it is proof like any other.
    fake.thread.mockResolvedValue(state(row(5)));
    await captureChatWakeFloorsOnResume("A", CONVERSATION);
    // The app and router re-report the same thread as the document becomes
    // visible; that is what puts it back on the presence list.
    await reportVisibleChats({ route: CONVERSATION });
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("dismisses a resume read only once it moves past the wake's position", async () => {
    const { captureChatWakeFloorsOnResume, reportVisibleChats, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    await captureChatWakeFloorsOnResume("A", CONVERSATION);
    await reportVisibleChats({ route: CONVERSATION });
    // The resume read ends at the position the wake was anchored to, and no
    // further: the message it announces has not arrived, so nothing proves the
    // reader saw it.
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The message arrives and the next read carries the position past it.
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("dismisses a wake anchored at route entry on the resume read", async () => {
    const { captureChatWakeFloorsOnResume, reportVisibleChats, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    fake.thread.mockResolvedValue(state(row(5)));
    // Re-entering the thread is what captures a position for the wake it holds.
    await reportVisibleChats({ route: null });
    await reportVisibleChats({ route: CONVERSATION });
    expect(fake.thread).toHaveBeenCalledTimes(1);
    // The wake already has a position, so the resume records nothing new; the
    // read that follows is judged against the same proof.
    await captureChatWakeFloorsOnResume("A", CONVERSATION);
    expect(fake.thread).toHaveBeenCalledTimes(1);
    reading(state(row(5)), state(row(5), row(7)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("leaves the wake when the resume capture fails and the read has not moved past the anchor", async () => {
    const { captureChatWakeFloorsOnResume, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The capture cannot read the state that would give the wake a position.
    fake.thread.mockRejectedValueOnce(new Error("store closed"));
    fake.thread.mockResolvedValue(state(row(5)));
    await captureChatWakeFloorsOnResume("A", CONVERSATION);
    // The read that follows finds the position the wake was never measured from,
    // so the report anchors the wake there and this read ends where it started.
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
    // The next read moves the position past that anchor.
    reading(state(row(5)), state(row(5), row(7)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("does not dismiss a read for a conversation that is not on screen", async () => {
    const { reportVisibleChats, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    await reportVisibleChats({ route: null });
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    // The read still commits; only the notification is out of scope.
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("does not dismiss a foreground read of another conversation", async () => {
    const { reportConversationRead } = await bound();
    const OTHER_CONVERSATION = "44444444-4444-4444-8444-444444444444";
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // This conversation is on screen; that one is not. Its read is not this
    // screen's read, so the wake for the thread the reader is looking at stays.
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", OTHER_CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("clears nothing when the app resumes onto the feed", async () => {
    const runtime = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The reader leaves the thread for the feed before the app goes away, so on
    // the way back there is no chat on screen for a read to be read from.
    await runtime.reportVisibleChats({ route: null });
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await runtime.reportVisibleChats({ route: null });
    const commit = vi.fn(async () => false);
    await runtime.reportConversationRead("A", CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("does not dismiss while the app is not foreground", async () => {
    const { reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    setVisibility("hidden");
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.adapter.dismissChatNotifications).not.toHaveBeenCalled();
  });

  it("dismisses on the read after the app is brought forward onto the chat", async () => {
    const runtime = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // Hiding the app takes the thread off the presence list. Bringing it forward
    // puts back the very thread the reader is looking at, and the read that
    // follows is a read of what is on screen.
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    fake.thread.mockResolvedValue(state(row(5)));
    await runtime.reportVisibleChats({ route: CONVERSATION });
    reading(state(row(5)), state(row(5), row(9)));
    await runtime.reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("does not dismiss a read taken while a layer covers the thread", async () => {
    const { reportVisibleChats, reportConversationRead } = await bound();
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // A sheet sits over the thread: the reader is looking at the layer, so
    // nothing is treated as on screen and the read names no wake.
    await reportVisibleChats({ route: CONVERSATION, covered: true });
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(fake.adapter.listChatNotifications).not.toHaveBeenCalled();
    // Closing it puts the reader back on the thread, so the read that follows
    // the messages now on screen clears them. Uncovering counts like any other
    // way of standing on the chat.
    fake.thread.mockReset();
    fake.thread.mockResolvedValueOnce(state(row(5)))
      .mockResolvedValueOnce(state(row(5))).mockResolvedValue(state(row(5), row(9)));
    await reportVisibleChats({ route: CONVERSATION });
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("clears on the read after a thread is revealed from under a layer", async () => {
    const runtime = await import("./pushRuntime");
    runtime.resetChatWakeFloorsForTests();
    await runtime.startPushNotifications({
      accountId: "A", sessionId: "session-1", prepare: async () => {}, isCurrent: () => true,
    });
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    // The layer is already up when the thread is first reported, so the reader
    // never watched it arrive and nothing is suppressed while it covers.
    await runtime.reportVisibleChats({ route: CONVERSATION, covered: true });
    fake.thread.mockResolvedValue(state(row(5)));
    // Uncovering shows the thread, and the read that follows reads the messages
    // now on screen: a reveal counts exactly like a navigation.
    await runtime.reportVisibleChats({ route: CONVERSATION });
    reading(state(row(5)), state(row(5), row(9)));
    await runtime.reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });

  it("dismisses a thread opened in the dock, and only that thread", async () => {
    const { reportVisibleChats, reportConversationRead } = await bound();
    const dismiss = vi.fn(async () => {});
    fake.adapter.listChatNotifications = vi.fn(async () => [wake(WAKE)]);
    fake.adapter.dismissChatNotifications = dismiss;
    // The dock opens on the conversation while the router shows another screen.
    await reportVisibleChats({ route: null, docked: CONVERSATION });
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(dismiss).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
    // A dock on another thread leaves this one's wake alone.
    dismiss.mockClear();
    await reportVisibleChats({ route: null, docked: "44444444-4444-4444-8444-444444444444" });
    const commit = vi.fn(async () => false);
    await reportConversationRead("A", CONVERSATION, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(dismiss).not.toHaveBeenCalled();
  });

  it("dismisses only the on-screen conversation's wakes", async () => {
    const { reportConversationRead } = await bound();
    const OTHER_CONVERSATION = "44444444-4444-4444-8444-444444444444";
    // Native only lists the requested conversation; the judge filters again.
    fake.adapter.listChatNotifications = vi.fn(async () => [
      wake(WAKE), wake(OTHER_WAKE, OTHER_CONVERSATION),
    ]);
    fake.adapter.dismissChatNotifications = vi.fn(async () => {});
    reading(state(row(5)), state(row(5), row(9)));
    await reportConversationRead("A", CONVERSATION, read());
    expect(fake.adapter.dismissChatNotifications).toHaveBeenCalledExactlyOnceWith("A", [WAKE]);
  });
});
