// @vitest-environment node
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as adapter from "./indexedDbHistory";
import type { HumanMessage, MailboxEnvelope, MessagingHistory, MessagingScope } from "./history";
import type { StateChangeEnvelope } from "./stateChanges";

const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
const DEVICE = "00000000-0000-4000-8000-000000000003";
const CONVERSATION = "00000000-0000-4000-8000-000000000004";
const OTHER_CONVERSATION = "00000000-0000-4000-8000-000000000005";
const scope = { accountId: A, deviceId: DEVICE };

let factory: IDBFactory;
let handles: MessagingHistory[];
let identifiers = 0;
let sequences = 0;
let stateSequence = 0;

function nextId(): string {
  identifiers += 1;
  return `00000000-0000-4000-8000-${identifiers.toString(16).padStart(12, "0")}`;
}

function message(body: string, createdAt: number, overrides: Partial<HumanMessage> = {}): HumanMessage {
  return {
    id: nextId(), conversationId: CONVERSATION, authorId: B, recipientId: A, body, createdAt, ...overrides,
  };
}

function envelope(value: HumanMessage, identity: MessagingScope = scope): MailboxEnvelope {
  sequences += 1;
  return { ...identity, mailboxId: nextId(),
    event: { kind: "TEXT", eventId: nextId(), sequence: sequences, message: value } };
}

function state(change: StateChangeEnvelope["change"]): StateChangeEnvelope {
  return { ...scope, change };
}

async function open(identity: MessagingScope = scope): Promise<MessagingHistory> {
  const store = await adapter.openWebMessagingHistory(identity, { indexedDB: factory });
  handles.push(store);
  return store;
}

beforeEach(() => {
  factory = new IDBFactory();
  handles = [];
  identifiers = 0;
  sequences = 0;
  stateSequence = 0;
});
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(handles.map((store) => store.close())); });

