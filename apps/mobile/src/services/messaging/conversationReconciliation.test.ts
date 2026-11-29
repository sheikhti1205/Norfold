// @vitest-environment node
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it } from "vitest";
import { openWebMessagingHistory } from "./indexedDbHistory";
import type { MessagingHistory, MailboxEnvelope } from "./history";
import type { ConversationHead } from "./conversationHead";
import { reconcileConversation } from "./conversationReconciliation";
import { createMessagingSession } from "./session";

const accountId = "00000000-0000-4000-8000-000000000001", deviceId = "00000000-0000-4000-8000-000000000002";
const conversationId = "00000000-0000-4000-8000-000000000003", peer = "00000000-0000-4000-8000-000000000004";
const messageId = "00000000-0000-4000-8000-000000000005";
const head: ConversationHead = { accountId, conversationId, epoch: "epoch-a", streamId: "stream-a", revision: 1,
  position: 1, messageHead: 1, stateHead: 0, serverTime: 1_000 };
const envelope: MailboxEnvelope = { accountId, deviceId, mailboxId: "00000000-0000-4000-8000-000000000006", event: {
  kind: "TEXT", eventId: messageId, sequence: 90, message: { id: messageId, conversationId,
    authorId: peer, recipientId: accountId, body: "Real persisted fixture", messageType: "TEXT" } } };
const entry = { position: 1, kind: "MESSAGE", sourceId: messageId, messageId, publishedAt: 900, envelope };
const page = () => ({ head, afterPosition: 0, throughPosition: 1, entries: [entry] });
const handles: MessagingHistory[] = [];
afterEach(async () => { for (const h of handles.splice(0)) await h.close(); });
async function history() { const h = await openWebMessagingHistory({ accountId, deviceId }, { indexedDB: new IDBFactory() }); handles.push(h); return h; }

it("commits a complete prefix only after its canonical message has durably persisted", async () => {
  const h = await history();
  await reconcileConversation({ accountId, deviceId }, h, head, async () => page(), () => {});
  expect((await h.getMessage(messageId))?.body).toBe("Real persisted fixture");
  expect(await h.getConversationCheckpoint(conversationId)).toEqual(head);
});
it("leaves settlement to the caller: it raises no RPC of its own", async () => {
  const h = await history(), steps: string[] = [];
  await reconcileConversation({ accountId, deviceId }, h, head, async () => page(), () => {
    steps.push("live");
  });
  // Durable rows and the committed checkpoint are the whole contract here; the
  // session, not this function, decides when the applied cursor is raised.
  expect(steps.length).toBeGreaterThan(0);
  expect((await h.getMessage(messageId))?.body).toBe("Real persisted fixture");
  expect(await h.getConversationCheckpoint(conversationId)).toEqual(head);
});
it.each([
  { throughPosition: 0 }, { afterPosition: 1 }, { entries: [] },
  { entries: [{ ...entry, position: 2 }] }, { head: { ...head, epoch: "changed" } },
  { entries: [{ ...entry, envelope: { ...envelope, accountId: peer } }] },
])("rejects an incomplete/mixed-authority page before any write: %j", async change => {
  const h = await history();
  await expect(reconcileConversation({ accountId, deviceId }, h, head, async () => ({ ...page(), ...change }), () => {})).rejects.toThrow();
  expect(await h.getConversationCheckpoint(conversationId)).toBeNull(); expect(await h.getMessage(messageId)).toBeNull();
});
it("keeps a redelivered page idempotent when its cursor was lost", async () => {
  const h = await history();
  await reconcileConversation({ accountId, deviceId }, h, head, async () => page(), () => {});
  expect(await h.getConversationCheckpoint(conversationId)).toEqual(head);
  // A settlement that never reached the server costs a redelivery, not a row:
  // the same envelope is applied again without a conflict or a duplicate.
  await expect(h.persistInbound(envelope)).resolves.toBeDefined();
  expect((await h.listMessages(conversationId)).filter(row => row.id === messageId)).toHaveLength(1);
  expect((await h.getMessage(messageId))?.server?.sequence).toBe(90);
});
it("persists explicit unavailable metadata without inventing a historical message body", async () => {
  const h = await history();
  await reconcileConversation({ accountId, deviceId }, h, head, async () => ({ ...page(), entries: [
    { position: 1, kind: "MESSAGE", sourceId: messageId, messageId, publishedAt: 900, disposition: "UNAVAILABLE" },
  ] }), () => {});
  expect(await h.getMessage(messageId)).toBeNull();
  expect(await h.listConversationUnavailable(conversationId)).toEqual([
    { accountId, conversationId, streamId: "stream-a", position: 1, sourceId: messageId, messageId, publishedAt: 900 },
  ]);
  expect(await h.getConversationCheckpoint(conversationId)).toEqual(head);
});
it("aborts before cursor certification when account authority changes during a page fetch", async () => {
  const h = await history(); let live = true;
  await expect(reconcileConversation({ accountId, deviceId }, h, head, async () => { live = false; return page(); }, () => {
    if (!live) throw Error("account changed");
  })).rejects.toThrow("account changed");
  expect(await h.getConversationCheckpoint(conversationId)).toBeNull(); expect(await h.getMessage(messageId)).toBeNull();
});

