import type { LinkPreview } from "./linkPreview";

/**
 * Durable, account-scoped cache for chat link-preview payloads.
 *
 * A preview survives a WebView reload: the network answer is written to
 * IndexedDB when it is available, localStorage when it is not, and to an
 * in-memory Map in every case. A different account can never read another
 * account's entry because the key is `${accountId}|${url}`, and an account
 * change wipes the durable layer as well.
 *
 * Every storage failure is silent by design. A full quota, a private-mode
 * localStorage, a blocked upgrade or an unavailable `indexedDB` all degrade to
 * the in-memory layer; the preview itself is never failed because the cache
 * could not be reached.
 *
 * Capacity is the small end of the budget on purpose: 200 entries and 4 MB of
 * serialized payloads. Link previews carry up to ~350k characters of data URL,
 * so the byte ceiling usually binds first. Least-recently-used entries are
 * removed first, expired entries are removed when the store is opened.
 */

export const PREVIEW_POSITIVE_TTL_MS = 24 * 60 * 60 * 1000;
export const PREVIEW_NEGATIVE_TTL_MS = 10 * 60 * 1000;
/**
 * A bucket refusal is not "this URL has no preview". Keep it only long enough
 * to stop an immediate retry storm; a later visit must be free to retry.
 */
export const PREVIEW_THROTTLED_TTL_MS = 60 * 1000;
export const PREVIEW_CACHE_MAX_ENTRIES = 200;
export const PREVIEW_CACHE_MAX_BYTES = 4_000_000;

/** Namespaced so it cannot collide with auth, drafts or other app storage. */
const CACHE_PREFIX = "norfold:link-preview:v1:";
const INDEX_ID = "index";
const DB_NAME = "norfold-link-preview-v1";
const DB_VERSION = 1;
const ENTRY_STORE = "entries";
const META_STORE = "meta";
/** A blocked upgrade must not hold a thread open; fall back to memory. */
const OPEN_TIMEOUT_MS = 2_000;

export interface CachedPreview {
  preview: LinkPreview | null;
  expiresAt: number;
}

interface IndexEntry {
  key: string;
  expiresAt: number;
  stamp: number;
  size: number;
}

interface StoredRecord extends IndexEntry {
  /** `JSON.stringify(preview)`, so `"null"` is a valid negative entry. */
  data: string;
}

interface Backend {
  read(key: string): Promise<StoredRecord | null>;
  readAll(): Promise<StoredRecord[]>;
  readIndex(): Promise<IndexEntry[] | null>;
  write(record: StoredRecord): Promise<void>;
  writeIndex(entries: readonly IndexEntry[]): Promise<void>;
  remove(keys: readonly string[]): Promise<void>;
  clear(): Promise<void>;
}

interface OpenStore {
  backend: Backend;
  index: Map<string, IndexEntry>;
}

interface MemoryEntry extends CachedPreview {
  size: number;
}

const memory = new Map<string, MemoryEntry>();
let memoryBytes = 0;

let store: OpenStore | null = null;
let opening: Promise<OpenStore | null> | null = null;
/** All durable operations are serialized so a wipe can never be overtaken. */
let durableQueue: Promise<void> = Promise.resolve();

function keyFor(accountId: string, url: string): string {
  return `${accountId}|${url}`;
}

function serializedLength(preview: LinkPreview | null): number {
  try {
    return JSON.stringify(preview).length;
  } catch {
    return 0;
  }
}

function trimMemory(now: number): void {
  for (const [key, entry] of memory) {
    if (entry.expiresAt <= now) {
      memory.delete(key);
      memoryBytes -= entry.size;
    }
  }
  while (memory.size > PREVIEW_CACHE_MAX_ENTRIES || (memoryBytes > PREVIEW_CACHE_MAX_BYTES && memory.size > 0)) {
    const oldest = memory.keys().next();
    if (oldest.done) break;
    const entry = memory.get(oldest.value);
    memory.delete(oldest.value);
    if (entry) memoryBytes -= entry.size;
  }
  if (memoryBytes < 0) memoryBytes = 0;
}

/** Synchronous fast path; a hit is also moved to the most-recently-used end. */
export function readMemoryPreview(accountId: string, url: string, now: number): CachedPreview | null {
  const key = keyFor(accountId, url);
  const entry = memory.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    memory.delete(key);
    memoryBytes -= entry.size;
    return null;
  }
  memory.delete(key);
  memory.set(key, entry);
  return { preview: entry.preview, expiresAt: entry.expiresAt };
}

