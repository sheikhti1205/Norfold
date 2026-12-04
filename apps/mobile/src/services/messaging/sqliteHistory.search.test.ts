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
});