it("uses the actual session's state-first RPC path and skips range replay only for an equal durable prefix", async () => {
  const h = await history(), calls: string[] = [], gates: string[] = [];
  const session = createMessagingSession({ accountId, deviceId }, h, async input => {
    calls.push(input.action);
    if (input.action === "STATE_SYNC") return [];
    if (input.action === "HEAD") return head;
    if (input.action === "CONVERSATION_SYNC") return page();
    if (input.action === "ACK_CONVERSATION") {
      // The cursor is raised only after the durable checkpoint names the range.
      expect(await h.getConversationCheckpoint(conversationId)).toEqual(head);
      expect(input.args.conversationId).toBe(conversationId);
      expect(input.args.appliedThrough).toBe(1);
      return input.args.appliedThrough as number;
    }
    throw Error("unexpected action " + input.action);
  });
  await session.reconcileConversation(conversationId, gate => { gates.push(gate.mode); });
  // The state page and the head are independent reads issued together, so
  // either can land first; the range follows both.
  expect([...calls.slice(0, 2)].sort()).toEqual(["HEAD", "STATE_SYNC"]);
  expect(calls.slice(2)).toEqual(["CONVERSATION_SYNC", "ACK_CONVERSATION"]);
  expect(gates).toEqual(["blocking", "ready"]);
  calls.length = 0;
  await session.reconcileConversation(conversationId);
  expect([...calls].sort()).toEqual(["HEAD", "STATE_SYNC"]);
  expect((await h.getMessage(messageId))?.body).toBe("Real persisted fixture");
  await session.close();
});

it("applies page erasures before its older available body and never resurrects it", async () => {
  const h = await history(), stateId = "00000000-0000-4000-8000-000000000007";
  const target = { ...head, position: 2, stateHead: 2 };
  const state = { position: 2, kind: "STATE", sourceId: stateId, messageId, publishedAt: 950,
    change: { accountId, deviceId, change: { kind: "UNSEND", eventId: stateId, sequence: 1,
      conversationId, messageId, authorId: peer, recipientId: accountId, messageSequence: 90, occurredAt: 950 } } };
  await reconcileConversation({ accountId, deviceId }, h, target,
    async () => ({ head: target, afterPosition: 0, throughPosition: 2, entries: [entry, state] }), () => {});
  // The erasure is durable before the checkpoint, and the older body is gone.
  expect((await h.getMessage(messageId))?.unsentAt).toBe(950);
  expect((await h.getMessage(messageId))?.body).toBe("");
  expect(await h.getConversationCheckpoint(conversationId)).toEqual(target);
  expect(await h.getStateCursor()).toBeNull();
});
it("never certifies a partial multi-page range, then safely replays durable unavailable records", async () => {
  const h = await history(), target = { ...head, position: 101, messageHead: 101 };
  const fetch = async (_head: ConversationHead, after: number) => {
    const through = Math.min(after + 100, 101);
    return { head: target, afterPosition: after, throughPosition: through, entries: Array.from({ length: through - after }, (_, i) => {
      const position = after + i + 1, id = `00000000-0000-4000-8000-${position.toString(16).padStart(12, "0")}`;
      return { position, kind: "MESSAGE", sourceId: id, messageId: id, publishedAt: 900, disposition: "UNAVAILABLE" };
    }) };
  };
  await expect(reconcileConversation({ accountId, deviceId }, h, target, async (head, after) => {
    if (after === 100) throw Error("offline second page"); return fetch(head, after);
  }, () => {})).rejects.toThrow("offline second page");
  expect(await h.getConversationCheckpoint(conversationId)).toBeNull();
  expect(await h.listConversationUnavailable(conversationId)).toHaveLength(100);
  const resumed: number[] = [];
  await reconcileConversation({ accountId, deviceId }, h, target, async (head, after) => {
    resumed.push(after); return fetch(head, after);
  }, () => {});
  expect(resumed).toEqual([100]);
  expect(await h.listConversationUnavailable(conversationId)).toHaveLength(101);
  expect(await h.getConversationCheckpoint(conversationId)).toEqual(target);
});