export function writeMemoryPreview(
  accountId: string,
  url: string,
  preview: LinkPreview | null,
  expiresAt: number,
): void {
  const key = keyFor(accountId, url);
  const previous = memory.get(key);
  if (previous) {
    memoryBytes -= previous.size;
    // Re-inserting moves the key to the most-recently-used end; `Map.set` alone
    // would leave an updated key at its old position.
    memory.delete(key);
  }
  const size = serializedLength(preview);
  memory.set(key, { preview, expiresAt, size });
  memoryBytes += size;
  trimMemory(Date.now());
}

export function clearMemoryPreviewCache(): void {
  memory.clear();
  memoryBytes = 0;
}

function serial<T>(operation: () => Promise<T>): Promise<T> {
  const run = durableQueue.then(operation, operation);
  durableQueue = run.then(() => undefined, () => undefined);
  return run;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("link-preview storage timed out")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function sanitizeIndex(raw: unknown): IndexEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: IndexEntry[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.key !== "string" || record.key === "" || record.key === INDEX_ID) continue;
    if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)) continue;
    if (typeof record.stamp !== "number" || !Number.isFinite(record.stamp)) continue;
    if (typeof record.size !== "number" || !Number.isFinite(record.size) || record.size < 0) continue;
    entries.push({
      key: record.key,
      expiresAt: record.expiresAt,
      stamp: record.stamp,
      size: record.size,
    });
  }
  return entries;
}

function sanitizeRecords(raw: unknown): StoredRecord[] {
  if (!Array.isArray(raw)) return [];
  const records: StoredRecord[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const record = item as Record<string, unknown>;
    if (typeof record.key !== "string" || record.key === "" || record.key === INDEX_ID) continue;
    if (typeof record.data !== "string") continue;
    if (typeof record.expiresAt !== "number" || !Number.isFinite(record.expiresAt)) continue;
    if (typeof record.stamp !== "number" || !Number.isFinite(record.stamp)) continue;
    if (typeof record.size !== "number" || !Number.isFinite(record.size) || record.size < 0) continue;
    records.push({
      key: record.key,
      data: record.data,
      expiresAt: record.expiresAt,
      stamp: record.stamp,
      size: record.size,
    });
  }
  return records;
}

function usableLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === "undefined" || localStorage === null) return null;
    const probe = `${CACHE_PREFIX}__probe__`;
    localStorage.setItem(probe, "1");
    localStorage.removeItem(probe);
    return localStorage;
  } catch {
    return null;
  }
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (error) {
      reject(error);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(ENTRY_STORE)) {
        db.createObjectStore(ENTRY_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("link-preview storage could not open"));
    request.onblocked = () => reject(new Error("link-preview storage is blocked"));
  });
}

async function createIdbBackend(): Promise<Backend> {
  const db = await openDatabase();

  const readOne = (key: string): Promise<StoredRecord | null> => new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readonly");
    const request = tx.objectStore(ENTRY_STORE).get(key);
    request.onsuccess = () => {
      const clean = sanitizeRecords([request.result as unknown]);
      resolve(clean[0] ?? null);
    };
    request.onerror = () => reject(request.error ?? new Error("link-preview read failed"));
  });

  const readAll = (): Promise<StoredRecord[]> => new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readonly");
    const request = tx.objectStore(ENTRY_STORE).getAll();
    request.onsuccess = () => resolve(sanitizeRecords(request.result));
    request.onerror = () => reject(request.error ?? new Error("link-preview scan failed"));
  });

  const readIndex = (): Promise<IndexEntry[] | null> => new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readonly");
    const request = tx.objectStore(META_STORE).get(INDEX_ID);
    request.onsuccess = () => {
      const value = request.result as { entries?: unknown } | undefined;
      resolve(value && typeof value === "object" ? sanitizeIndex(value.entries) : null);
    };
    request.onerror = () => reject(request.error ?? new Error("link-preview index read failed"));
  });

  const writeOne = (record: StoredRecord): Promise<void> => new Promise((resolve, reject) => {
    const tx = db.transaction(ENTRY_STORE, "readwrite");
    tx.objectStore(ENTRY_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("link-preview write failed"));
    tx.onabort = () => reject(tx.error ?? new Error("link-preview write aborted"));
  });

  const writeIndex = (entries: readonly IndexEntry[]): Promise<void> => new Promise((resolve, reject) => {
    const tx = db.transaction(META_STORE, "readwrite");
    tx.objectStore(META_STORE).put({ id: INDEX_ID, entries: [...entries] });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("link-preview index write failed"));
    tx.onabort = () => reject(tx.error ?? new Error("link-preview index write aborted"));
  });

  const remove = (keys: readonly string[]): Promise<void> => new Promise((resolve, reject) => {
    if (keys.length === 0) {
      resolve();
      return;
    }
    const tx = db.transaction(ENTRY_STORE, "readwrite");
    const objectStore = tx.objectStore(ENTRY_STORE);
    for (const key of keys) objectStore.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("link-preview delete failed"));
    tx.onabort = () => reject(tx.error ?? new Error("link-preview delete aborted"));
  });

  const clear = (): Promise<void> => new Promise((resolve, reject) => {
    const tx = db.transaction([ENTRY_STORE, META_STORE], "readwrite");
    tx.objectStore(ENTRY_STORE).clear();
    tx.objectStore(META_STORE).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("link-preview clear failed"));
    tx.onabort = () => reject(tx.error ?? new Error("link-preview clear aborted"));
  });

  return { read: readOne, readAll, readIndex, write: writeOne, writeIndex, remove, clear };
}

