import { beforeEach, describe, expect, it, vi } from "vitest";

type AuthListener = (event: string, session: { access_token: string } | null) => void;

const { clientMock, channels, subscribeState } = vi.hoisted(() => {
  const channels: Array<{
    topic: string;
    opts: { config?: { private?: boolean } };
    handlers: Array<{ event: string; cb: (message: unknown) => void }>;
    on: (type: string, filter: { event: string }, cb: (message: unknown) => void) => unknown;
    subscribe: (cb?: (status: string) => void) => unknown;
    send: ReturnType<typeof vi.fn>;
    statusCb?: (status: string) => void;
    /** Mirrors the SDK's join budget, which RealtimeChannel.subscribe() uses. */
    timeout: number;
    /** Phoenix channel state, as read by the arrival record. */
    state: string;
  }> = [];
  const subscribeState = {
    /** null keeps the subscribe pending: no terminal status is ever reported. */
    status: "SUBSCRIBED" as string | null,
    /** Topics whose subscribe() throws synchronously, like a failed socket open. */
    throwing: new Set<string>(),
  };
  function makeChannel(topic: string, opts: { config?: { private?: boolean } }) {
    const channel = {
      topic,
      opts,
      handlers: [] as Array<{ event: string; cb: (message: unknown) => void }>,
      statusCb: undefined as ((status: string) => void) | undefined,
      timeout: 10_000,
      state: "closed" as string,
      on(_type: string, filter: { event: string }, cb: (message: unknown) => void) {
        channel.handlers.push({ event: filter.event, cb });
        return channel;
      },
      subscribe(cb?: (status: string) => void) {
        // The SDK reaches socket.connect() before installing status callbacks,
        // so a thrown open leaves no callback behind.
        if (subscribeState.throwing.has(topic)) throw new Error(`subscribe failed (${topic})`);
        channel.statusCb = cb;
        channel.state = subscribeState.status === null
          ? "joining"
          : subscribeState.status === "SUBSCRIBED" ? "joined" : "errored";
        if (subscribeState.status !== null) cb?.(subscribeState.status);
        return channel;
      },
      send: vi.fn(async () => "ok"),
    };
    channels.push(channel);
    return channel;
  }
  const clientMock = {
    auth: {
      getSession: vi.fn(),
      onAuthStateChange: vi.fn((cb: AuthListener) => {
        void cb;
        return { data: { subscription: { unsubscribe: vi.fn() } } };
      }),
    },
    realtime: { setAuth: vi.fn() },
    channel: vi.fn((topic: string, opts: { config?: { private?: boolean } }) => makeChannel(topic, opts)),
    removeChannel: vi.fn((_channel?: unknown) => Promise.resolve("ok")),
  };
  return { clientMock, channels, subscribeState };
});

vi.mock("./supabaseClient", () => ({ getSupabase: () => clientMock }));
vi.mock("../hooks/feedCache", () => ({ invalidateFeedCaches: vi.fn() }));

