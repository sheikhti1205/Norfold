import { describe, expect, it } from "vitest";
import {
  dismissibleWakes,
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
 * so coverage is movement: the read position after the commit has to stand past
 * the position recorded when the wake was first listed.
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

function read(sequence: number): ChatUnreadMessage {
  return peer(sequence, { readLocally: true });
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

  it("never counts the reader's own or an erased row as unpositioned", () => {
    expect(unpositionedPeer({ authorId: ACCOUNT }, ACCOUNT)).toBe(false);
    expect(unpositionedPeer({ authorId: PEER, unsentAt: 5 }, ACCOUNT)).toBe(false);
    expect(unpositionedPeer(peer(3), ACCOUNT)).toBe(false);
  });

  it("counts an unpositioned peer row as unread for a commit's own verdict", () => {
    // The verdict asked of the commit itself still fails closed. It is not the
    // dismissal decision, which cannot hold a wake on a row no read can clear.
    expect(unreadAfterRead([{ authorId: PEER }], ACCOUNT, 10)).toBe(true);
    expect(wakeCovered([read(5), { authorId: PEER }], ACCOUNT, 5)).toBe(false);
  });
});

describe("unread is the local conversation state after the commit", () => {
  it("counts a peer message the commit did not reach", () => {
    expect(unreadAfterRead([peer(10), peer(11)], ACCOUNT, 10)).toBe(true);
  });

  it("counts nothing when the commit reached the newest peer message", () => {
    expect(unreadAfterRead([peer(10), peer(11)], ACCOUNT, 11)).toBe(false);
  });

  it("keeps the notification when the boundary itself is unusable", () => {
    for (const boundary of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      expect(unreadAfterRead([peer(1)], ACCOUNT, boundary)).toBe(true);
    }
  });
});

describe("the read position the rows themselves prove", () => {
  it("proves only what the rows show read", () => {
    expect(provenReadThrough([read(5), peer(9)], ACCOUNT)).toBe(5);
    // An erased row is not evidence that anything was read.
    expect(provenReadThrough([peer(9, { unsentAt: 5 })], ACCOUNT)).toBe(0);
    // Nothing proves a position for the reader's own message either.
    expect(provenReadThrough([peer(9, { authorId: ACCOUNT, readLocally: true })], ACCOUNT)).toBe(0);
  });
});

describe("a wake is cleared by the read that moves the position past it", () => {
  it("clears the wake on the read that first reads its message", () => {
    // Read through 5 when the wake was listed; this read reads 7. A floor taken
    // after the commit would sit at 7 and could never be passed, which is the
    // notification that stayed in the shade until another message arrived.
    const after = [read(5), read(7)];
    expect(wakeCovered(after, ACCOUNT, 5)).toBe(true);
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, after, ACCOUNT, floors([WAKE, 5])))
      .toEqual([WAKE]);
  });

  it("keeps the wake when the read ended where it started", () => {
    expect(wakeCovered([read(5)], ACCOUNT, 5)).toBe(false);
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, [read(5)], ACCOUNT, floors([WAKE, 5])))
      .toEqual([]);
  });

  it("keeps the wake while a positioned message is still unread", () => {
    // The advance is real, but the unread message may be the one the wake
    // announces, so nothing here proves the wake covered.
    expect(wakeCovered([read(5), read(7), peer(9)], ACCOUNT, 5)).toBe(false);
  });

  it("does not hold the wake on a row with no position once the position advances", () => {
    // No commit can mark an unpositioned row read, so holding wakes on it would
    // hold them forever while the badge reads zero. The advance past the floor
    // is the stated escape hatch; the badge still ignores the row.
    const after = [read(5), read(7), { authorId: PEER }];
    expect(unpositionedPeer({ authorId: PEER }, ACCOUNT)).toBe(true);
    expect(wakeCovered(after, ACCOUNT, 5)).toBe(true);
  });

  it("clears only the wake its own floor and this state cover", () => {
    const after = [read(5), read(7)];
    const arrivals = [arrival(WAKE), arrival(SECOND_WAKE)];
    expect(dismissibleWakes(arrivals, CONVERSATION, after, ACCOUNT, floors([WAKE, 5], [SECOND_WAKE, 7])))
      .toEqual([WAKE]);
  });

  it("never names a wake with no recorded position", () => {
    // Nothing shows the wake is older than the messages this read accounts for.
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, [read(9)], ACCOUNT, floors())).toEqual([]);
  });

  it("never names another conversation's wake", () => {
    const arrivals = [arrival(WAKE), arrival(SECOND_WAKE, OTHER)];
    expect(dismissibleWakes(arrivals, CONVERSATION, [read(9)], ACCOUNT, floors([WAKE, 5], [SECOND_WAKE, 5])))
      .toEqual([WAKE]);
  });

  it("is the same set for the same state, whoever asks", () => {
    const after = [read(5), read(7)];
    const at = floors([WAKE, 5]);
    const route = dismissibleWakes([arrival(WAKE)], CONVERSATION, after, ACCOUNT, at);
    const dock = dismissibleWakes([arrival(WAKE)], CONVERSATION, after, ACCOUNT, at);
    expect(route).toEqual(dock);
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, [read(5)], ACCOUNT, at)).toEqual([]);
  });
});

describe("a wake that names its own message", () => {
  const MESSAGE = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
  const named = (notificationId = WAKE): ChatNotificationArrival =>
    ({ notificationId, conversationId: CONVERSATION, messageId: MESSAGE });

  it("is cleared only by that message being read, never by movement", () => {
    // The position moved past the floor, but the wake's own message is not in
    // local state, so nothing proves the message the reader was told about.
    expect(dismissibleWakes([named()], CONVERSATION, [read(9)], ACCOUNT, floors([WAKE, 5]))).toEqual([]);
    // The message itself is read: the wake is named even with no recorded floor.
    const own = read(5);
    own.id = MESSAGE;
    expect(dismissibleWakes([named()], CONVERSATION, [own], ACCOUNT, floors())).toEqual([WAKE]);
  });

  it("stays while its message is present but unread, or erased", () => {
    const unread = peer(5);
    unread.id = MESSAGE;
    expect(dismissibleWakes([named()], CONVERSATION, [unread], ACCOUNT, floors([WAKE, 5]))).toEqual([]);
    const erased = peer(5, { unsentAt: 6 });
    erased.id = MESSAGE;
    expect(dismissibleWakes([named()], CONVERSATION, [erased], ACCOUNT, floors([WAKE, 5]))).toEqual([]);
  });

  it("leaves an unnamed wake on the movement proof", () => {
    expect(dismissibleWakes([arrival(WAKE)], CONVERSATION, [read(9)], ACCOUNT, floors([WAKE, 5])))
      .toEqual([WAKE]);
  });
});

describe("the bridge list is untrusted input", () => {
  it("keeps a named message only when it is a uuid", () => {
    const message = "9c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f";
    const parsed = parseChatNotificationArrivals({
      notifications: [
        { notificationId: WAKE, conversationId: CONVERSATION, messageId: message },
        { notificationId: SECOND_WAKE, conversationId: CONVERSATION, messageId: "not-a-uuid" },
        { notificationId: WAKE, conversationId: CONVERSATION, messageId: null },
      ],
    });
    expect(parsed[0]).toEqual({ notificationId: WAKE, conversationId: CONVERSATION, messageId: message });
    // A malformed or absent id is dropped to unnamed, which falls back to movement.
    expect(parsed.slice(1).every((entry) => !("messageId" in entry))).toBe(true);
  });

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