function createLocalStorageBackend(storage: Storage): Backend {
  const readJson = <T>(key: string): T | null => {
    try {
      const raw = storage.getItem(key);
      return raw === null ? null : (JSON.parse(raw) as T);
    } catch {
      return null;
    }
  };

  return {
    async read(key) {
      const record = readJson<StoredRecord>(`${CACHE_PREFIX}${key}`);
      const clean = sanitizeRecords([record]);
      return clean[0] ?? null;
    },
    async readAll() {
      const keys: string[] = [];
      try {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (key && key.startsWith(CACHE_PREFIX) && key !== `${CACHE_PREFIX}${INDEX_ID}`) {
            keys.push(key.slice(CACHE_PREFIX.length));
          }
        }
      } catch {
        return [];
      }
      const records: StoredRecord[] = [];
      for (const key of keys) {
        const record = readJson<StoredRecord>(`${CACHE_PREFIX}${key}`);
        if (record) records.push(...sanitizeRecords([record]));
      }
      return records;
    },
    async readIndex() {
      const record = readJson<{ entries?: unknown }>(`${CACHE_PREFIX}${INDEX_ID}`);
      return record && typeof record === "object" ? sanitizeIndex(record.entries) : null;
    },
    async write(record) {
      storage.setItem(`${CACHE_PREFIX}${record.key}`, JSON.stringify(record));
    },
    async writeIndex(entries) {
      storage.setItem(`${CACHE_PREFIX}${INDEX_ID}`, JSON.stringify({ entries: [...entries] }));
    },
    async remove(keys) {
      for (const key of keys) storage.removeItem(`${CACHE_PREFIX}${key}`);
    },
    async clear() {
      const stale: string[] = [];
      try {
        for (let index = 0; index < storage.length; index += 1) {
          const key = storage.key(index);
          if (key && key.startsWith(CACHE_PREFIX)) stale.push(key);
        }
      } catch {
        return;
      }
      for (const key of stale) storage.removeItem(key);
    },
  };
}

async function selectBackend(): Promise<Backend | null> {
  if (typeof indexedDB !== "undefined") {
    try {
      return await withTimeout(createIdbBackend(), OPEN_TIMEOUT_MS);
    } catch {
      // Fall through to localStorage, then memory only.
    }
  }
  const storage = usableLocalStorage();
  return storage ? createLocalStorageBackend(storage) : null;
}

async function pruneStore(backend: Backend, index: Map<string, IndexEntry>, now: number): Promise<void> {
  const remove: string[] = [];
  for (const [key, entry] of index) {
    if (entry.expiresAt <= now) {
      index.delete(key);
      remove.push(key);
    }
  }
  const live = [...index.values()].sort((a, b) => a.stamp - b.stamp);
  let count = live.length;
  let bytes = live.reduce((total, entry) => total + entry.size, 0);
  for (const entry of live) {
    if (count <= PREVIEW_CACHE_MAX_ENTRIES && bytes <= PREVIEW_CACHE_MAX_BYTES) break;
    index.delete(entry.key);
    remove.push(entry.key);
    count -= 1;
    bytes -= entry.size;
  }
  if (remove.length > 0) {
    await backend.remove(remove).catch(() => undefined);
  }
}