it("makes durable finite progress across the 100-page wake budget without certifying a partial target", async () => {
  const h = await history(), target = { ...head, position: 10_001, messageHead: 10_001 };
  // This test isolates page-budget/resume bookkeeping. Per-entry unavailable
  // persistence has separate actual-adapter coverage; it is not body recovery.
  const bookkeeping = { ...h, recordConversationUnavailable: async () => {} };
  const seen: number[] = [];
  const fetch = async (_head: ConversationHead, after: number) => {
    seen.push(after); const through = Math.min(after + 100, target.position);
    return { head: target, afterPosition: after, throughPosition: through,
      entries: Array.from({ length: through - after }, (_, i) => {
        const position = after + i + 1, id = `00000000-0000-4000-8000-${position.toString(16).padStart(12, "0")}`;
        return { position, kind: "MESSAGE", sourceId: id, messageId: id, publishedAt: 900, disposition: "UNAVAILABLE" };
      }) };
  };
  await expect(reconcileConversation({ accountId, deviceId }, bookkeeping, target, fetch, () => {})).rejects.toThrow("incomplete");
  expect(await h.getConversationCheckpoint(conversationId)).toBeNull();
  expect(seen).toHaveLength(100); seen.length = 0;
  await reconcileConversation({ accountId, deviceId }, bookkeeping, target, fetch, () => {});
  expect(seen).toEqual([10_000]); expect(await h.getConversationCheckpoint(conversationId)).toEqual(target);
});

it("never reuses partial retry progress under another relationship or target prefix", async () => {
  const h = await history();
  await h.saveConversationProgress({ target: { ...head, epoch: "old-epoch" }, through: 1 });
  const fetched: number[] = [];
  await reconcileConversation({ accountId, deviceId }, h, head, async (_head, after) => {
    fetched.push(after); return page();
  }, () => {});
  expect(fetched).toEqual([0]); expect((await h.getMessage(messageId))?.body).toBe(envelope.event.message.body);
});

it("reconciles and certifies missing canonical history before the actual queued SEND admission", async () => {
  const h = await history(), ownId = "00000000-0000-4000-8000-000000000008";
  const own = { id: ownId, conversationId, authorId: accountId, recipientId: peer, body: "Queued reply", messageType: "TEXT" as const };
  await h.enqueueOutgoing(own, "epoch-a");
  let sent = false, ownAck = false;
  const session = createMessagingSession({ accountId, deviceId }, h, async input => {
    if (input.action === "STATE_SYNC") return [];
    if (input.action === "HEAD") return head;
    if (input.action === "CONVERSATION_SYNC") return page();
    if (input.action === "SEND") {
      expect(await h.getConversationCheckpoint(conversationId)).toEqual(head);
      expect((await h.getMessage(messageId))?.body).toBe("Real persisted fixture");
      expect(input.args.expectedHead).toEqual(head);
      expect(input.args.expectedEpoch).toBe("epoch-a"); sent = true; return ownId;
    }
    if (input.action === "SYNC") return sent && !ownAck ? [{ ...envelope, mailboxId: ownId, position: 2,
      event: { kind: "TEXT", eventId: ownId, sequence: 91, message: own } }] : [];
    if (input.action === "ACK_CONVERSATION") {
      // The prefix cursor (position 1) and then the echo's own position each
      // arrive as one raise; the greatest one settles both.
      expect(input.args.conversationId).toBe(conversationId);
      if (input.args.appliedThrough === 2) ownAck = true;
      return input.args.appliedThrough as number;
    }
    throw Error("unexpected " + input.action);
  });
  await session.flush(); expect(sent).toBe(true); expect(ownAck).toBe(true);
  expect(await h.listOutbox()).toEqual([]);
  await session.close();
});
it("does not dispatch a queued send when its missing range cannot be closed", async () => {
  const h = await history();
  await h.enqueueOutgoing({ id: "00000000-0000-4000-8000-000000000008", conversationId, authorId: accountId,
    recipientId: peer, body: "Do not dispatch yet", messageType: "TEXT" }, "epoch-a");
  let sent = false;
  const session = createMessagingSession({ accountId, deviceId }, h, async input => {
    if (input.action === "STATE_SYNC" || input.action === "SYNC") return [];
    if (input.action === "HEAD") return head;
    if (input.action === "CONVERSATION_SYNC") return { ...page(), entries: [] };
    if (input.action === "SEND") { sent = true; return input.args.messageId; }
    throw Error("unexpected " + input.action);
  });
  await expect(session.flush()).rejects.toThrow();
  expect(sent).toBe(false); expect(await h.getConversationCheckpoint(conversationId)).toBeNull();
  await session.close();
});

