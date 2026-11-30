// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { openWebMessagingHistory } from "./indexedDbHistory";
import { openSqliteMessagingHistory, type SqliteDriver, type SqliteValue } from "./sqliteHistory";
import { createBackup, decodeBackup, encodeBackup } from "./backup";
import type { MessagingHistory, StoredHumanMessage } from "./history";

const A = "00000000-0000-4000-8000-000000000001", B = "00000000-0000-4000-8000-000000000002";
const D = "00000000-0000-4000-8000-000000000003", C = "00000000-0000-4000-8000-000000000004";
const M = "00000000-0000-4000-8000-000000000005", N = "00000000-0000-4000-8000-000000000006";
const O = "00000000-0000-4000-8000-000000000007", Q = "00000000-0000-4000-8000-000000000008";
const scope = { accountId: A, deviceId: D };
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Sparse facts as the caller sees them: an absent fact is not a false one. */
const facts = (messages: StoredHumanMessage[]) => messages.map((message) => ({
  id: message.id, readByPeer: message.readByPeer === true, readLocally: message.readLocally === true,
  receiptObserved: message.receiptObserved === true,
}));

async function receive(history: MessagingHistory, id: string, authorId: string, recipientId: string, sequence: number) {
  await history.persistInboundAndAck({ ...scope, mailboxId: id, event: { kind: "TEXT", eventId: id, sequence,
    message: { id, conversationId: C, authorId, recipientId, body: "hello", messageType: "TEXT" } } }, async () => {});
}