describe("local cross-conversation message search (web)", () => {
  it("matches case-insensitively", async () => {
    const history = await open();
    await history.persistInbound(envelope(message("Hello World", 100)));
    expect((await history.searchMessages("hello")).map((row) => row.body)).toEqual(["Hello World"]);
    expect((await history.searchMessages("HELLO")).map((row) => row.body)).toEqual(["Hello World"]);
  });

  it("orders newest first and honours the limit", async () => {
    const history = await open();
    await history.persistInbound(envelope(message("needle oldest", 100)));
    await history.persistInbound(envelope(message("needle newest", 300)));
    await history.persistInbound(envelope(message("needle middle", 200)));
    expect((await history.searchMessages("needle")).map((row) => row.body))
      .toEqual(["needle newest", "needle middle", "needle oldest"]);
    expect((await history.searchMessages("needle", 2)).map((row) => row.body))
      .toEqual(["needle newest", "needle middle"]);
    expect((await history.searchMessages("needle", 0)).map((row) => row.body))
      .toEqual(["needle newest"]);
  });

  it("ties equal creation times by id for a stable order", async () => {
    const history = await open();
    const first = message("tie alpha", 200);
    const second = message("tie beta", 200);
    await history.persistInbound(envelope(first));
    await history.persistInbound(envelope(second));
    const expected = [first.id, second.id].sort((left, right) => left.localeCompare(right));
    expect((await history.searchMessages("tie")).map((row) => row.id)).toEqual(expected);
  });

  it("finds matches across conversations with their conversation id intact", async () => {
    const history = await open();
    await history.persistInbound(envelope(message("shared phrase one", 100)));
    await history.persistInbound(envelope(message("shared phrase two", 200,
      { conversationId: OTHER_CONVERSATION })));
    const rows = await history.searchMessages("shared phrase");
    expect(rows.map((row) => row.conversationId).sort())
      .toEqual([CONVERSATION, OTHER_CONVERSATION].sort());
    expect(new Set(rows.map((row) => row.conversationId)).size).toBe(2);
  });

  it("never returns a deleted, cleared or unsent body", async () => {
    const history = await open();
    const deleted = message("apple deleted", 100);
    const cleared = message("banana cleared", 200);
    const unsent = message("cherry unsent", 300);
    const deletedEnvelope = envelope(deleted);
    const clearedEnvelope = envelope(cleared);
    const unsentEnvelope = envelope(unsent);
    await history.persistInbound(deletedEnvelope);
    await history.persistInbound(clearedEnvelope);
    await history.persistInbound(unsentEnvelope);

    stateSequence += 1;
    await history.applyStateChange(state({
      kind: "DELETE_FOR_ME", eventId: nextId(), sequence: stateSequence, conversationId: CONVERSATION,
      occurredAt: 10, messageId: deleted.id, authorId: B, recipientId: A,
      messageSequence: deletedEnvelope.event.sequence,
    }));
    stateSequence += 1;
    await history.applyStateChange(state({
      kind: "CLEAR_FOR_ME", eventId: nextId(), sequence: stateSequence, conversationId: CONVERSATION,
      peerId: B, throughSequence: clearedEnvelope.event.sequence, occurredAt: 11,
    }));
    // The unsent hold expires 24h after the state change. A raw epoch value
    // (12ms) would already be expired when the hold is read, so base the
    // timestamp on the real clock and keep the hold assertable.
    const unsentAt = Date.now();
    stateSequence += 1;
    await history.applyStateChange(state({
      kind: "UNSEND", eventId: nextId(), sequence: stateSequence, conversationId: CONVERSATION,
      occurredAt: unsentAt, messageId: unsent.id, authorId: B, recipientId: A,
      messageSequence: unsentEnvelope.event.sequence,
    }));

    // The hidden hold keeps the body for reporting, never for search.
    expect((await history.getUnsentHold(unsent.id))?.body).toBe("cherry unsent");
    expect(await history.searchMessages("apple")).toEqual([]);
    expect(await history.searchMessages("banana")).toEqual([]);
    expect(await history.searchMessages("cherry")).toEqual([]);
  });

  it("treats percent and underscore as literal characters", async () => {
    const history = await open();
    await history.persistInbound(envelope(message("100% done", 100)));
    await history.persistInbound(envelope(message("under_score", 200)));
    await history.persistInbound(envelope(message("plain text", 300)));
    expect((await history.searchMessages("%")).map((row) => row.body)).toEqual(["100% done"]);
    expect((await history.searchMessages("_")).map((row) => row.body)).toEqual(["under_score"]);
  });

  it("returns an empty result for a blank query without reading the message store", async () => {
    const history = await open();
    await history.persistInbound(envelope(message("anything", 100)));
    const getAll = vi.spyOn(IDBObjectStore.prototype, "getAll");
    await expect(history.searchMessages("   ")).resolves.toEqual([]);
    expect(getAll).not.toHaveBeenCalled();
    getAll.mockRestore();
  });

  it("defaults to fifty results and accepts a larger explicit limit", async () => {
    const history = await open();
    for (let index = 0; index < 55; index += 1) {
      await history.persistInbound(envelope(message(`bulk match ${index}`, index)));
    }
    expect(await history.searchMessages("bulk match")).toHaveLength(50);
    expect(await history.searchMessages("bulk match", 500)).toHaveLength(55);
  });

  it("does not read another account's rows", async () => {
    const mine = await open();
    const theirs = await open({ accountId: B, deviceId: DEVICE });
    await mine.persistInbound(envelope(message("mine only", 100)));
    await theirs.persistInbound(envelope(message("theirs only", 100,
      { authorId: A, recipientId: B }), { accountId: B, deviceId: DEVICE }));
    expect(await mine.searchMessages("theirs")).toEqual([]);
    expect((await mine.searchMessages("mine")).map((row) => row.body)).toEqual(["mine only"]);
    expect(await theirs.searchMessages("mine")).toEqual([]);
  });
});
