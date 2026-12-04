import { Capacitor } from "@capacitor/core";
import * as CapacitorCore from "@capacitor/core";
import { ApiError } from "./session";
import { resolveMediaUrl } from "./media/privateMedia";
import { friendlyError } from "../utils/friendlyErrors";

/**
 * Report documents: bounded, non-executable files attached beside report photos.
 *
 * One policy for intake and one durable byte store for drafts:
 * - only `application/pdf` and `text/plain` are accepted;
 * - each file is 1 byte–8 MiB, matching the private bucket and the staging RPC;
 * - documents and photos share the server's five-attachment report limit, so a
 *   mixed publish can never be rejected for a count the composer allowed.
 *
 * The store keeps a File in memory for the live session and an IndexedDB
 * snapshot per account for process death. It never writes bytes to
 * localStorage; the draft carries only the ordered descriptor refs.
 */

export const REPORT_DOCUMENT_MIMES: readonly string[] = ["application/pdf", "text/plain"];

/** Mirrors the private bucket and `norfold_stage_upload` ceiling. */
export const REPORT_DOCUMENT_MAX_BYTES = 8 * 1024 * 1024;

/** The server's `norfold_create_post_client_multi` cap, shared with photos. */
export const MAX_REPORT_ATTACHMENTS = 5;

export type ReportDocumentFormat = "pdf" | "text";

export interface ReportDocument {
  id: string;
  file: File;
  name: string;
  mime: string;
  size: number;
}

export function reportDocumentFormat(mimeType: string): ReportDocumentFormat | null {
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType === "text/plain") return "text";
  return null;
}

export function isReportDocumentMime(mimeType: string): boolean {
  return reportDocumentFormat(mimeType) !== null;
}

/** The extension the staging RPC derives for this declared type. */
export function reportDocumentExtension(mimeType: string): "pdf" | "txt" | null {
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType === "text/plain") return "txt";
  return null;
}

/** True only for attachment rows that are documents, never for images. */
export function isReportDocumentAttachment(attachment: { mimeType: string }): boolean {
  return isReportDocumentMime(attachment.mimeType);
}

/**
 * Why this file cannot join the report, or null when it can.
 *
 * The copy names the accepted types and the size limit without echoing a local
 * path or a raw platform message.
 */
export function reportDocumentRejection(file: File): string | null {
  if (file.size === 0) return "That file is empty. Choose another document.";
  if (!isReportDocumentMime(file.type)) {
    return "Choose a PDF or a plain-text file.";
  }
  if (file.size > REPORT_DOCUMENT_MAX_BYTES) {
    return "Documents are limited to 8 MB.";
  }
  return null;
}

/** A stable, bounded display name for a document inside the composer/list. */
export function reportDocumentDisplayName(file: File): string {
  const base = file.name.split(/[\\/]/).pop()?.trim() ?? "";
  return (base || "Document").slice(0, 120);
}

/** "PDF" or "Text" for the compact type chip; never the raw MIME. */
export function reportDocumentKindLabel(mimeType: string): string {
  const format = reportDocumentFormat(mimeType);
  if (format === "pdf") return "PDF";
  if (format === "text") return "Text";
  return "File";
}

/** A short human size ("12 KB", "1.4 MB"), bounded to one decimal. */
export function formatReportDocumentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Session + durable byte store
// ---------------------------------------------------------------------------

interface SavedDocument {
  id: string;
  name: string;
  type: string;
  bytes: ArrayBuffer;
}

const DATABASE = "norfold-report-document-bytes";
const STORE = "accounts";
const memory = new Map<string, Map<string, ReportDocument>>();
let connection: Promise<IDBDatabase> | null = null;
const queue = new Map<string, Promise<void>>();
let globalClear: Promise<void> = Promise.resolve();

function accountKey(accountId?: string | null): string {
  return accountId ?? "default";
}

function accountDocuments(accountId?: string | null): Map<string, ReportDocument> {
  const key = accountKey(accountId);
  let docs = memory.get(key);
  if (!docs) {
    docs = new Map();
    memory.set(key, docs);
  }
  return docs;
}