it("keeps queued relationship intent rather than rebinding it to the newly reconciled epoch", async () => {
  const h = await history(), ownId = "00000000-0000-4000-8000-000000000008";
  await h.enqueueOutgoing({ id: ownId, conversationId, authorId: accountId, recipientId: peer,
    body: "Old relationship intent", messageType: "TEXT" }, "epoch-old");
  let attempted = false;
  const session = createMessagingSession({ accountId, deviceId }, h, async input => {
    if (input.action === "STATE_SYNC" || input.action === "SYNC") return [];
    if (input.action === "HEAD") return head;
    if (input.action === "CONVERSATION_SYNC") return page();
    if (input.action === "ACK_CONVERSATION") return input.args.appliedThrough as number;
    if (input.action === "SEND") {
      expect(input.args.expectedEpoch).toBe("epoch-old"); expect(input.args.expectedHead).toEqual(head);
      attempted = true; throw Error("Relationship boundary moved");
    }
    throw Error("unexpected " + input.action);
  });
  await expect(session.flush()).rejects.toThrow("Relationship boundary moved");
  expect(attempted).toBe(true); expect((await h.listOutbox())[0]?.status).toBe("FAILED");
  await session.close();
});
it("rechecks local erasure after missing-range reconciliation before sending a claimed row", async () => {
  const h = await history(), ownId = "00000000-0000-4000-8000-000000000008";
  await h.enqueueOutgoing({ id: ownId, conversationId, authorId: accountId, recipientId: peer,
    body: "Removed on another device", messageType: "TEXT" }, "epoch-a");
  const target = { ...head, messageHead: 0, stateHead: 1 };
  let sent = false;
  const session = createMessagingSession({ accountId, deviceId }, h, async input => {
    if (input.action === "STATE_ACK") return null;
    if (input.action === "STATE_SYNC" || input.action === "SYNC") return [];
    if (input.action === "HEAD") return target;
    if (input.action === "CONVERSATION_SYNC") return { head: target, afterPosition: 0, throughPosition: 1, entries: [{
      position: 1, kind: "STATE", sourceId: messageId, messageId: ownId, publishedAt: 900,
      change: { accountId, deviceId, change: { kind: "DELETE_FOR_ME", eventId: messageId, sequence: 1,
        conversationId, messageId: ownId, authorId: accountId, recipientId: peer, messageSequence: 90, occurredAt: 900 } },
    }] };
    if (input.action === "ACK_CONVERSATION") return input.args.appliedThrough as number;
    if (input.action === "SEND") { sent = true; return ownId; }
    throw Error("unexpected " + input.action);
  });
  await expect(session.flush()).rejects.toThrow("Message is no longer pending");
  expect(sent).toBe(false); expect(await h.getConversationCheckpoint(conversationId)).toEqual(target);
  expect((await h.getMessage(ownId))?.body).not.toBe("Removed on another device");
  await session.close();
});

it("rejects a body page substituted for the target's erasure publication before persisting anything", async () => {
  const h = await history(), target = { ...head, stateHead: 1, messageHead: 0 };
  await expect(reconcileConversation({ accountId, deviceId }, h, target,
    async () => ({ ...page(), head: target }), () => {})).rejects.toThrow();
  expect(await h.getMessage(messageId)).toBeNull();
  expect(await h.getConversationCheckpoint(conversationId)).toBeNull();
});
