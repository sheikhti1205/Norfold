// @vitest-environment node
/**
 * Real SQLite execution of the bounded cross-conversation search statement.
 * Proves the adapter/SQL behaviour against node:sqlite, not the Capacitor
 * bridge or a device build.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HumanMessage, MailboxEnvelope } from "./history";
import { openSqliteMessagingHistory, type SqliteDriver } from "./sqliteHistory";
import { chatFileBody, CHAT_FILE_MARKER_PREFIX, type ChatFileMeta } from "./files";
import { SEARCH_TRIM_CHARS } from "./searchMatch";

const A = "00000000-0000-4000-8000-000000000001";
const B = "00000000-0000-4000-8000-000000000002";
const DEVICE = "00000000-0000-4000-8000-000000000003";
const CONVERSATION = "00000000-0000-4000-8000-000000000004";
const OTHER_CONVERSATION = "00000000-0000-4000-8000-000000000005";

let dir: string;
let path: string;
let database: DatabaseSync;
let clock: number;
let identifiers = 0;
let sequences = 0;

function nextId(): string {
  identifiers += 1;
  return `00000000-0000-4000-8000-${identifiers.toString(16).padStart(12, "0")}`;
}

function driverFor(db: DatabaseSync, beforeStatement?: (sql: string) => void): SqliteDriver {
  return {
    exec: async (sql) => { beforeStatement?.(sql); db.exec(sql); },
    all: (sql, params = []) => { beforeStatement?.(sql); return db.prepare(sql).all(...params) as never; },
    run: (sql, params = []) => {
      beforeStatement?.(sql);
      return Number(db.prepare(sql).run(...params).changes);
    },
    close: () => db.close(),
  };
}

function open(beforeStatement?: (sql: string) => void) {
  return openSqliteMessagingHistory(driverFor(database, beforeStatement),
    { accountId: A, deviceId: DEVICE }, { now: () => clock, token: () => `token-${clock}` });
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

function inbound(value: HumanMessage): MailboxEnvelope {
  sequences += 1;
  return { accountId: A, deviceId: DEVICE, mailboxId: nextId(),
    event: { kind: "TEXT", eventId: nextId(), sequence: sequences, message: value } };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "norfold-sqlite-search-"));
  path = join(dir, "messaging.db");
  database = new DatabaseSync(path);
  identifiers = 0;
  sequences = 0;
  clock = 1_700_000_000_000;
});
afterEach(() => {
  vi.restoreAllMocks();
  try { database.close(); } catch { /* already closed by the adapter */ }
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe("local cross-conversation message search (SQLite)", () => {
  it("matches case-insensitively", async () => {
    const history = await open();
    await history.persistInbound(inbound(message("Hello World", 100)));
    expect((await history.searchMessages("hello")).map((row) => row.body)).toEqual(["Hello World"]);
    expect((await history.searchMessages("HELLO")).map((row) => row.body)).toEqual(["Hello World"]);
  });

  it("orders newest first and honours the limit", async () => {
    const history = await open();
    await history.persistInbound(inbound(message("needle oldest", 100)));
    await history.persistInbound(inbound(message("needle newest", 300)));
    await history.persistInbound(inbound(message("needle middle", 200)));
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
    await history.persistInbound(inbound(first));
    await history.persistInbound(inbound(second));
    expect((await history.searchMessages("tie")).map((row) => row.id))
      .toEqual([first.id, second.id].sort((left, right) => left.localeCompare(right)));
  });

  it("finds matches across conversations with the conversation id intact", async () => {
    const history = await open();
    await history.persistInbound(inbound(message("shared phrase one", 100)));
    await history.persistInbound(inbound(message("shared phrase two", 200,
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
    const deletedEnvelope = inbound(deleted);
    const clearedEnvelope = inbound(cleared);
    const unsentEnvelope = inbound(unsent);
    await history.persistInbound(deletedEnvelope);
    await history.persistInbound(clearedEnvelope);
    await history.persistInbound(unsentEnvelope);

    await history.deleteForMe(deleted.id);
    await history.clearThrough(CONVERSATION, clearedEnvelope.event.sequence);
    await history.recordUnsend({ messageId: unsent.id, conversationId: CONVERSATION,
      recipientId: A, unsentAt: clock, unsentBy: B });

    // The hidden hold keeps the body for reporting, never for search.
    expect((await history.getUnsentHold(unsent.id))?.body).toBe("cherry unsent");
    expect(await history.searchMessages("apple")).toEqual([]);
    expect(await history.searchMessages("banana")).toEqual([]);
    expect(await history.searchMessages("cherry")).toEqual([]);
  });

  it("treats percent and underscore as literal characters", async () => {
    const history = await open();
    await history.persistInbound(inbound(message("100% done", 100)));
    await history.persistInbound(inbound(message("under_score", 200)));
    await history.persistInbound(inbound(message("plain text", 300)));
    expect((await history.searchMessages("%")).map((row) => row.body)).toEqual(["100% done"]);
    expect((await history.searchMessages("_")).map((row) => row.body)).toEqual(["under_score"]);
  });

  it("returns an empty result for a blank query without scanning messages", async () => {
    const statements: string[] = [];
    const history = await open((sql) => statements.push(sql));
    await history.persistInbound(inbound(message("anything", 100)));
    statements.length = 0;
    await expect(history.searchMessages("   ")).resolves.toEqual([]);
    expect(statements.some((sql) => /\bfrom\s+messages\b/i.test(sql))).toBe(false);
  });

  it("defaults to fifty results and accepts a larger explicit limit", async () => {
    const history = await open();
    for (let index = 0; index < 55; index += 1) {
      await history.persistInbound(inbound(message(`bulk match ${index}`, index)));
    }
    expect(await history.searchMessages("bulk match")).toHaveLength(50);
    expect(await history.searchMessages("bulk match", 500)).toHaveLength(55);
  });

  it("matches a file attachment's stored display filename independently of its body", async () => {
    const history = await open();
    const meta = fileMeta("Quarterly Report.pdf");
    const body = chatFileBody(meta, "see attached");
    const file = message(body, 100);
    // The display name only exists inside the base64url marker payload.
    expect(body).not.toContain("Quarterly");
    await history.persistInbound(inbound(file));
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
    await history.persistInbound(inbound(plain));
    await history.persistInbound(inbound(literal));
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
    await history.persistInbound(inbound(file));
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
    await history.persistInbound(inbound(file));
    // The SQL trim set mirrors ECMAScript trim, so this padded row is a marker
    // candidate, never an ordinary body, and its encoded line never matches.
    expect(await history.searchMessages(CHAT_FILE_MARKER_PREFIX)).toEqual([]);
    expect(await history.searchMessages(encoded.slice(0, 12))).toEqual([]);
    expect((await history.searchMessages("padded")).map((row) => row.id)).toEqual([file.id]);
    expect((await history.searchMessages("real caption")).map((row) => row.id)).toEqual([file.id]);
  });

  it("uses exactly the ECMAScript trim set for marker detection", () => {
    for (const char of SEARCH_TRIM_CHARS) expect(char.trim()).toBe("");
    // Whitespace-adjacent characters ECMAScript does not trim stay out.
    expect(SEARCH_TRIM_CHARS.includes("\u200B")).toBe(false);
    expect(SEARCH_TRIM_CHARS.includes("\u180E")).toBe(false);
  });

  it("applies one published order and limit across text and file hits", async () => {
    const history = await open();
    const textNew = message("shared newest", 300);
    const fileMid = message(chatFileBody(fileMeta("shared-middle.pdf")), 200);
    const textOld = message("shared oldest", 100);
    await history.persistInbound(inbound(textNew));
    await history.persistInbound(inbound(fileMid));
    await history.persistInbound(inbound(textOld));
    expect((await history.searchMessages("shared")).map((row) => row.id))
      .toEqual([textNew.id, fileMid.id, textOld.id]);
    expect((await history.searchMessages("shared", 2)).map((row) => row.id))
      .toEqual([textNew.id, fileMid.id]);
  });

  it("reads every ordinary and file candidate in a single statement", async () => {
    const statements: string[] = [];
    const history = await open((sql) => statements.push(sql));
    await history.persistInbound(inbound(message("shared text", 100)));
    statements.length = 0;
    expect(await history.searchMessages("shared")).toHaveLength(1);
    expect(statements.filter((sql) => /\bfrom\s+messages\b/i.test(sql))).toHaveLength(1);
  });

  it("never returns a deleted, cleared or unsent file by filename", async () => {
    const history = await open();
    const deleted = message(chatFileBody(fileMeta("zulufile-deleted.pdf")), 100);
    const cleared = message(chatFileBody(fileMeta("yankeefile-cleared.pdf")), 200);
    const unsent = message(chatFileBody(fileMeta("xrayfile-unsent.pdf")), 300);
    const clearedEnvelope = inbound(cleared);
    await history.persistInbound(inbound(deleted));
    await history.persistInbound(clearedEnvelope);
    await history.persistInbound(inbound(unsent));

    await history.deleteForMe(deleted.id);
    await history.clearThrough(CONVERSATION, clearedEnvelope.event.sequence);
    await history.recordUnsend({ messageId: unsent.id, conversationId: CONVERSATION,
      recipientId: A, unsentAt: clock, unsentBy: B });

    expect(await history.searchMessages("zulufile")).toEqual([]);
    expect(await history.searchMessages("yankeefile")).toEqual([]);
    expect(await history.searchMessages("xrayfile")).toEqual([]);
  });

  it("keeps ordinary text that resembles a marker searchable as text", async () => {
    const history = await open();
    const mention = message("forwarded a norfold-file:v1: note", 100);
    const malformed = message("norfold-file:v1:notbase64 text", 200);
    await history.persistInbound(inbound(mention));
    await history.persistInbound(inbound(malformed));
    expect((await history.searchMessages("forwarded")).map((row) => row.id)).toEqual([mention.id]);
    // A body that starts with the prefix but does not parse as a file is
    // ordinary text, so its readable characters still match.
    expect((await history.searchMessages("notbase64")).map((row) => row.id)).toEqual([malformed.id]);
  });

  it("searches older messages with no filename without throwing", async () => {
    const history = await open();
    const legacy = message("legacy text body", 100);
    await history.persistInbound(inbound(legacy));
    expect((await history.searchMessages("legacy")).map((row) => row.id)).toEqual([legacy.id]);
    expect(await history.searchMessages("filename")).toEqual([]);
  });
});