function database(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(new Error("Persistent document storage is unavailable"));
  }
  connection ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Document storage could not open"));
  }).catch((err: unknown) => {
    connection = null;
    throw err;
  });
  return connection;
}

function enqueue(account: string, action: () => Promise<void>): Promise<void> {
  const barrier = globalClear;
  const result = (queue.get(account) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    await barrier;
    await action();
  });
  queue.set(account, result);
  void result.finally(() => { if (queue.get(account) === result) queue.delete(account); }).catch(() => undefined);
  return result;
}

function buffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  if (typeof FileReader !== "function") return Promise.reject(new Error("unreadable file"));
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      try {
        resolve(new Uint8Array(reader.result as ArrayBuffer).slice().buffer);
      } catch {
        reject(new Error("unreadable file"));
      }
    };
    reader.onerror = () => reject(new Error("unreadable file"));
    try {
      reader.readAsArrayBuffer(file);
    } catch {
      reject(new Error("unreadable file"));
    }
  });
}

async function transact<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore, resolve: (value: T) => void) => void,
): Promise<T> {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    let value: T;
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(tx.error ?? new Error("Document storage transaction aborted"));
    tx.onerror = () => reject(tx.error ?? new Error("Document storage transaction failed"));
    action(tx.objectStore(STORE), (result) => { value = result; });
  });
}

/** Keep one selected document in memory and return its draft identity. */
export function stashDocumentFile(file: File, accountId?: string | null): ReportDocument {
  const document: ReportDocument = {
    id: crypto.randomUUID(),
    file,
    name: reportDocumentDisplayName(file),
    mime: file.type,
    size: file.size,
  };
  accountDocuments(accountId).set(document.id, document);
  return document;
}

export function getStashedDocument(accountId: string | null | undefined, id: string): ReportDocument | null {
  return accountDocuments(accountId).get(id) ?? null;
}

export function dropStashedDocument(accountId: string | null | undefined, id: string): void {
  accountDocuments(accountId).delete(id);
}

/**
 * Write the live document set as the account's durable snapshot.
 *
 * Returns `{ durable: false }` when IndexedDB is unavailable or the write
 * failed. The caller warns exactly like the photo path; it never pretends a
 * failed snapshot is durable.
 */
export async function persistStashedDocuments(accountId?: string | null): Promise<{ durable: boolean }> {
  const key = accountKey(accountId);
  const docs = [...accountDocuments(accountId).values()];
  try {
    await enqueue(key, async () => {
      const snapshot: SavedDocument[] = await Promise.all(
        docs.map(async ({ id, name, mime, file }) => ({
          id,
          name,
          type: mime,
          bytes: await buffer(file),
        })),
      );
      await transact<void>("readwrite", (store) => { store.put(snapshot, key); });
    });
    return { durable: true };
  } catch {
    return { durable: false };
  }
}

/** Rehydrate the account's durable documents into memory. */
export async function restoreStashedDocuments(accountId?: string | null): Promise<void> {
  const key = accountKey(accountId);
  await globalClear;
  await queue.get(key)?.catch(() => undefined);
  const saved = await transact<SavedDocument[] | undefined>("readonly", (store, done) => {
    const request = store.get(key);
    request.onsuccess = () => done(request.result as SavedDocument[] | undefined);
  });
  const docs = accountDocuments(accountId);
  for (const entry of saved ?? []) {
    docs.set(entry.id, {
      id: entry.id,
      file: new File([entry.bytes], entry.name, { type: entry.type }),
      name: entry.name,
      mime: entry.type,
      size: entry.bytes.byteLength,
    });
  }
}

/** Drop one account's documents (draft discarded / published). */
export function clearDocumentStore(accountId?: string | null): void {
  if (accountId === undefined) {
    memory.clear();
    globalClear = globalClear
      .catch(() => undefined)
      .then(() => transact<void>("readwrite", (store) => { store.clear(); }))
      .catch(() => undefined);
    return;
  }
  const key = accountKey(accountId);
  memory.delete(key);
  void enqueue(key, () => transact<void>("readwrite", (store) => { store.delete(key); })).catch(() => undefined);
}