async function openStore(): Promise<OpenStore | null> {
  const backend = await selectBackend();
  if (!backend) return null;
  const now = Date.now();
  let entries = await backend.readIndex().catch(() => null);
  if (entries === null) {
    const records = await backend.readAll().catch(() => [] as StoredRecord[]);
    entries = records.map(({ key, expiresAt, stamp, size }) => ({ key, expiresAt, stamp, size }));
  }
  const index = new Map<string, IndexEntry>();
  for (const entry of sanitizeIndex(entries)) {
    const existing = index.get(entry.key);
    if (!existing || entry.stamp >= existing.stamp) index.set(entry.key, entry);
  }
  // Expired entries and over-cap entries are removed when the store opens.
  await pruneStore(backend, index, now);
  await backend.writeIndex([...index.values()]).catch(() => undefined);
  return { backend, index };
}

function ensureStore(): Promise<OpenStore | null> {
  if (store) return Promise.resolve(store);
  if (!opening) {
    opening = (async () => {
      const opened = await openStore().catch(() => null);
      store = opened;
      if (!opened) opening = null;
      return opened;
    })();
  }
  return opening;
}

/** A durable hit is copied into memory by the caller's write path. */
export function readDurablePreview(accountId: string, url: string, now: number): Promise<CachedPreview | null> {
  return serial(async () => {
    const opened = await ensureStore();
    if (!opened) return null;
    const key = keyFor(accountId, url);
    let record: StoredRecord | null;
    try {
      record = await opened.backend.read(key);
    } catch {
      return null;
    }
    if (!record) {
      if (opened.index.delete(key)) {
        await opened.backend.writeIndex([...opened.index.values()]).catch(() => undefined);
      }
      return null;
    }
    if (record.expiresAt <= now) {
      opened.index.delete(key);
      await opened.backend.remove([key]).catch(() => undefined);
      await opened.backend.writeIndex([...opened.index.values()]).catch(() => undefined);
      return null;
    }
    let preview: LinkPreview | null;
    try {
      const parsed = JSON.parse(record.data) as unknown;
      if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) {
        throw new Error("unexpected cached payload");
      }
      preview = parsed as LinkPreview | null;
    } catch {
      opened.index.delete(key);
      await opened.backend.remove([key]).catch(() => undefined);
      await opened.backend.writeIndex([...opened.index.values()]).catch(() => undefined);
      return null;
    }
    opened.index.set(key, { key, expiresAt: record.expiresAt, stamp: now, size: record.size });
    return { preview, expiresAt: record.expiresAt };
  });
}

export function storePreview(
  accountId: string,
  url: string,
  preview: LinkPreview | null,
  expiresAt: number,
): Promise<void> {
  writeMemoryPreview(accountId, url, preview, expiresAt);
  return serial(async () => {
    const opened = await ensureStore();
    if (!opened) return;
    const key = keyFor(accountId, url);
    let data: string;
    try {
      data = JSON.stringify(preview);
    } catch {
      return;
    }
    const now = Date.now();
    const record: StoredRecord = { key, data, expiresAt, stamp: now, size: data.length };
    try {
      await opened.backend.write(record);
      opened.index.set(key, { key, expiresAt, stamp: now, size: record.size });
      await pruneStore(opened.backend, opened.index, now);
      await opened.backend.writeIndex([...opened.index.values()]);
    } catch {
      // A closed store, a full quota or a private-mode storage is not a
      // preview failure; the memory entry already exists.
    }
  });
}

/**
 * Wipe both layers. Memory is cleared synchronously so the next read cannot
 * see the previous account; the durable wipe queues behind any in-flight
 * storage operation, and later reads queue behind the wipe.
 */
export function clearDurablePreviewCache(): Promise<void> {
  clearMemoryPreviewCache();
  // A session that never opened the store has no in-memory view to fence, and
  // read keys are already account-scoped: do not pay an IndexedDB open just to
  // wipe a store this session never touched.
  if (!store && !opening) return Promise.resolve();
  return serial(async () => {
    const opened = await ensureStore();
    if (!opened) return;
    try {
      await opened.backend.clear();
    } catch {
      // Nothing to add: the account key already fences a stale read.
    }
    opened.index.clear();
  });
}
