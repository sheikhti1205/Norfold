import { describe, expect, it } from "vitest";
import {
  dismissibleWakes,
  newestPeerPosition,
  parseChatNotificationArrivals,
  positionedUnread,
  provenReadThrough,
  unpositionedPeer,
  unreadAfterRead,
  wakeCovered,
  type ChatNotificationArrival,
  type ChatUnreadMessage,
} from "./chatNotifications";

/**
 * A read clears a conversation's notification only for a wake the local state
 * proves covered. No clock takes part, and a wake carries no message identity,
 * so coverage is the conversation's own read state.
 */

const CONVERSATION = "22222222-2222-4222-8222-222222222222";
const OTHER = "44444444-4444-4444-8444-444444444444";
const WAKE = "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10";
const SECOND_WAKE = "5b3d7e91-2c4f-4a8b-9d1e-6f0a2c4b8d31";
const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const PEER = "33333333-3333-4333-8333-333333333333";

function arrival(notificationId: string, conversationId = CONVERSATION): ChatNotificationArrival {
  return { notificationId, conversationId };
}

function peer(sequence: number, over: Partial<ChatUnreadMessage> = {}): ChatUnreadMessage {
  return { authorId: PEER, server: { sequence }, ...over };
}

function floors(...entries: [string, number][]): ReadonlyMap<string, number> {
  return new Map(entries);
}

describe("one unread rule for positioned rows, one named fail-closed rule", () => {
  it("counts a peer row past the stored cursor", () => {
    expect(positionedUnread(peer(11), ACCOUNT, 10)).toBe(true);
  });

  it("counts nothing the cursor or the row itself proves read", () => {
    expect(positionedUnread(peer(10), ACCOUNT, 10)).toBe(false);
    expect(positionedUnread(peer(11, { readLocally: true }), ACCOUNT, 10)).toBe(false);
    expect(positionedUnread(peer(11, { unsentAt: 5 }), ACCOUNT, 10)).toBe(false);
    expect(positionedUnread(peer(11, { authorId: ACCOUNT }), ACCOUNT, 10)).toBe(false);
  });

  it("never invents a position for an unpositioned row", () => {
    // The badge must not count a row it cannot place: a count that can never
    // fall would never clear. The ruled-out positions are named, not guessed.
    for (const server of [undefined, null, { sequence: 0 }, { sequence: -1 },
      { sequence: 1.5 }, { sequence: Number.NaN }] as const) {
      expect(positionedUnread({ authorId: PEER, server }, ACCOUNT, 10)).toBe(false);
      expect(unpositionedPeer({ authorId: PEER, server }, ACCOUNT)).toBe(true);
    }
  });

  it("keeps a wake for a peer row it cannot place", () => {
    // The named fail-closed side of the same row: unread for coverage, absent
    // from the badge.
    const messages = [{ authorId: PEER }];
    expect(unreadAfterRead(messages, ACCOUNT, 10)).toBe(true);
    expect(wakeCovered(messages, ACCOUNT, 10)).toBe(false);
  });

  it("never counts the reader's own or an erased row as unpositioned", () => {
    expect(unpositionedPeer({ authorId: ACCOUNT }, ACCOUNT)).toBe(false);
    expect(unpositionedPeer({ authorId: PEER, unsentAt: 5 }, ACCOUNT)).toBe(false);
    expect(unpositionedPeer(peer(3), ACCOUNT)).toBe(false);
  });
});

describe("unread is the local conversation state after the commit", () => {
  it("counts a peer message the commit did not reach", () => {
    expect(unreadAfterRead([peer(10), peer(11)], ACCOUNT, 10)).toBe(true);
  });

  it("counts nothing when the commit reached the newest peer message", () => {
    expect(unreadAfterRead([peer(10), peer(11)], ACCOUNT, 11)).toBe(false);
  });

  it("keeps a conversation with an unread row unproven", () => {
    expect(wakeCovered([peer(10, { readLocally: true }), peer(11)], ACCOUNT, 10)).toBe(false);
  });

  it("keeps the notification when the boundary itself is unusable", () => {
    for (const boundary of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(unreadAfterRead([peer(1)], ACCOUNT, boundary)).toBe(true);
    }
  });
});

describe("a wake is cleared only when the conversation proves it covered", () => {
  const through = (messages: ChatUnreadMessage[]) => provenReadThrough(messages, ACCOUNT);

  it("proves only what the rows themselves show read", () => {
    expect(through([peer(5, { readLocally: true }), peer(9)])).toBe(5);
    // An erased row is not evidence that anything was read.
    expect(through([peer(9, { unsentAt: 5 })])).toBe(0);
    expect(newestPeerPosition([peer(5, { readLocally: true }), peer(9)], ACCOUNT)).toBe(9);
  });

  it("never names a wake with no recorded position", () => {
    // Nothing shows the wake is older than the messages this read accounts for.
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, [peer(9, { readLocally: true })], ACCOUNT, floors()))
      .toEqual([]);
  });

  it("keeps a wake that no read has moved past yet", () => {
    // The wake was listed while the conversation stood at 5. Nothing read since
    // proves its message is below the boundary.
    const messages = [peer(5, { readLocally: true })];
    expect(wakeCovered(messages, ACCOUNT, 5)).toBe(false);
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, messages, ACCOUNT, floors([WAKE, 5]))).toEqual([]);
  });

  it("clears the wake once a read reaches past the position it was listed at", () => {
    const messages = [peer(5, { readLocally: true }), peer(7, { readLocally: true })];
    expect(wakeCovered(messages, ACCOUNT, 5)).toBe(true);
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, messages, ACCOUNT, floors([WAKE, 5]))).toEqual([WAKE]);
  });

  it("survives the read that races a message the device has not received yet", () => {
    // The wake is already on the device. The read commits, and the message it
    // announces is still absent from the local state at evidence time: the
    // conversation looks caught up, but nothing accounts for the wake.
    const beforeMessage = [peer(5, { readLocally: true })];
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, beforeMessage, ACCOUNT, floors([WAKE, 5])))
      .toEqual([]);
    // The message arrives and the reader's next read does cover it.
    const afterMessage = [peer(5, { readLocally: true }), peer(7, { readLocally: true })];
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, afterMessage, ACCOUNT, floors([WAKE, 5])))
      .toEqual([WAKE]);
  });

  it("clears a legacy wake by the same proof, with no payload metadata", () => {
    // Nothing on the wake is read here: only the conversation state.
    const messages = [peer(4, { readLocally: true }), peer(6, { readLocally: true })];
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, messages, ACCOUNT, floors([WAKE, 4]))).toEqual([WAKE]);
  });

  it("never names another conversation's wake", () => {
    const messages = [peer(9, { readLocally: true })];
    const arrivals = [arrival(WAKE), arrival(SECOND_WAKE, OTHER)];
    expect(dismissibleWakes(arrivals, CONVERSATION, messages, ACCOUNT, floors([WAKE, 5], [SECOND_WAKE, 5])))
      .toEqual([WAKE]);
  });

  it("is the same set for the same committed state, whoever asks", () => {
    const messages = [peer(5, { readLocally: true }), peer(7, { readLocally: true })];
    const at = floors([WAKE, 5]);
    const route = dismissibleWakes([arrival(WAKE)], CONVERSATION, messages, ACCOUNT, at);
    const dock = dismissibleWakes([arrival(WAKE)], CONVERSATION, messages, ACCOUNT, at);
    expect(route).toEqual(dock);
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, [peer(5, { readLocally: true })], ACCOUNT, at)).toEqual([]);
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