// ---------------------------------------------------------------------------
// Private open / download
// ---------------------------------------------------------------------------

interface NativeDocumentRequest {
  requestId: string;
  url: string;
  name: string;
  mime: string;
  byteSize: number;
}

interface NativeDocumentBridge {
  saveToDownloads(request: NativeDocumentRequest): Promise<{ saved?: boolean; name?: string } | null>;
  openDocument(request: NativeDocumentRequest): Promise<{ opened?: boolean } | null>;
  cancelExport(request: { requestId: string }): Promise<{ cancelled?: boolean } | null>;
}

const NATIVE_PLUGIN = "NorfoldFileExport";
const MESSAGES = {
  unavailable: "That document is no longer available.",
  access: "You don't have access to this document.",
  unsupported: "That file can't be opened here.",
  popupBlocked: "Your browser blocked the viewer tab. Allow pop-ups and try again.",
  failed: "That document couldn't be opened. Try again.",
  saveFailed: "That document couldn't be downloaded. Try again.",
  otherPlatform: "Opening documents isn't available on this platform yet.",
} as const;

function safeDocumentMime(mimeType: string): "application/pdf" | "text/plain" | null {
  if (mimeType === "application/pdf") return "application/pdf";
  if (mimeType === "text/plain") return "text/plain";
  return null;
}

/**
 * The copy to show for a failed open/download.
 *
 * The open/download paths throw only our own bounded `ApiError` constants (never
 * a server string or a native message), so those are shown verbatim — a generic
 * mapping would turn "your browser blocked the tab" into "check the fields".
 * Anything else (an unexpected throw) still goes through the shared taxonomy.
 */
export function reportDocumentUserMessage(err: unknown): string {
  return err instanceof ApiError ? err.message : friendlyError(err).message;
}

function nativeBridge(): NativeDocumentBridge {
  if (typeof Capacitor.isPluginAvailable === "function" && !Capacitor.isPluginAvailable(NATIVE_PLUGIN)) {
    throw new ApiError(MESSAGES.otherPlatform, 400);
  }
  try {
    if (typeof CapacitorCore.registerPlugin !== "function") {
      throw new Error("plugin registry unavailable");
    }
    return CapacitorCore.registerPlugin<NativeDocumentBridge>(NATIVE_PLUGIN);
  } catch {
    throw new ApiError(MESSAGES.otherPlatform, 400);
  }
}

/** A browser blob URL never outlives the viewer tab. */
function releaseLater(url: string): void {
  if (typeof window === "undefined") return;
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function fetchDocumentBytes(url: string): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(url);
  } catch {
    throw new ApiError(MESSAGES.failed, 502);
  }
  if (!response.ok) {
    throw new ApiError(response.status === 401 || response.status === 403 ? MESSAGES.access : MESSAGES.unavailable,
      response.status === 401 || response.status === 403 ? 403 : 404);
  }
  return response.arrayBuffer();
}

function isPdf(bytes: ArrayBuffer): boolean {
  const head = new Uint8Array(bytes, 0, Math.min(5, bytes.byteLength));
  return head.length === 5 &&
    head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46 && head[4] === 0x2d;
}

/**
 * Open one private report document.
 *
 * Web: the signed URL is fetched and handed to the browser as a typed Blob; a
 * PDF must carry its `%PDF-` signature, and text is forced to
 * `text/plain;charset=utf-8` so it can never execute. The signed token is never
 * placed in the address bar. Android streams the short-lived signed URL through
 * the same native export bridge the chat files use.
 */
