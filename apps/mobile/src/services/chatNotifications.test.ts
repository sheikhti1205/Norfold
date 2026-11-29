import { describe, expect, it } from "vitest";
import {
  dismissibleAfterRead,
  parseChatNotificationArrivals,
  unreadAfterRead,
  type ChatNotificationArrival,
} from "./chatNotifications";

/**
 * A read clears a conversation's notification only when the conversation has
 * nothing unread afterwards. No clock and no message sequence take part.
 */

const CONVERSATION = "22222222-2222-4222-8222-222222222222";
const OTHER = "44444444-4444-4444-8444-444444444444";
const WAKE = "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";

function arrival(notificationId: string, conversationId = CONVERSATION): ChatNotificationArrival {
  return { notificationId, conversationId };
}

describe("a completed read dismisses only a conversation with nothing unread", () => {
  it("clears the notification when the read reached the end", () => {
    expect(dismissibleAfterRead([arrival(WAKE)], CONVERSATION, false)).toEqual([WAKE]);
  });

  it("keeps the notification while a message remains unread", () => {
    expect(dismissibleAfterRead([arrival(WAKE)], CONVERSATION, true)).toEqual([]);
  });

  it("clears a legacy wake that carries no metadata", () => {
    // The rule needs no payload field, so wakes presented before any of this
    // existed are covered by the same decision.
    expect(dismissibleAfterRead([arrival(WAKE)], CONVERSATION, false)).toEqual([WAKE]);
  });

  it("never names another conversation's wake", () => {
    const arrivals = [arrival(WAKE), arrival("5b3d7e91-2c4f-4a8b-9d1e-6f0a2c4b8d31", OTHER)];
    expect(dismissibleAfterRead(arrivals, CONVERSATION, false)).toEqual([WAKE]);
  });

  it("is the same set for the same committed state, whoever asks", () => {
    const arrivals = [arrival(WAKE)];
    // The route and the dock both reach this through one thread read, so the
    // decision cannot depend on which surface performed it.
    const route = dismissibleAfterRead(arrivals, CONVERSATION, false);
    const dock = dismissibleAfterRead(arrivals, CONVERSATION, false);
    expect(route).toEqual(dock);
    expect(dismissibleAfterRead(arrivals, CONVERSATION, true))
      .toEqual(dismissibleAfterRead(arrivals, CONVERSATION, true));
  });
});

describe("unread is the local conversation state after the commit", () => {
  const peer = (sequence: number, over: Partial<{ authorId: string; readLocally: boolean; unsentAt: number }> = {}) => ({
    authorId: "peer-id",
    server: { sequence },
    ...over,
  });

  it("counts a peer message the commit did not reach", () => {
    expect(unreadAfterRead([peer(10), peer(11)], ACCOUNT, 10)).toBe(true);
  });

  it("counts nothing when the commit reached the newest peer message", () => {
    expect(unreadAfterRead([peer(10), peer(11)], ACCOUNT, 11)).toBe(false);
  });

  it("never counts the reader's own messages", () => {
    expect(unreadAfterRead([peer(11, { authorId: ACCOUNT })], ACCOUNT, 10)).toBe(false);
  });

  it("never counts a message already marked read", () => {
    expect(unreadAfterRead([peer(11, { readLocally: true })], ACCOUNT, 10)).toBe(false);
  });

  it("never counts an unsent message", () => {
    expect(unreadAfterRead([peer(11, { unsentAt: 5 })], ACCOUNT, 10)).toBe(false);
  });

  it("counts a peer message whose position it cannot prove", () => {
    // No usable sequence means the message cannot be shown to be read, so the
    // conversation still counts as unread and its wake stays. A real sequence
    // is positive, so zero, a negative value and a fraction are equally
    // unusable.
    const unusable = [undefined, null, { sequence: 0 }, { sequence: -1 },
      { sequence: 1.5 }, { sequence: Number.NaN }] as const;
    for (const server of unusable) {
      expect(unreadAfterRead([{ authorId: "peer-id", server }], ACCOUNT, 10)).toBe(true);
    }
  });

  it("keeps the wake when the only peer message has no usable sequence", () => {
    // The one-expression consequence of the rule above, at the dismissal edge:
    // a conversation that cannot be proved caught up is not cleared.
    const unread = unreadAfterRead([{ authorId: "peer-id" }], ACCOUNT, 10);
    expect(dismissibleAfterRead([arrival(WAKE)], CONVERSATION, unread)).toEqual([]);
  });

  it("keeps the notification when the boundary itself is unusable", () => {
    // A conversation that cannot be shown to be caught up keeps its wake.
    for (const boundary of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(unreadAfterRead([peer(1)], ACCOUNT, boundary)).toBe(true);
    }
  });
});

describe("the bridge list is untrusted input", () => {
  it("keeps identity only and drops a malformed row", () => {
    const parsed = parseChatNotificationArrivals({
      notifications: [
        { notificationId: WAKE, conversationId: CONVERSATION },
        { notificationId: "not-a-uuid", conversationId: CONVERSATION },
        { notificationId: WAKE, conversationId: "chat" },
        null,
        "entry",
      ],
    });
    expect(parsed).toEqual([{ notificationId: WAKE, conversationId: CONVERSATION }]);
  });

  it("ignores every extra field the platform may attach", () => {
    const parsed = parseChatNotificationArrivals({
      notifications: [{
        notificationId: WAKE,
        conversationId: CONVERSATION,
        sender: "someone",
        preview: "a message",
        replyToken: "t".repeat(43),
        sequence: 42,
        at: 1_700_000_000_000,
      }],
    });
    expect(parsed).toEqual([{ notificationId: WAKE, conversationId: CONVERSATION }]);
  });

  it("reads nothing from anything that is not a notification list", () => {
    for (const value of [null, undefined, "list", 7, [], { notifications: "none" }]) {
      expect(parseChatNotificationArrivals(value)).toEqual([]);
    }
  });
});
