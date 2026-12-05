// @vitest-environment node
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as adapter from "./indexedDbHistory";
import type { HumanMessage, MailboxEnvelope, MessagingHistory, MessagingScope } from "./history";
import type { StateChangeEnvelope } from "./stateChanges";
import { chatFileBody, CHAT_FILE_MARKER_PREFIX, type ChatFileMeta } from "./files";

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

function fileMeta(name: string, overrides: Partial<ChatFileMeta> = {}): ChatFileMeta {
  return {
    key: `files/${A}/${CONVERSATION}/${nextId()}-${name}`,
    name, mime: "application/pdf", byteSize: 2048, kind: "pdf", ...overrides,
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

  it("matches a file attachment's stored display filename independently of its body", async () => {
    const history = await open();
    const meta = fileMeta("Quarterly Report.pdf");
    const body = chatFileBody(meta, "see attached");
    const file = message(body, 100);
    // The display name only exists inside the base64url marker payload.
    expect(body).not.toContain("Quarterly");
    await history.persistInbound(envelope(file));
    expect((await history.searchMessages("quarterly")).map((row) => row.id)).toEqual([file.id]);
    expect((await history.searchMessages("REPORT.PDF")).map((row) => row.id)).toEqual([file.id]);
    // The caption rides in the stored body and keeps matching as ordinary text.
    expect((await history.searchMessages("see attached")).map((row) => row.id)).toEqual([file.id]);
    expect(await history.searchMessages("absent")).toEqual([]);
  });

  it("treats percent, underscore and star in a filename literally", async () => {
    const history = await open();
    const plain = message(chatFileBody(fileMeta("plan2024.pdf")), 100);
    const literal = message(chatFileBody(fileMeta("tax_2024%.pdf")), 200);
    await history.persistInbound(envelope(plain));
    await history.persistInbound(envelope(literal));
    // A filename matches exactly, including its literal punctuation.
    expect((await history.searchMessages("plan2024.pdf")).map((row) => row.id)).toEqual([plain.id]);
    expect((await history.searchMessages("tax_2024%.pdf")).map((row) => row.id)).toEqual([literal.id]);
    // Those characters never become wildcards.
    expect(await history.searchMessages("plan_024.pdf")).toEqual([]);
    expect(await history.searchMessages("plan%24.pdf")).toEqual([]);
    expect(await history.searchMessages("plan*")).toEqual([]);
  });

  it("never matches a file's encoded marker line, only its name or caption", async () => {
    const history = await open();
    const meta = fileMeta("notes.txt", { mime: "text/plain", kind: "document" });
    const body = chatFileBody(meta, "quarterly summary");
    const file = message(body, 100);
    const encoded = body.slice(CHAT_FILE_MARKER_PREFIX.length).split(/\s/)[0]!;
    await history.persistInbound(envelope(file));
    // Neither the marker prefix nor a real slice of the base64url payload is
    // searchable text, and the synthetic storage key is not either.
    expect(await history.searchMessages(CHAT_FILE_MARKER_PREFIX)).toEqual([]);
    expect(await history.searchMessages("norfold-file")).toEqual([]);
    expect(await history.searchMessages(encoded.slice(0, 12))).toEqual([]);
    expect(await history.searchMessages("files/")).toEqual([]);
    expect(await history.searchMessages(meta.key)).toEqual([]);
    // The genuine display name and the readable caption still match.
    expect((await history.searchMessages("notes")).map((row) => row.id)).toEqual([file.id]);
    expect((await history.searchMessages("quarterly summary")).map((row) => row.id)).toEqual([file.id]);
  });

  it("does not surface a padded marker through its encoded line", async () => {
    const history = await open();
    const meta = fileMeta("padded.txt", { mime: "text/plain", kind: "document" });
    const body = `\n\u2028\u00A0 \t${chatFileBody(meta, "real caption")}`;
    const file = message(body, 100);
    const encoded = body.slice(body.indexOf(CHAT_FILE_MARKER_PREFIX) + CHAT_FILE_MARKER_PREFIX.length)
      .split(/\s/)[0]!;
    await history.persistInbound(envelope(file));
    // The padding is trimmed before parsing, so the encoded line never becomes
    // a caption and never matches.
    expect(await history.searchMessages(CHAT_FILE_MARKER_PREFIX)).toEqual([]);
    expect(await history.searchMessages(encoded.slice(0, 12))).toEqual([]);
    expect((await history.searchMessages("padded")).map((row) => row.id)).toEqual([file.id]);
    expect((await history.searchMessages("real caption")).map((row) => row.id)).toEqual([file.id]);
  });

  it("applies one published order and limit across text and file hits", async () => {
    const history = await open();
    const textNew = message("shared newest", 300);
    const fileMid = message(chatFileBody(fileMeta("shared-middle.pdf")), 200);
    const textOld = message("shared oldest", 100);
    await history.persistInbound(envelope(textNew));
    await history.persistInbound(envelope(fileMid));
    await history.persistInbound(envelope(textOld));
    expect((await history.searchMessages("shared")).map((row) => row.id))
      .toEqual([textNew.id, fileMid.id, textOld.id]);
    expect((await history.searchMessages("shared", 2)).map((row) => row.id))
      .toEqual([textNew.id, fileMid.id]);
  });

  it("never returns a deleted, cleared or unsent file by filename", async () => {
    const history = await open();
    const deleted = message(chatFileBody(fileMeta("zulufile-deleted.pdf")), 100);
    const cleared = message(chatFileBody(fileMeta("yankeefile-cleared.pdf")), 200);
    const unsent = message(chatFileBody(fileMeta("xrayfile-unsent.pdf")), 300);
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
    stateSequence += 1;
    await history.applyStateChange(state({
      kind: "UNSEND", eventId: nextId(), sequence: stateSequence, conversationId: CONVERSATION,
      occurredAt: Date.now(), messageId: unsent.id, authorId: B, recipientId: A,
      messageSequence: unsentEnvelope.event.sequence,
    }));

    expect(await history.searchMessages("zulufile")).toEqual([]);
    expect(await history.searchMessages("yankeefile")).toEqual([]);
    expect(await history.searchMessages("xrayfile")).toEqual([]);
  });

  it("does not read another account's file attachments by filename", async () => {
    const mine = await open();
    const theirs = await open({ accountId: B, deviceId: DEVICE });
    const mineFile = message(chatFileBody(fileMeta("mine-plan.pdf")), 100);
    const theirFile = message(chatFileBody(fileMeta("their-plan.pdf")), 100,
      { authorId: A, recipientId: B });
    await mine.persistInbound(envelope(mineFile));
    await theirs.persistInbound(envelope(theirFile, { accountId: B, deviceId: DEVICE }));
    expect((await mine.searchMessages("plan")).map((row) => row.id)).toEqual([mineFile.id]);
    expect((await theirs.searchMessages("plan")).map((row) => row.id)).toEqual([theirFile.id]);
    expect(await mine.searchMessages("their-plan")).toEqual([]);
    expect(await theirs.searchMessages("mine-plan")).toEqual([]);
  });

  it("searches older messages with no filename without throwing", async () => {
    const history = await open();
    const legacy = message("legacy text body", 100);
    await history.persistInbound(envelope(legacy));
    expect((await history.searchMessages("legacy")).map((row) => row.id)).toEqual([legacy.id]);
    expect(await history.searchMessages("filename")).toEqual([]);
  });
});