export async function openReportDocument(document: { fileUrl: string; mimeType: string; fileName: string; fileSize: number }): Promise<void> {
  const mime = safeDocumentMime(document.mimeType);
  if (!mime) throw new ApiError(MESSAGES.unsupported, 400);
  const native = Capacitor.isNativePlatform();

  // Browser: reserve the viewer tab NOW, while the click's user activation is
  // still valid. Opening it after the signing/fetch awaits makes the browser
  // treat it as an unsolicited popup and block it. The tab is closed on every
  // failure path below so a denied or unreadable document leaves nothing open.
  let popup: Window | null = null;
  if (!native) {
    try {
      popup = window.open("", "_blank");
    } catch {
      popup = null;
    }
  }
  const closePopup = () => {
    try {
      popup?.close();
    } catch {
      // A window the browser already discarded needs no cleanup.
    }
  };

  const url = await resolveMediaUrl(document.fileUrl);
  if (!url) {
    closePopup();
    throw new ApiError(MESSAGES.access, 403);
  }

  if (native) {
    if (Capacitor.getPlatform() !== "android") throw new ApiError(MESSAGES.otherPlatform, 400);
    const bridge = nativeBridge();
    const requestId = crypto.randomUUID();
    try {
      const result = await bridge.openDocument({
        requestId,
        url,
        name: document.fileName,
        mime,
        byteSize: document.fileSize,
      });
      if (!result?.opened) throw new ApiError(MESSAGES.failed, 502);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(MESSAGES.failed, 502);
    }
    return;
  }

  if (!popup) throw new ApiError(MESSAGES.popupBlocked, 400);

  let bytes: ArrayBuffer;
  try {
    bytes = await fetchDocumentBytes(url);
  } catch (err) {
    closePopup();
    throw err;
  }
  if (mime === "application/pdf" && !isPdf(bytes)) {
    closePopup();
    throw new ApiError(MESSAGES.unsupported, 400);
  }
  const forcedType = mime === "text/plain" ? "text/plain;charset=utf-8" : mime;
  const objectUrl = URL.createObjectURL(new Blob([bytes], { type: forcedType }));
  try {
    // Sever the opener before pointing the reserved tab at the typed blob.
    popup.opener = null;
    popup.location.href = objectUrl;
  } catch {
    URL.revokeObjectURL(objectUrl);
    closePopup();
    throw new ApiError(MESSAGES.failed, 502);
  }
  releaseLater(objectUrl);
}

/**
 * Download one private report document.
 *
 * Web: authenticated bytes become a typed Blob and a normal download anchor.
 * Android: the native bridge writes to Downloads. Other native platforms have
 * no kernel save path here and say so instead of faking one.
 */
export async function downloadReportDocument(document: { fileUrl: string; mimeType: string; fileName: string; fileSize: number }): Promise<void> {
  const mime = safeDocumentMime(document.mimeType);
  if (!mime) throw new ApiError(MESSAGES.unsupported, 400);
  const native = Capacitor.isNativePlatform();
  const url = await resolveMediaUrl(document.fileUrl);
  if (!url) throw new ApiError(MESSAGES.access, 403);

  if (native) {
    if (Capacitor.getPlatform() !== "android") throw new ApiError(MESSAGES.otherPlatform, 400);
    const bridge = nativeBridge();
    const requestId = crypto.randomUUID();
    try {
      const result = await bridge.saveToDownloads({
        requestId,
        url,
        name: document.fileName,
        mime,
        byteSize: document.fileSize,
      });
      if (!result?.saved) throw new ApiError(MESSAGES.saveFailed, 502);
    } catch (err) {
      if (err instanceof ApiError) throw err;
      throw new ApiError(MESSAGES.saveFailed, 502);
    }
    return;
  }

  const bytes = await fetchDocumentBytes(url);
  if (mime === "application/pdf" && !isPdf(bytes)) {
    throw new ApiError(MESSAGES.unsupported, 400);
  }
  const forcedType = mime === "text/plain" ? "text/plain;charset=utf-8" : mime;
  const objectUrl = URL.createObjectURL(new Blob([bytes], { type: forcedType }));
  try {
    const anchor = document_().createElement("a");
    anchor.href = objectUrl;
    anchor.download = document.fileName || "document";
    anchor.rel = "noopener";
    document_().body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    releaseLater(objectUrl);
  }
}

/** `document` is shadowed by the parameter name above; reach the DOM safely. */
function document_(): Document {
  return window.document;
}