/** One platform's real durable store, opened by name, all handles closed after. */
async function withPlatform(platform: "web" | "android",
  run: (open: (name: string) => Promise<MessagingHistory>,
    factoryOf: (name: string) => IDBFactory | undefined) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "chat-read-facts-")), factories = new Map<string, IDBFactory>();
  const handles: MessagingHistory[] = [];
  const open = async (name: string): Promise<MessagingHistory> => {
    if (platform === "web") {
      if (!factories.has(name)) factories.set(name, new IDBFactory());
      const handle = await openWebMessagingHistory(scope, { indexedDB: factories.get(name)! });
      handles.push(handle); return handle;
    }
    const db = new DatabaseSync(join(dir, name));
    const handle = await openSqliteMessagingHistory({ exec: sql => { db.exec(sql); },
      all: (sql, params = []) => db.prepare(sql).all(...params) as never,
      run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes), close: () => db.close() }, scope);
    handles.push(handle); return handle;
  };
  try { await run(open, (name) => factories.get(name)); } finally {
    await Promise.all(handles.map(handle => handle.close())); rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Rewrite the stored conversation records as a build that predates the read
 * watermarks left them. No other route reaches that state: every current write
 * stores the field it knows.
 */
function dropWatermarks(factory: IDBFactory): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = factory.open(`findback-human-history-v1:${scope.accountId}:${scope.deviceId}`);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result, tx = db.transaction("conversations", "readwrite");
      const store = tx.objectStore("conversations");
      const all = store.getAll();
      all.onsuccess = () => {
        for (const record of all.result as Array<Record<string, unknown>>) {
          delete record.peerReadThrough; delete record.receiptObservedThrough; store.put(record);
        }
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

describe.each(["web", "android"] as const)("%s durable read knowledge", platform => {
  it("survives reopen, backup and stale replay without importing receipt authority", async () => {
    await withPlatform(platform, async (open) => {
      let h = await open("source");
      for (const [id, authorId, recipientId, sequence] of [[M, A, B, 1], [N, B, A, 20]] as const) {
        await receive(h, id, authorId, recipientId, sequence);
      }
      const stale = await h.exportSnapshot();
      // One conversation write per fact, not one row per message; the ids behind
      // the combined request are still validated, so a wrong direction is refused.
      await h.markPeerReadThrough(C, [M]);
      await h.markConversationRead(C, 20);
      await h.markReceiptObservedThrough(C, 20);
      await expect(h.markPeerReadThrough(C, [N])).rejects.toThrow();
      await expect(h.markReceiptObservedThrough(C, 21)).rejects.toThrow();
      await h.close();
      h = await open("source");
      expect(await h.getMessage(M)).toMatchObject({ readByPeer: true });
      expect(await h.getMessage(N)).toMatchObject({ readLocally: true, receiptObserved: true });
      // The enqueue key, not UUID order or the wall clock, positions pending sends.
      const pendingIds = ["00000000-0000-4000-8000-000000000009", "00000000-0000-4000-8000-000000000008"];
      const clock = vi.spyOn(Date, "now");
      try {
        for (const [index, id] of pendingIds.entries()) {
          clock.mockReturnValue(1000 + index);
          await h.enqueueOutgoing({ id, conversationId: C, authorId: A, recipientId: B, body: "pending", messageType: "TEXT" }, "a".repeat(64));
        }
      } finally { clock.mockRestore(); }
      await h.close();
      h = await open("source");
      expect((await h.listMessages(C)).map(message => message.id)).toEqual([M, N, ...pendingIds]);
      expect((await h.claimNextOutgoing())?.message.id).toBe(pendingIds[0]);
      expect((await h.claimNextOutgoing())?.message.id).toBe(pendingIds[1]);
      const backup = await decodeBackup(encodeBackup(await createBackup(h, scope, 100)));
      const restored = await open("target");
      await restored.importSnapshot(backup.snapshot);
      await restored.importSnapshot(stale);
      expect(await restored.getMessage(M)).toMatchObject({ readByPeer: true });
      expect(await restored.getMessage(N)).toMatchObject({ readLocally: true, receiptObserved: true });
      expect((await restored.listConversations())[0]?.unreadCount).toBe(0);
      expect((await restored.exportSnapshot()).messages).toEqual(backup.snapshot.messages);
      expect(await restored.getConversationCheckpoint(C)).toBeNull();
      // A sparse backup's read state must not mark missing older bodies as read
      // if another device supplies them later.
      const older = "00000000-0000-4000-8000-000000000007";
      await restored.persistInboundAndAck({ ...scope, mailboxId: older, event: { kind: "TEXT", eventId: older, sequence: 10,
        message: { id: older, conversationId: C, authorId: B, recipientId: A, body: "Not seen before", messageType: "TEXT" } } }, async () => {});
      expect((await restored.listConversations())[0]?.unreadCount).toBe(1);
    });
  });

  it("derives a peer's read tick from the reply itself, with no receipt write", async () => {
    await withPlatform(platform, async (open) => {
      const h = await open("reply");
      await receive(h, M, A, B, 1);
      await receive(h, N, B, A, 20);
      // The reply proves the earlier own message was seen; nothing wrote a fact.
      expect(await h.getMessage(M)).toMatchObject({ readByPeer: true });
      expect((await h.getMessage(N))?.readByPeer).toBeUndefined();
      // It is derived, so a reopen derives it again instead of losing a cache.
      await h.close();
      const reopened = await open("reply");
      expect(await reopened.getMessage(M)).toMatchObject({ readByPeer: true });
    });
  });

  it("restores a backup with the same ticks it was taken with", async () => {
    await withPlatform(platform, async (open) => {
      const source = await open("source");
      for (const [id, authorId, recipientId, sequence] of [
        [M, A, B, 1], [N, B, A, 10], [O, A, B, 30], [Q, B, A, 60],
      ] as const) await receive(source, id, authorId, recipientId, sequence);
      await source.markPeerReadThrough(C, [M]);
      await source.markConversationRead(C, 30);
      await source.markReceiptObservedThrough(C, 10);
      const snapshot = await source.exportSnapshot();
      const restored = await open("target");
      await restored.importSnapshot(snapshot);
      // The portable snapshot still carries one fact per message. Restore reduces
      // a peer read to its maximum watermark and keeps each local read and
      // observation on its own message, so every tick — and only those ticks —
      // is present on the restored device.
      expect(facts(await restored.listMessages(C))).toEqual(facts(await source.listMessages(C)));
    });
  });

  it("keeps the covered part of a receipt batch instead of discarding it", async () => {
    await withPlatform(platform, async (open) => {
      const h = await open("partial");
      await receive(h, M, A, B, 1);
      await receive(h, N, B, A, 20);
      // N was authored by the peer, so it proves nothing about this account's
      // sends. M is still a valid proof and must not be thrown away with it.
      await h.markPeerReadThrough(C, [M, N]);
      expect(await h.getMessage(M)).toMatchObject({ readByPeer: true });
    });
  });

  it("does not let a sparse snapshot claim the positions before its observation", async () => {
    await withPlatform(platform, async (open) => {
      const source = await open("sparse-source");
      await receive(source, N, B, A, 10);
      await source.markReceiptObservedThrough(C, 10);
      const restored = await open("sparse-target");
      await restored.importSnapshot(await source.exportSnapshot());
      // The one observed message keeps its own fact...
      expect(await restored.getMessage(N)).toMatchObject({ receiptObserved: true });
      // ...but nothing proves an earlier position this device never held.
      await receive(restored, O, B, A, 5);
      expect((await restored.getMessage(O))?.receiptObserved).toBeUndefined();
    });
  });

  it("treats observing nothing as a no-op on every platform", async () => {
    await withPlatform(platform, async (open) => {
      const h = await open("empty");
      await expect(h.markReceiptObservedThrough(C, 0)).resolves.toBeUndefined();
      await expect(h.markReceiptObservedThrough(C, 1)).rejects.toThrow();
    });
  });
});

describe("web reply knowledge without a stored watermark", () => {
  it("derives a reply tick from one read when the record predates the watermark", async () => {
    await withPlatform("web", async (open, factoryOf) => {
      const h = await open("legacy-floor");
      await receive(h, M, A, B, 1);
      await receive(h, N, B, A, 20);
      await h.close();
      await dropWatermarks(factoryOf("legacy-floor")!);
      const reopened = await open("legacy-floor");
      expect(await reopened.getMessage(M)).toMatchObject({ readByPeer: true });
    });
  });
});

describe("Android watermark storage", () => {
  it("writes one conversation watermark for a whole receipt batch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chat-read-watermark-"));
    const db = new DatabaseSync(join(dir, "watermarks"));
    const driver: SqliteDriver = { exec: sql => { db.exec(sql); },
      all: (sql, params = []) => db.prepare(sql).all(...params) as never,
      run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes), close: () => db.close() };
    const handle = await openSqliteMessagingHistory(driver, scope);
    try {
      const own = Array.from({ length: 8 }, (_, index) => uid(0x100 + index));
      for (const [index, id] of own.entries()) await receive(handle, id, A, B, index + 1);
      await handle.markPeerReadThrough(C, own);
      const readState = db.prepare(`select key from messaging_meta
        where key like 'peer_read_through:%' or key like 'read_facts:%'`).all() as Array<{ key: string }>;
      // Eight messages proved read, one row written, and no per-message fact row.
      expect(readState.map((row) => row.key)).toEqual([`peer_read_through:${C}`]);
      expect((await handle.listMessages(C)).every((message) => message.readByPeer === true)).toBe(true);
    } finally { await handle.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("keeps every validation call inside the native 64-parameter cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chat-read-batch-"));
    const db = new DatabaseSync(join(dir, "batch"));
    // The native transport refuses a call that binds more than 64 parameters, so
    // this driver records exactly what the adapter sends for one receipt round.
    const emitted: Array<{ sql: string; params: readonly SqliteValue[] }> = [];
    const driver: SqliteDriver = {
      exec: sql => { db.exec(sql); },
      all: (sql, params = []) => { emitted.push({ sql, params }); return db.prepare(sql).all(...params) as never; },
      run: (sql, params = []) => { emitted.push({ sql, params }); return Number(db.prepare(sql).run(...params).changes); },
      close: () => db.close() };
    const handle = await openSqliteMessagingHistory(driver, scope);
    try {
      // A receipt page is bounded at 100 positions, so this is the real burst.
      const own = Array.from({ length: 100 }, (_, index) => uid(0x200 + index));
      for (const [index, id] of own.entries()) await receive(handle, id, A, B, index + 1);
      emitted.length = 0;
      await handle.markPeerReadThrough(C, own);
      // One unbounded query would bind 102 parameters (100 ids + conversation +
      // account) and the transport would reject the whole round.
      expect(emitted.filter(entry => entry.params.length > 64)).toEqual([]);
      // The validation is chunked, not truncated: all 100 ids are still checked.
      const scopes = emitted.filter(entry => entry.sql.includes("count(*) as covered"));
      expect(scopes).toHaveLength(2);
      expect(scopes.map(entry => entry.params.length)).toEqual([62, 42]);
      // ...and the chunks still reduce to the maximum covered position, in one write.
      const writes = emitted.filter(entry => entry.sql.includes("insert into messaging_meta"));
      expect(writes).toHaveLength(1);
      // The adapter binds the bare id: `mergePeerReadThrough` composes the key
      // prefix in SQL (`'peer_read_through:' || ?`), so the bind is not the key.
      expect(writes[0]?.params).toEqual([C, "100"]);
      const watermark = db.prepare("select value from messaging_meta where key = ?")
        .all(`peer_read_through:${C}`) as Array<{ value: string }>;
      expect(watermark[0]?.value).toBe("100");
      expect((await handle.listMessages(C)).every((message) => message.readByPeer === true)).toBe(true);
    } finally { await handle.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