async function load() {
  vi.resetModules();
  return await import("./realtime");
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function emit(channel: (typeof channels)[number], event: string, payload: unknown) {
  const handler = channel.handlers.find((h) => h.event === event);
  handler?.cb({ event, payload });
}

function find(topic: string) {
  return channels.find((c) => c.topic === topic)!;
}

function lastOf(topic: string) {
  return channels.filter((c) => c.topic === topic).at(-1)!;
}

function feedCount(topic = "feed") {
  return channels.filter((c) => c.topic === topic).length;
}

/** Mock channels the module has not handed to removeChannel yet. */
function liveFeedCount() {
  const removed = new Set(clientMock.removeChannel.mock.calls.map((call) => call[0]));
  return channels.filter((c) => c.topic === "feed" && !removed.has(c)).length;
}

function liveCount(topic: string) {
  const removed = new Set(clientMock.removeChannel.mock.calls.map((call) => call[0]));
  return channels.filter((c) => c.topic === topic && !removed.has(c)).length;
}

function captureAuthListener() {
  let listener: AuthListener | undefined;
  clientMock.auth.onAuthStateChange.mockImplementation((cb: AuthListener) => {
    listener = cb;
    return { data: { subscription: { unsubscribe: vi.fn() } } };
  });
  return () => listener;
}

beforeEach(() => {
  channels.length = 0;
  subscribeState.status = "SUBSCRIBED";
  subscribeState.throwing.clear();
  clientMock.channel.mockClear();
  clientMock.removeChannel.mockClear();
  clientMock.realtime.setAuth.mockClear();
  clientMock.auth.getSession.mockReset();
  clientMock.auth.getSession.mockResolvedValue({ data: { session: { access_token: "tok-123" } } });
  clientMock.auth.onAuthStateChange.mockReset();
  clientMock.auth.onAuthStateChange.mockImplementation(() => ({
    data: { subscription: { unsubscribe: vi.fn() } },
  }));
  vi.clearAllMocks();
});

describe("comment authorization invalidations", () => {
  it("binds content-free invalidations and ignores events after leaving the room", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("comment:invalidate", p => seen.push(p));
    mod.onRealtime("reaction:invalidate", p => seen.push(p));
    mod.joinPostRoom("p1"); await flush();
    seen.length = 0; // successful subscribe also reconciles missed events
    const channel = find("post:p1");
    emit(channel, "comment:invalidate", { postId: "p1", invalidate: true });
    emit(channel, "reaction:invalidate", { postId: "p1", invalidate: true });
    expect(seen).toHaveLength(2);
    mod.leavePostRoom("p1");
    emit(channel, "comment:invalidate", { postId: "p1", invalidate: true });
    expect(seen).toHaveLength(2);
    mod.disconnectRealtime();
  });
  it("refetches after a successful reconnect and consumes recipient-local invalidation", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("comment:invalidate", p => seen.push(p));
    mod.joinPostRoom("p1"); await flush();
    expect(seen).toContainEqual({ postId: "p1", invalidate: true });
    mod.joinInboxRoom("u1"); await flush();
    emit(find("notification:u1"), "comment:invalidate", { postId: "p1", invalidate: true });
    expect(seen.filter((p) => (p as {postId?: string}).postId === "p1").length).toBeGreaterThan(1);
    mod.disconnectRealtime();
  });
});

