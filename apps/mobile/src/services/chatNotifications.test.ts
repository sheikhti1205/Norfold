import { describe, expect, it } from "vitest";
import {
  coveredByRead,
  parseChatNotificationArrivals,
  type ChatNotificationArrival,
} from "./chatNotifications";

/**
 * The read boundary is what keeps a dismissal honest: only what the reader has
 * actually reached leaves the shade.
 */

const CONVERSATION = "22222222-2222-4222-8222-222222222222";
const OTHER = "44444444-4444-4444-8444-444444444444";

function arrival(notificationId: string, at: number, conversationId = CONVERSATION): ChatNotificationArrival {
  return { notificationId, conversationId, at };
}

describe("a completed read covers only what it reached", () => {
  it("names the notifications posted at or before the boundary", () => {
    const arrivals = [arrival("a", 1_000), arrival("b", 2_000), arrival("c", 3_000)];
    expect(coveredByRead(arrivals, { conversationId: CONVERSATION, boundary: 2_000 }))
      .toEqual(["a", "b"]);
  });

  it("leaves a notification that arrived after the read in the shade", () => {
    // The reader reached their position at 2 000; the message behind `newer`
    // was pushed afterwards, so it is not a message they saw.
    const arrivals = [arrival("read", 2_000), arrival("newer", 2_001)];
    expect(coveredByRead(arrivals, { conversationId: CONVERSATION, boundary: 2_000 }))
      .toEqual(["read"]);
  });

  it("never covers another conversation", () => {
    const arrivals = [arrival("mine", 1_000), arrival("theirs", 500, OTHER)];
    expect(coveredByRead(arrivals, { conversationId: CONVERSATION, boundary: 10_000 }))
      .toEqual(["mine"]);
  });

  it("covers nothing when the read arrived before every notification", () => {
    expect(coveredByRead([arrival("later", 5_000)], { conversationId: CONVERSATION, boundary: 4_999 }))
      .toEqual([]);
  });

  it("is idempotent: covering the same read twice names the same wakes", () => {
    const arrivals = [arrival("a", 1_000)];
    const read = { conversationId: CONVERSATION, boundary: 2_000 };
    expect(coveredByRead(arrivals, read)).toEqual(coveredByRead(arrivals, read));
  });
});

describe("the bridge list is untrusted input", () => {
  it("keeps only well-formed arrivals", () => {
    const parsed = parseChatNotificationArrivals({
      notifications: [
        { notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10", conversationId: CONVERSATION, at: 1_000 },
        { notificationId: "not-a-uuid", conversationId: CONVERSATION, at: 1_000 },
        { notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10", conversationId: "chat", at: 1_000 },
        { notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10", conversationId: CONVERSATION, at: "soon" },
        { notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10", conversationId: CONVERSATION, at: Number.NaN },
        null,
        "entry",
      ],
    });
    expect(parsed).toEqual([{
      notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10",
      conversationId: CONVERSATION,
      at: 1_000,
    }]);
  });

  it("carries no sender, preview or reply token out of the native list", () => {
    const parsed = parseChatNotificationArrivals({
      notifications: [{
        notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10",
        conversationId: CONVERSATION,
        at: 1_000,
        sender: "someone",
        preview: "a message",
        replyToken: "t".repeat(43),
      }],
    });
    expect(parsed).toEqual([{
      notificationId: "8a2f5c1e-3b7d-4c9a-9e1f-2d6b8c4a7e10",
      conversationId: CONVERSATION,
      at: 1_000,
    }]);
  });

  it("reads nothing from anything that is not a notification list", () => {
    for (const value of [null, undefined, "list", 7, [], { notifications: "none" }]) {
      expect(parseChatNotificationArrivals(value)).toEqual([]);
    }
  });
});