describe("connectRealtime", () => {
  it("pushes the session token and subscribes to the private feed channel", async () => {
    const mod = await load();
    mod.connectRealtime();
    await flush();

    expect(clientMock.realtime.setAuth).toHaveBeenCalledWith("tok-123");
    const feed = find("feed");
    expect(feed.opts.config?.private).toBe(true);
  });

  it("translates post:changed into feed:changed", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("feed:changed", (p) => seen.push(p));
    mod.connectRealtime();
    await flush();

    emit(find("feed"), "post:changed", { postId: "p1" });

    expect(seen).toEqual([{ postId: "p1" }]);
  });

  it("invalidates feed caches on INSERT, UPDATE, and DELETE", async () => {
    const { invalidateFeedCaches } = await import("../hooks/feedCache");
    const mod = await load();
    mod.connectRealtime();
    await flush();

    const feed = find("feed");

    // INSERT
    emit(feed, "post:changed", { change: "INSERT", postId: "p1" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(1);

    // UPDATE
    emit(feed, "post:changed", { change: "UPDATE", postId: "p2" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(2);

    // DELETE
    emit(feed, "post:changed", { change: "DELETE", postId: "p3" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(3);

    // COMMENT_CHANGE should NOT invalidate
    emit(feed, "post:changed", { change: "COMMENT_CHANGE", postId: "p4" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(3);

    // REACTION_CHANGE should NOT invalidate
    emit(feed, "post:changed", { change: "REACTION_CHANGE", postId: "p5" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(3);

    // RATING_CHANGE should NOT invalidate
    emit(feed, "post:changed", { change: "RATING_CHANGE", postId: "p6" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(3);
  });

  it("falls back to op field when change is absent (backward compat)", async () => {
    const { invalidateFeedCaches } = await import("../hooks/feedCache");
    const mod = await load();
    mod.connectRealtime();
    await flush();

    const feed = find("feed");

    emit(feed, "post:changed", { op: "INSERT", postId: "p1" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(1);

    emit(feed, "post:changed", { op: "UPDATE", postId: "p2" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(2);

    emit(feed, "post:changed", { op: "DELETE", postId: "p3" });
    expect(invalidateFeedCaches).toHaveBeenCalledTimes(3);
  });

  it("does not create a second feed channel when called again", async () => {
    const mod = await load();
    mod.connectRealtime();
    mod.connectRealtime();
    await flush();
    expect(clientMock.channel).toHaveBeenCalledTimes(1);
  });
});

describe("joinPostRoom", () => {
  it("subscribes to the private post topic and maps every event name", async () => {
    const mod = await load();
    const seen = new Map<string, unknown>();
    for (const event of [
      "post:updated",
      "post:deleted",
      "comment:invalidate",
      "reaction:invalidate",
      "reaction:changed",
      "rating:changed",
    ] as const) {
      mod.onRealtime(event, (p) => seen.set(event, p));
    }
    mod.connectRealtime();
    mod.joinPostRoom("p1");
    await flush();

    const channel = find("post:p1");
    expect(channel.opts.config?.private).toBe(true);
    emit(channel, "reaction:changed", { likeCount: 2 });
    emit(channel, "comment:invalidate", { postId: "p1", invalidate: true });

    expect(seen.get("reaction:changed")).toEqual({ likeCount: 2 });
    expect(seen.get("comment:invalidate")).toEqual({ postId: "p1", invalidate: true });
  });

  it("is idempotent per post", async () => {
    const mod = await load();
    mod.connectRealtime();
    mod.joinPostRoom("p1");
    mod.joinPostRoom("p1");
    await flush();
    expect(channels.filter((c) => c.topic === "post:p1")).toHaveLength(1);
  });
});

describe("joinInboxRoom", () => {
  it("subscribes to the private per-user inbox topic and dispatches the signal", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("notification:added", (p) => seen.push(p));
    mod.connectRealtime();
    mod.joinInboxRoom("user-1");
    await flush();

    const channel = find("notification:user-1");
    expect(channel.opts.config?.private).toBe(true);
    emit(channel, "notification:added", { op: "insert" });

    expect(seen).toEqual([{ op: "insert" }]);
  });

  it("is idempotent and can be torn down", async () => {
    const mod = await load();
    mod.connectRealtime();
    mod.joinInboxRoom("u1");
    mod.joinInboxRoom("u1");
    await flush();
    expect(channels.filter((c) => c.topic === "notification:u1")).toHaveLength(1);

    mod.leaveInboxRoom();
    expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);
  });

  it("does not subscribe when the SDK session belongs to a different user", async () => {
    clientMock.auth.getSession.mockResolvedValue({
      data: { session: { access_token: "tok-123", user: { id: "other-user" } } },
    });
    const mod = await load();
    mod.connectRealtime();
    mod.joinInboxRoom("user-1");
    await flush();
    expect(channels.filter((c) => c.topic === "notification:user-1")).toHaveLength(0);
  });
});

describe("inbox subscription lifecycle", () => {
  it("clears the slot and retries once when subscribe throws synchronously", async () => {
    vi.useFakeTimers();
    try {
      const mod = await load();
      subscribeState.throwing.add("notification:u1");
      mod.joinInboxRoom("u1");
      await vi.advanceTimersByTimeAsync(0);

      const first = find("notification:u1");
      expect(liveCount("notification:u1")).toBe(0);
      expect(clientMock.removeChannel).toHaveBeenCalledWith(first);

      // One pending retry: nothing opens before its 1s slot.
      await vi.advanceTimersByTimeAsync(999);
      expect(channels.filter((c) => c.topic === "notification:u1")).toHaveLength(1);

      subscribeState.throwing.clear();
      await vi.advanceTimersByTimeAsync(1);
      // A later join opens a new channel instead of early-returning on a stuck slot.
      expect(liveCount("notification:u1")).toBe(1);
      expect(channels.filter((c) => c.topic === "notification:u1")).toHaveLength(2);
      expect(lastOf("notification:u1").statusCb).toBeDefined();

      // Exactly one retry: the healthy channel is not replaced afterwards.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(channels.filter((c) => c.topic === "notification:u1")).toHaveLength(2);
      expect(liveCount("notification:u1")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a silent attempt once the SDK join budget elapses, and only once", async () => {
    vi.useFakeTimers();
    try {
      const mod = await load();
      subscribeState.status = null; // never reports a terminal status
      mod.joinInboxRoom("u1");
      await vi.advanceTimersByTimeAsync(0);

      const first = find("notification:u1");
      const budget = first.timeout; // the SDK's own join budget
      expect(budget).toBeGreaterThan(0);

      await vi.advanceTimersByTimeAsync(budget - 1);
      expect(liveCount("notification:u1")).toBe(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(liveCount("notification:u1")).toBe(0);
      expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);

      // Exactly one retry for the failed attempt.
      await vi.advanceTimersByTimeAsync(999);
      expect(liveCount("notification:u1")).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(liveCount("notification:u1")).toBe(1);
      expect(channels.filter((c) => c.topic === "notification:u1")).toHaveLength(2);

      // A late status from the abandoned attempt settles nothing new.
      first.statusCb?.("SUBSCRIBED");
      expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);
      expect(liveCount("notification:u1")).toBe(1);
    } finally {
      subscribeState.status = "SUBSCRIBED";
      vi.useRealTimers();
    }
  });

  it("retries exactly once per terminal failure and caps the wait at 30s", async () => {
    vi.useFakeTimers();
    try {
      const mod = await load();
      subscribeState.status = null; // drive every attempt's terminal status by hand
      mod.joinInboxRoom("u1");
      await vi.advanceTimersByTimeAsync(0);

      const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
      const statuses = ["CHANNEL_ERROR", "TIMED_OUT", "CLOSED", "CHANNEL_ERROR", "TIMED_OUT", "CLOSED", "CHANNEL_ERROR"];
      for (let i = 0; i < statuses.length; i++) {
        lastOf("notification:u1").statusCb?.(statuses[i]!);
        expect(liveCount("notification:u1")).toBe(0);
        expect(clientMock.removeChannel).toHaveBeenCalledTimes(i + 1);

        await vi.advanceTimersByTimeAsync(waits[i]! - 1);
        expect(liveCount("notification:u1")).toBe(0);
        await vi.advanceTimersByTimeAsync(1);
        expect(liveCount("notification:u1")).toBe(1);
        expect(channels.filter((c) => c.topic === "notification:u1")).toHaveLength(i + 2);
      }

      // The ceiling holds: one more failure still waits 30s, not 60s.
      lastOf("notification:u1").statusCb?.("TIMED_OUT");
      await vi.advanceTimersByTimeAsync(29_999);
      expect(liveCount("notification:u1")).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(liveCount("notification:u1")).toBe(1);
    } finally {
      subscribeState.status = "SUBSCRIBED";
      vi.useRealTimers();
    }
  });

  it("cannot reinstate a stale account's attempt after an account switch", async () => {
    vi.useFakeTimers();
    try {
      const mod = await load();
      const seen: Array<Record<string, unknown>> = [];
      mod.onRealtime("chat:invalidate", (p) => seen.push(p));

      subscribeState.status = null;
      mod.joinInboxRoom("user-1");
      await vi.advanceTimersByTimeAsync(0);
      const stale = find("notification:user-1");
      expect(stale.statusCb).toBeDefined();

      subscribeState.status = "SUBSCRIBED";
      mod.joinInboxRoom("user-2");
      await vi.advanceTimersByTimeAsync(0);
      expect(liveCount("notification:user-2")).toBe(1);

      seen.length = 0;
      stale.statusCb?.("SUBSCRIBED"); // late success from the old account
      expect(seen).toEqual([]);
      expect(liveCount("notification:user-1")).toBe(0);
      expect(liveCount("notification:user-2")).toBe(1);
      expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);

      // The new account's channel still answers with its own identity.
      emit(find("notification:user-2"), "chat:invalidate", {});
      expect(seen).toEqual([{ accountId: "user-2" }]);
    } finally {
      subscribeState.status = "SUBSCRIBED";
      vi.useRealTimers();
    }
  });

  it("keeps a healthy channel across a same-account token refresh", async () => {
    const getListener = captureAuthListener();
    const mod = await load();
    mod.connectRealtime();
    mod.joinInboxRoom("user-1");
    await flush();

    const channel = find("notification:user-1");
    clientMock.realtime.setAuth.mockClear();
    clientMock.removeChannel.mockClear();

    getListener()?.("TOKEN_REFRESHED", { access_token: "tok-refreshed" });
    expect(clientMock.realtime.setAuth).toHaveBeenCalledWith("tok-refreshed");

    // A re-render of the same account must not churn the healthy channel:
    // the SDK carries the refreshed token in band.
    mod.joinInboxRoom("user-1");
    await flush();
    expect(clientMock.removeChannel).not.toHaveBeenCalled();
    expect(channels.filter((c) => c.topic === "notification:user-1")).toHaveLength(1);
    expect(find("notification:user-1")).toBe(channel);
    expect(channel.statusCb).toBeDefined();
  });

  it("records a hint arrival with no conversation id and an unknown route", async () => {
    const mod = await load();
    const latency = await import("./messaging/latency");
    mod.joinInboxRoom("user-1");
    await flush();

    const channel = find("notification:user-1");
    emit(channel, "chat:invalidate", {});

    const arrivals = latency.recentHintArrivals();
    expect(arrivals).toHaveLength(1);
    expect(arrivals[0]).toMatchObject({ conversationId: null, channelStatus: "joined", route: null });
    expect(arrivals[0]?.at).toBeGreaterThanOrEqual(0);

    // Recorded BEFORE the identity guard: a fenced hint still leaves a trace.
    mod.leaveInboxRoom();
    emit(channel, "chat:invalidate", { conversationId: "c-1" });
    expect(latency.recentHintArrivals()).toHaveLength(2);
    expect(latency.recentHintArrivals()[1]?.conversationId).toBe("c-1");
  });
});

describe("onRealtime", () => {
  it("stops delivering after unsubscribe", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    const off = mod.onRealtime("feed:changed", (p) => seen.push(p));
    mod.connectRealtime();
    await flush();
    const feed = find("feed");

    emit(feed, "post:changed", { postId: "a" });
    off();
    emit(feed, "post:changed", { postId: "b" });

    expect(seen).toEqual([{ postId: "a" }]);
  });
});

describe("teardown", () => {
  it("removes the feed and post channels on leave/disconnect", async () => {
    const mod = await load();
    mod.connectRealtime();
    mod.joinPostRoom("p1");
    await flush();

    mod.leavePostRoom("p1");
    expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);

    mod.disconnectRealtime();
    expect(clientMock.removeChannel).toHaveBeenCalledTimes(2);
  });
});

describe("connection resilience", () => {
  it("re-applies the access token on every auth change (token refresh)", async () => {
    const getListener = captureAuthListener();
    const mod = await load();
    mod.connectRealtime();
    await flush();
    clientMock.realtime.setAuth.mockClear();

    getListener()?.("TOKEN_REFRESHED", { access_token: "tok-refreshed" });

    expect(clientMock.realtime.setAuth).toHaveBeenCalledWith("tok-refreshed");
  });

  it("tears down user-scoped channels when the session is signed out", async () => {
    const getListener = captureAuthListener();
    const mod = await load();
    mod.connectRealtime();
    mod.joinInboxRoom("user-1");
    await flush();

    getListener()?.("SIGNED_OUT", null);

    expect(clientMock.removeChannel).toHaveBeenCalledTimes(2);
    // The listener registry survives sign-out so consumers keep their handlers.
    const subscription = clientMock.auth.onAuthStateChange.mock.results.at(-1)?.value
      ?.data?.subscription;
    expect(subscription?.unsubscribe).toHaveBeenCalled();
  });

  // Would-be-red without the ensureClient fix: a cached client whose auth
  // mirror is missing used to early-return, so the mirror was never
  // re-attached and the socket kept the token it was opened with.
  it("re-attaches the auth mirror on re-login instead of trusting a cached client", async () => {
    const mod = await load();
    // First attach fails after the client is already cached (e.g. auth
    // storage unavailable mid-boot). Tolerate the throw: the state under
    // test is the cached client left WITHOUT a mirror.
    clientMock.auth.onAuthStateChange.mockImplementationOnce(() => {
      throw new Error("mirror unavailable");
    });
    try {
      mod.connectRealtime();
    } catch {
      /* attach failed; client stays cached with no mirror */
    }
    expect(clientMock.auth.onAuthStateChange).toHaveBeenCalledTimes(1);

    const getListener = captureAuthListener();
    mod.connectRealtime(); // next sign-in on the same client
    await flush();
    expect(clientMock.auth.onAuthStateChange).toHaveBeenCalledTimes(2);
    clientMock.realtime.setAuth.mockClear();
    getListener()?.("TOKEN_REFRESHED", { access_token: "tok-after-retry" });
    expect(clientMock.realtime.setAuth).toHaveBeenCalledWith("tok-after-retry");

    // Full cycle: sign-out tears the mirror down, sign-in re-attaches it.
    getListener()?.("SIGNED_OUT", null);
    mod.connectRealtime();
    await flush();
    expect(clientMock.auth.onAuthStateChange).toHaveBeenCalledTimes(3);
    clientMock.realtime.setAuth.mockClear();
    getListener()?.("SIGNED_IN", { access_token: "tok-relogin" });
    expect(clientMock.realtime.setAuth).toHaveBeenCalledWith("tok-relogin");
  });

  it("reconnects a dropped feed channel with backoff and resets after a good subscribe", async () => {
    vi.useFakeTimers();
    try {
      const mod = await load();
      mod.connectRealtime();
      await vi.advanceTimersByTimeAsync(0);
      expect(liveFeedCount()).toBe(1);

      lastOf("feed").statusCb?.("CHANNEL_ERROR");
      expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);
      expect(liveFeedCount()).toBe(0);

      // First retry lands after 1s.
      await vi.advanceTimersByTimeAsync(999);
      expect(liveFeedCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(liveFeedCount()).toBe(1);
      expect(clientMock.channel).toHaveBeenCalledTimes(2);

      // A retried subscribe that fails on arrival is torn down and retried
      // again; two failures in a row double the wait to 2s.
      subscribeState.status = "CHANNEL_ERROR";
      lastOf("feed").statusCb?.("TIMED_OUT");
      await vi.advanceTimersByTimeAsync(999);
      expect(liveFeedCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(clientMock.channel).toHaveBeenCalledTimes(3);
      expect(liveFeedCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_999);
      expect(liveFeedCount()).toBe(0);

      subscribeState.status = "SUBSCRIBED";
      await vi.advanceTimersByTimeAsync(1);
      expect(liveFeedCount()).toBe(1);

      // A successful subscribe resets the counter: the next retry is 1s again.
      lastOf("feed").statusCb?.("CHANNEL_ERROR");
      await vi.advanceTimersByTimeAsync(999);
      expect(liveFeedCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(liveFeedCount()).toBe(1);
      expect(clientMock.channel).toHaveBeenCalledTimes(5);
    } finally {
      subscribeState.status = "SUBSCRIBED";
      vi.useRealTimers();
    }
  });

  it("cancels a pending reconnect when realtime is disconnected", async () => {
    vi.useFakeTimers();
    try {
      const mod = await load();
      mod.connectRealtime();
      await vi.advanceTimersByTimeAsync(0);

      lastOf("feed").statusCb?.("CHANNEL_ERROR");
      mod.disconnectRealtime();

      await vi.advanceTimersByTimeAsync(60_000);
      expect(liveFeedCount()).toBe(0);
      expect(clientMock.channel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the previous user's inbox channel on an account switch", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("notification:added", (p) => seen.push(p));
    mod.connectRealtime();
    mod.joinInboxRoom("user-1");
    await flush();
    expect(feedCount("notification:user-1")).toBe(1);

    mod.joinInboxRoom("user-2");
    await flush();

    expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);
    expect(feedCount("notification:user-2")).toBe(1);
    emit(find("notification:user-2"), "notification:added", { op: "insert" });
    expect(seen).toEqual([{ op: "insert" }]);
  });
});

describe("app rating aggregate", () => {
  it("subscribes to the private topic and forwards only the aggregate", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("app-rating:changed", (p) => seen.push(p));
    const leave = mod.joinAppRatingRoom();
    await flush();

    const channel = find("app-rating");
    expect(channel.opts.config?.private).toBe(true);

    emit(channel, "rating:changed", { average: 4.25, count: 8 });
    expect(seen).toEqual([{ average: 4.25, count: 8 }]);

    leave();
  });

  it("drops malformed or per-user-shaped payloads", async () => {
    const mod = await load();
    const seen: unknown[] = [];
    mod.onRealtime("app-rating:changed", (p) => seen.push(p));
    const leave = mod.joinAppRatingRoom();
    await flush();

    const channel = find("app-rating");
    for (const payload of [
      { average: 4, count: 2, score: 5 },
      { average: 4, count: 2, userId: "u1" },
      { average: 4, count: 2, rows: [{ user: "u1", score: 4 }] },
      { count: 2 },
      { average: 9, count: 2 },
      { average: null, count: 2 },
      { average: 4, count: -1 },
      { average: 4, count: 1.5 },
      { average: "4", count: 2 },
    ]) {
      emit(channel, "rating:changed", payload);
    }
    expect(seen).toEqual([]);

    leave();
  });

  it("refcounts subscribers and removes the channel with the last one", async () => {
    const mod = await load();
    const leaveA = mod.joinAppRatingRoom();
    const leaveB = mod.joinAppRatingRoom();
    await flush();
    expect(channels.filter((c) => c.topic === "app-rating")).toHaveLength(1);

    leaveA();
    expect(clientMock.removeChannel).not.toHaveBeenCalled();
    leaveB();
    expect(clientMock.removeChannel).toHaveBeenCalledTimes(1);

    const channel = find("app-rating");
    emit(channel, "rating:changed", { average: 4, count: 1 });
    expect(clientMock.removeChannel).toHaveBeenCalledWith(channel);
  });

  it("publishes nothing from the client", async () => {
    const mod = await load() as unknown as Record<string, unknown>;
    expect(mod.publishAppRatingAggregate).toBeUndefined();
    expect(clientMock.channel).not.toHaveBeenCalled();
  });

  it("tears the channel down on disconnect", async () => {
    const mod = await load();
    mod.joinAppRatingRoom();
    await flush();
    const channel = find("app-rating");

    mod.disconnectRealtime();

    expect(clientMock.removeChannel).toHaveBeenCalledWith(channel);
  });
});
