import { Capacitor, registerPlugin } from "@capacitor/core";
import { ApiError } from "./session";
import {
  CHAT_FILE_MAX_BYTES,
  chatFileExportIdentity,
  downloadChatFile,
  isSignableChatFileKey,
  signedChatFileUrl,
  type ChatFileMeta,
} from "./messaging/files";
import type { MediaAttachment } from "./messaging/history";
import { SAVE_FAILED_MESSAGE } from "./exportCopy";
import { getSupabase } from "./supabaseClient";

/**
 * Export one conversation file to the platform's viewer or a real save.
 *
 * This service is the only owner of the bytes between private Storage and the
 * outside world. It never renders a document in the app's origin and never
 * embeds one: View hands a forced, non-executable type to an external viewer,
 * Save copies the exact stored bytes under a cleaned name.
 *
 * Platform split, and why:
 * - Android streams a 60-second signed Storage URL through the native
 *   `NorfoldFileExport` bridge. A 20 MB base64 payload over the JS bridge
 *   would cost roughly 26.7 MB plus a second copy, so bytes never transit JS.
 * - Windows/web uses the canonical authenticated Storage download, then a
 *   typed Blob and the normal browser file flow. A signed URL is never handed
 *   to a browser anchor: that would expose the scoped token and skip the
 *   export identity clamp.
 * - Viewing is deliberately narrow on the web: PDF (after a `%PDF-` prefix
 *   check) and plain-text-like documents, forced to `text/plain;charset=utf-8`.
 *   Anything else says it cannot be viewed and asks the reader to save it -
 *   there is no hidden Save, no fake "opened" and no inline preview.
 *
 * One save path, chosen by platform. `saveChatMedia` is what an image, audio or
 * video row calls: on Android it delegates to the same `saveChatFile` bridge,
 * because an `<a download>` on a `blob:` URL is a silent no-op inside the
 * Capacitor WebView (Android implements neither blob downloads nor a download
 * listener here). On the web it keeps the ordinary object-URL anchor, because
 * that blob is already in this origin and the signed-URL ban below still holds.
 * A media row therefore never decides the mechanism itself.
 *
 * A conversation photo is a second lane, not a chat-file marker:
 * `saveChatPhoto` reads only the durable attachment record (`id`, `mime`,
 * `byteSize`) and the bytes the viewer already holds. `norfold-chat-media`
 * refuses client signed URLs, and the bytes never have to leave the device, so
 * the native path writes them through the bridge in bounded chunks and the web
 * path reuses the viewer's own object URL.
 *
 * A "opened" result means the viewer was requested and navigated, not that the
 * external application painted; that remains an unverified browser/platform
 * acceptance item. A "download-started" result is never "saved".
 *
 * Import is side-effect free: no SDK client, auth subscription, plugin
 * registration or window access happens until a person presses View or Save.
 */

export type ChatFileExportCode =
  | "PERMISSION_DENIED"
  | "NOT_FOUND"
  | "CANCELLED"
  | "BUSY"
  | "NO_HANDLER"
  | "SIZE_MISMATCH"
  | "INSUFFICIENT_STORAGE"
  | "NETWORK_ERROR"
  | "INVALID_REQUEST"
  | "UNSUPPORTED_VIEW";

export class ChatFileExportError extends Error {
  /** Stable consumer code; the fixed message map is what a reader sees. */
  readonly code?: ChatFileExportCode;

  constructor(code: ChatFileExportCode, message: string) {
    super(message);
    this.name = "ChatFileExportError";
    this.code = code;
  }
}

export interface ChatFileExportViewResult {
  status: "opened" | "download-started" | "cancelled";
}

export interface ChatFileExportSaveResult {
  status: "saved" | "download-started" | "cancelled";
  location?: "downloads";
}

/**
 * The blob URL a media row may already hold from its own preview or playback
 * fetch, or a thunk that produces it. On Android the thunk is never called: the
 * bridge streams the signed Storage URL itself, so no 20 MB blob crosses the
 * JS bridge just to be saved.
 */
export type ChatFileSaveSource = string | null | (() => string | null | Promise<string | null>);

type ExportAction = "view" | "save";

/** Fixed consumer copy. Raw platform text, URLs and tokens are never shown. */
const MESSAGES = {
  permission: "You don't have access to this file.",
  notFound: "That file is no longer available.",
  cancelled: "Export cancelled.",
  busy: "Another file action is still finishing. Try again in a moment.",
  noHandlerView: "No app on this device can open that file. Save it instead.",
  noHandlerSave: "This device can't save that file here. Try View instead.",
  otherPlatform: "Saving and opening files isn't available on this platform yet.",
  pluginMissing: "This app version can't export files yet. Update Norfold and try again.",
  unsupportedView: "Your browser can’t view this file. Save it and open it with a compatible app.",
  popupBlocked: "Your browser blocked the viewer tab. Allow pop-ups, or save the file instead.",
  size: "That file could not be exported intact. Try again.",
  storage: "There isn't enough free space to save that file.",
  viewFailed: "That file couldn't be opened. Try again.",
  saveFailed: SAVE_FAILED_MESSAGE,
  invalid: "That file can't be exported.",
} as const;

const NATIVE_PLUGIN = "NorfoldFileExport";
/** One browser object URL lives at most this long; auth invalidation is sooner. */
const OBJECT_URL_LIFETIME_MS = 60_000;

/**
 * Conversation photos: the viewer's own bytes are written through the native
 * bridge in chunks of at most this size (512 KiB), matching
 * `PhotoSaveStore.MAX_CHUNK_BYTES`. Nothing is signed and nothing is fetched.
 */
export const CHAT_PHOTO_CHUNK_BYTES = 512 * 1024;

/** The still-image containers the chat-media gateway verifies; a voice note is not a photo. */
const CHAT_PHOTO_MIMES: ReadonlySet<string> = new Set(["image/jpeg", "image/png", "image/webp"]);

/** The canonical attachment-id shape `chat_media_attachments.id` enforces. */
const CHAT_ATTACHMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The durable conversation-photo row, exactly as `listMedia` returns it. The
 * save reads only this record's identity, MIME and size; it never parses a
 * message body, so a forged `norfold-file:v1:` marker cannot redirect it.
 */
export type ChatPhotoAttachment = Pick<MediaAttachment, "id" | "mime" | "byteSize">;

/** The bytes a caller already holds: a viewer Blob, an ArrayBuffer or a view. */
export type ChatPhotoBytes = ArrayBuffer | Uint8Array | Blob;

/** A stable, bounded Downloads name for a photo that has no filename. */
export function chatPhotoExportName(attachment: ChatPhotoAttachment): string {
  const extension = attachment.mime === "image/png"
    ? "png"
    : attachment.mime === "image/webp" ? "webp" : "jpg";
  return `norfold-photo-${attachment.id}.${extension}`;
}

/**
 * Only these types have an honest web viewer here. CSV/Markdown/JSON/XML are
 * forced to plain text so their bytes can never run as HTML or SVG, and PDF is
 * additionally checked for its `%PDF-` prefix before the viewer sees it.
 */
const WEB_TEXT_VIEW_MIMES: ReadonlySet<string> = new Set([
  "text/plain",
  "text/csv",
  "text/markdown",
  "application/json",
  "application/xml",
  "text/xml",
]);

const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d] as const; // "%PDF-"

interface ExportOperation {
  aborted: boolean;
  account: string | null;
  accountKnown: boolean;
  abortHandlers: Array<() => void>;
  subscription?: { unsubscribe?: () => void };
}

interface NativeExportRequest {
  requestId: string;
  url: string;
  name: string;
  mime: string;
  byteSize: number;
}

interface NativePhotoRequest {
  requestId: string;
  name: string;
  mime: string;
  byteSize: number;
}

interface NativeFileExportBridge {
  saveToDownloads(request: NativeExportRequest): Promise<{ saved?: boolean; name?: string } | null>;
  openDocument(request: NativeExportRequest): Promise<{ opened?: boolean } | null>;
  cancelExport(request: { requestId: string }): Promise<{ cancelled?: boolean } | null>;
  beginPhotoSave(request: NativePhotoRequest): Promise<{ handle?: string } | null>;
  appendPhotoChunk(request: { handle: string; base64: string }): Promise<{ written?: number } | null>;
  finishPhotoSave(request: { handle: string }): Promise<{ saved?: boolean; name?: string } | null>;
  cancelPhotoSave(request: { handle: string }): Promise<{ cancelled?: boolean } | null>;
}

const activeAccounts = new Set<string>();

function invalid(): ChatFileExportError {
  return new ChatFileExportError("INVALID_REQUEST", MESSAGES.invalid);
}

function cancelled(): ChatFileExportError {
  return new ChatFileExportError("CANCELLED", MESSAGES.cancelled);
}

function noHandler(action: ExportAction, pluginMissing = false): ChatFileExportError {
  return new ChatFileExportError(
    "NO_HANDLER",
    pluginMissing ? MESSAGES.pluginMissing : action === "view" ? MESSAGES.noHandlerView : MESSAGES.noHandlerSave,
  );
}

function platformKind(): "web" | "android" | "other-native" {
  try {
    if (!Capacitor.isNativePlatform()) return "web";
    return Capacitor.getPlatform() === "android" ? "android" : "other-native";
  } catch {
    return "web";
  }
}

/**
 * A lazy native bridge: merely importing this module (or rendering a media
 * row that never presses View/Save) must not touch the Capacitor plugin.
 */
function nativeBridge(): NativeFileExportBridge {
  if (typeof Capacitor.isPluginAvailable === "function" && !Capacitor.isPluginAvailable(NATIVE_PLUGIN)) {
    throw noHandler("save", true);
  }
  try {
    return registerPlugin<NativeFileExportBridge>(NATIVE_PLUGIN);
  } catch {
    throw noHandler("save", true);
  }
}

function newRequestId(): string {
  // A request id lets the native side cancel exactly the operation a
  // sign-out or account switch abandoned. Without a UUID source this build
  // cannot fence the request, so it declines instead of guessing.
  const source = globalThis.crypto;
  const value = source !== undefined && typeof source.randomUUID === "function"
    ? source.randomUUID()
    : "";
  if (value === "") throw invalid();
  return value;
}

function checkedMeta(meta: ChatFileMeta): { name: string; mime: string; byteSize: number } {
  if (typeof meta !== "object" || meta === null) throw invalid();
  if (!isSignableChatFileKey(meta.key)) throw invalid();
  if (typeof meta.name !== "string" || meta.name.trim() === "" || meta.name.length > 400) throw invalid();
  if (typeof meta.mime !== "string") throw invalid();
  if (typeof meta.byteSize !== "number"
    || !Number.isSafeInteger(meta.byteSize)
    || meta.byteSize <= 0
    || meta.byteSize > CHAT_FILE_MAX_BYTES) {
    throw invalid();
  }
  const identity = chatFileExportIdentity(meta);
  if (identity.name === "" || identity.mime === "") throw invalid();
  return { name: identity.name, mime: identity.mime, byteSize: meta.byteSize };
}

function abortOperation(operation: ExportOperation): void {
  if (operation.aborted) return;
  operation.aborted = true;
  const handlers = operation.abortHandlers.splice(0);
  for (const handler of handlers) {
    try {
      handler();
    } catch {
      // Cleanup is best effort; the late completion is still fenced below.
    }
  }
}

function beginOperation(): ExportOperation {
  const operation: ExportOperation = {
    aborted: false,
    account: null,
    accountKnown: false,
    abortHandlers: [],
  };
  // Subscribe BEFORE the asynchronous getSession so an overlapping sign-out
  // or account switch is observed even while the first session read is in
  // flight. The subscription belongs to this operation and is released in its
  // finally block.
  const { data } = getSupabase().auth.onAuthStateChange((event, session) => {
    const next = session?.user.id ?? null;
    if (event === "SIGNED_OUT") {
      abortOperation(operation);
      return;
    }
    if (next === null) return;
    if (!operation.accountKnown) {
      operation.account = next;
      operation.accountKnown = true;
      return;
    }
    if (next !== operation.account) abortOperation(operation);
  });
  operation.subscription = data?.subscription;
  return operation;
}

function endOperation(operation: ExportOperation): void {
  operation.abortHandlers.length = 0;
  try {
    operation.subscription?.unsubscribe?.();
  } catch {
    // The SDK is already tearing the session down.
  }
}

async function captureAccount(operation: ExportOperation): Promise<string> {
  const { data, error } = await getSupabase().auth.getSession();
  const id = data?.session?.user.id ?? null;
  if (operation.aborted) throw cancelled();
  if (error || !id) throw new ChatFileExportError("PERMISSION_DENIED", MESSAGES.permission);
  if (!operation.accountKnown) {
    operation.account = id;
    operation.accountKnown = true;
  } else if (operation.account !== id) {
    abortOperation(operation);
    throw cancelled();
  }
  return id;
}

/** Re-read the canonical session immediately before any launch or success. */
async function assertSameAccount(operation: ExportOperation, account: string): Promise<void> {
  if (operation.aborted) throw cancelled();
  const { data } = await getSupabase().auth.getSession();
  const id = data?.session?.user.id ?? null;
  if (operation.aborted || id !== account || operation.account !== account) throw cancelled();
}

function claimAccount(account: string): void {
  if (activeAccounts.has(account)) throw new ChatFileExportError("BUSY", MESSAGES.busy);
  activeAccounts.add(account);
}

function releaseAccount(account: string | null): void {
  if (account !== null) activeAccounts.delete(account);
}

function assertByteSize(actual: number, expected: number): void {
  if (actual !== expected || actual > CHAT_FILE_MAX_BYTES) {
    throw new ChatFileExportError("SIZE_MISMATCH", MESSAGES.size);
  }
}

function webViewMime(mime: string): "application/pdf" | "text/plain;charset=utf-8" | null {
  if (mime === "application/pdf") return "application/pdf";
  return WEB_TEXT_VIEW_MIMES.has(mime) ? "text/plain;charset=utf-8" : null;
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  return bytes.length === PDF_MAGIC.length && PDF_MAGIC.every((byte, index) => bytes[index] === byte);
}

function openViewer(): Window | null {
  if (typeof window === "undefined" || typeof window.open !== "function") return null;
  // Reserved synchronously on the press, before the first await, because a
  // later popup is normally blocked. The placeholder inherits this origin but
  // its opener is severed before any signed-in data exists in it. The tab is
  // navigated only to a locally-created blob URL with a forced non-executable
  // type; it never receives the signed Storage URL.
  const viewer = window.open("about:blank", "_blank");
  if (!viewer) return null;
  try {
    viewer.opener = null;
  } catch {
    // Some browsers expose a read-only opener; the tab is still blank.
  }
  return viewer;
}

function closeViewer(viewer: Window | null): void {
  if (!viewer) return;
  try {
    if (!viewer.closed) viewer.close();
  } catch {
    // Already gone; nothing to release.
  }
}

/**
 * Subscribe this export to auth. The viewer tab is already open, so a failure
 * here (for example the SDK client refusing to construct) must release it once
 * instead of leaving a blank orphan in the reader's window list. The caller's
 * try/finally owns every later release; this path never reaches it.
 */
function beginViewerOperation(viewer: Window | null): ExportOperation {
  try {
    return beginOperation();
  } catch (error) {
    closeViewer(viewer);
    throw error;
  }
}

function scheduleObjectUrlRevoke(url: string): void {
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // The URL was already revoked during an account change.
    }
  }, OBJECT_URL_LIFETIME_MS);
}

/**
 * Map any failure onto the fixed taxonomy. The thrown message never carries a
 * raw platform string: a storage path, signed URL or token must not reach the
 * reader or a log line.
 */
function translateFailure(error: unknown, action: ExportAction): ChatFileExportError {
  if (error instanceof ChatFileExportError) return error;
  if (error instanceof ApiError) {
    if (error.status === 400 || error.status === 404) {
      return new ChatFileExportError("NOT_FOUND", MESSAGES.notFound);
    }
    if (error.status === 401 || error.status === 403) {
      return new ChatFileExportError("PERMISSION_DENIED", MESSAGES.permission);
    }
    return new ChatFileExportError("NETWORK_ERROR", action === "view" ? MESSAGES.viewFailed : MESSAGES.saveFailed);
  }
  const record = typeof error === "object" && error !== null ? error as Record<string, unknown> : {};
  const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
  const text = typeof record.message === "string" ? record.message : "";
  switch (code) {
    case "CANCELLED":
    case "ABORTED":
      return cancelled();
    case "PERMISSION_DENIED":
    case "DENIED":
    case "EACCES":
    case "EPERM":
      return new ChatFileExportError("PERMISSION_DENIED", MESSAGES.permission);
    case "NOT_FOUND":
    case "ENOENT":
    case "OBJECT_NOT_FOUND":
    case "NO_SUCH_FILE":
      return new ChatFileExportError("NOT_FOUND", MESSAGES.notFound);
    case "NO_HANDLER":
    case "ACTIVITY_NOT_FOUND":
    case "NO_ACTIVITY":
    case "HANDLER_NOT_FOUND":
      return noHandler(action);
    case "SIZE_MISMATCH":
    case "TRUNCATED":
    case "CONTENT_LENGTH_MISMATCH":
      return new ChatFileExportError("SIZE_MISMATCH", MESSAGES.size);
    case "INSUFFICIENT_STORAGE":
    case "ENOSPC":
      return new ChatFileExportError("INSUFFICIENT_STORAGE", MESSAGES.storage);
    case "INVALID_REQUEST":
    case "BAD_REQUEST":
    case "BAD_URI":
      return invalid();
    case "UNSUPPORTED_VIEW":
      return new ChatFileExportError("UNSUPPORTED_VIEW", MESSAGES.unsupportedView);
    case "NOT_IMPLEMENTED":
    case "UNAVAILABLE":
    case "PLUGIN_NOT_FOUND":
      return noHandler(action, true);
    default:
      break;
  }
  if (/not implemented|not available|plugin/i.test(text)) return noHandler(action, true);
  return new ChatFileExportError("NETWORK_ERROR", action === "view" ? MESSAGES.viewFailed : MESSAGES.saveFailed);
}

async function settle<T extends { status: string }>(
  action: ExportAction,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const failure = translateFailure(error, action);
    if (failure.code === "CANCELLED") return { status: "cancelled" } as unknown as T;
    throw failure;
  }
}

async function performWebView(meta: ChatFileMeta, identity: { name: string; mime: string }): Promise<ChatFileExportViewResult> {
  const target = webViewMime(identity.mime);
  if (target === null) {
    throw new ChatFileExportError("UNSUPPORTED_VIEW", MESSAGES.unsupportedView);
  }
  // Reserved before the first await so the press gesture still counts.
  const viewer = openViewer();
  if (viewer === null) {
    throw new ChatFileExportError("UNSUPPORTED_VIEW", MESSAGES.popupBlocked);
  }
  const operation = beginViewerOperation(viewer);
  let account: string | null = null;
  let claimed = false;
  let objectUrl: string | null = null;
  let finished = false;
  const release = () => {
    closeViewer(viewer);
    if (objectUrl !== null) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };
  operation.abortHandlers.push(release);
  try {
    account = await captureAccount(operation);
    claimAccount(account);
    claimed = true;
    const blob = await downloadChatFile(meta.key);
    if (operation.aborted) throw cancelled();
    assertByteSize(blob.size, meta.byteSize);
    if (target === "application/pdf") {
      const head = new Uint8Array(await blob.slice(0, PDF_MAGIC.length).arrayBuffer());
      if (operation.aborted) throw cancelled();
      if (!hasPdfMagic(head)) {
        throw new ChatFileExportError("UNSUPPORTED_VIEW", MESSAGES.unsupportedView);
      }
    }
    await assertSameAccount(operation, account);
    if (viewer.closed) throw cancelled();
    // Copy the original bytes under the forced type. Nothing is transcoded.
    const typed = new Blob([blob], { type: target });
    const created = URL.createObjectURL(typed);
    objectUrl = created;
    if (operation.aborted) throw cancelled();
    viewer.location.href = created;
    scheduleObjectUrlRevoke(created);
    finished = true;
    return { status: "opened" };
  } catch (error) {
    throw translateFailure(error, "view");
  } finally {
    if (!finished) release();
    endOperation(operation);
    if (claimed) releaseAccount(account);
  }
}

/**
 * Hand one already-loaded object URL to the browser's file flow. The URL is
 * owned by the caller here (a row's preview), so it is never revoked from this
 * helper; only `performWebSave`'s own typed copy schedules its revoke.
 */
function startAnchorDownload(url: string, name: string): void {
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.rel = "noopener noreferrer";
  anchor.style.display = "none";
  document.body.append(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
  }
}

async function performWebSave(
  meta: ChatFileMeta,
  identity: { name: string; mime: string },
  existingUrl?: string,
): Promise<ChatFileExportSaveResult> {
  if (typeof document === "undefined") throw noHandler("save");
  const operation = beginOperation();
  let account: string | null = null;
  let claimed = false;
  let objectUrl: string | null = null;
  let finished = false;
  const release = () => {
    if (objectUrl !== null) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };
  operation.abortHandlers.push(release);
  try {
    account = await captureAccount(operation);
    claimAccount(account);
    claimed = true;
    if (existingUrl !== undefined) {
      // A media row already fetched these bytes for its preview/playback. No
      // second download and no new object URL: the row owns that URL's life.
      await assertSameAccount(operation, account);
      if (operation.aborted) throw cancelled();
      startAnchorDownload(existingUrl, identity.name);
      finished = true;
      return { status: "download-started" };
    }
    const blob = await downloadChatFile(meta.key);
    if (operation.aborted) throw cancelled();
    assertByteSize(blob.size, meta.byteSize);
    await assertSameAccount(operation, account);
    if (operation.aborted) throw cancelled();
    const typed = new Blob([blob], { type: identity.mime });
    const created = URL.createObjectURL(typed);
    objectUrl = created;
    startAnchorDownload(created, identity.name);
    // The browser owns the started file flow now; the URL only has to outlive
    // the download handoff, so the bounded timer releases it after 60 seconds.
    scheduleObjectUrlRevoke(created);
    objectUrl = null;
    finished = true;
    return { status: "download-started" };
  } catch (error) {
    throw translateFailure(error, "save");
  } finally {
    if (!finished) release();
    endOperation(operation);
    if (claimed) releaseAccount(account);
  }
}

async function performNative(
  meta: ChatFileMeta,
  identity: { name: string; mime: string },
  action: ExportAction,
): Promise<ChatFileExportViewResult | ChatFileExportSaveResult> {
  if (platformKind() === "other-native") {
    throw new ChatFileExportError("NO_HANDLER", MESSAGES.otherPlatform);
  }
  const operation = beginOperation();
  let account: string | null = null;
  let claimed = false;
  try {
    account = await captureAccount(operation);
    claimAccount(account);
    claimed = true;
    // Fail closed before minting a token when this build has no native plugin;
    // an Android shell must never quietly fall back to a web download.
    const bridge = nativeBridge();
    const url = await signedChatFileUrl(meta.key, 60);
    if (operation.aborted) throw cancelled();
    await assertSameAccount(operation, account);
    const request: NativeExportRequest = {
      requestId: newRequestId(),
      url,
      name: identity.name,
      mime: identity.mime,
      byteSize: meta.byteSize,
    };
    operation.abortHandlers.push(() => {
      void bridge.cancelExport({ requestId: request.requestId }).catch(() => undefined);
    });
    try {
      if (action === "view") {
        const result = await bridge.openDocument(request);
        if (operation.aborted) throw cancelled();
        await assertSameAccount(operation, account);
        if (result?.opened !== true) throw noHandler("view");
        return { status: "opened" };
      }
      const result = await bridge.saveToDownloads(request);
      if (operation.aborted) throw cancelled();
      await assertSameAccount(operation, account);
      if (result?.saved !== true) throw new ChatFileExportError("NETWORK_ERROR", MESSAGES.saveFailed);
      return { status: "saved", location: "downloads" };
    } catch (error) {
      if (!operation.aborted) {
        void bridge.cancelExport({ requestId: request.requestId }).catch(() => undefined);
      }
      throw translateFailure(error, action);
    }
  } finally {
    endOperation(operation);
    if (claimed) releaseAccount(account);
  }
}

export function viewChatFile(meta: ChatFileMeta): Promise<ChatFileExportViewResult> {
  return settle("view", async () => {
    const identity = checkedMeta(meta);
    return platformKind() === "web"
      ? performWebView(meta, identity)
      : performNative(meta, identity, "view") as unknown as Promise<ChatFileExportViewResult>;
  });
}

export function saveChatFile(meta: ChatFileMeta): Promise<ChatFileExportSaveResult> {
  return settle("save", async () => {
    const identity = checkedMeta(meta);
    return platformKind() === "web"
      ? performWebSave(meta, identity)
      : performNative(meta, identity, "save") as unknown as Promise<ChatFileExportSaveResult>;
  });
}

/**
 * Save one image, audio or video message file.
 *
 * Android: the same native bridge `saveChatFile` uses. The WebView cannot
 * download a `blob:` anchor, so the row must not be the mechanism; `objectUrl`
 * is never resolved and no blob is fetched for the save.
 *
 * Web: the row's already-loaded object URL is handed to the ordinary browser
 * anchor (the URL stays the row's to revoke). A row with no blob yet (a video
 * row that never played) falls back to `performWebSave`, which fetches,
 * type-checks and anchors its own copy exactly as a document save does.
 *
 * A missing blob on the web is the file being gone, not a silent success.
 */
export function saveChatMedia(
  meta: ChatFileMeta,
  options: { objectUrl?: ChatFileSaveSource } = {},
): Promise<ChatFileExportSaveResult> {
  return settle("save", async () => {
    const identity = checkedMeta(meta);
    if (platformKind() !== "web") {
      return performNative(meta, identity, "save") as unknown as Promise<ChatFileExportSaveResult>;
    }
    const source = options.objectUrl;
    if (source === undefined) return performWebSave(meta, identity);
    const url = typeof source === "function" ? await source() : source;
    if (url === null || url === "") {
      throw new ChatFileExportError("NOT_FOUND", MESSAGES.notFound);
    }
    // Only this origin's own blob may reach a browser anchor. A signed Storage
    // URL (or any other scheme) would expose its token and skip the identity
    // clamp, so it is refused here rather than trusted from the caller.
    if (!url.startsWith("blob:")) throw invalid();
    return performWebSave(meta, identity, url);
  });
}

function checkedPhoto(attachment: ChatPhotoAttachment): {
  name: string;
  mime: string;
  byteSize: number;
} {
  if (typeof attachment !== "object" || attachment === null) throw invalid();
  // The durable row's own identity, MIME and size. A forged message-body marker
  // cannot name anything here, because nothing but this record is read.
  if (typeof attachment.id !== "string" || !CHAT_ATTACHMENT_UUID.test(attachment.id)) throw invalid();
  if (typeof attachment.mime !== "string" || !CHAT_PHOTO_MIMES.has(attachment.mime)) throw invalid();
  if (typeof attachment.byteSize !== "number"
    || !Number.isSafeInteger(attachment.byteSize)
    || attachment.byteSize <= 0
    || attachment.byteSize > CHAT_FILE_MAX_BYTES) {
    throw invalid();
  }
  return {
    name: chatPhotoExportName(attachment),
    mime: attachment.mime,
    byteSize: attachment.byteSize,
  };
}

/** The caller's bytes as one contiguous view, or null when none were supplied. */
async function photoBytesOf(source: ChatPhotoBytes | undefined): Promise<Uint8Array | null> {
  if (source === undefined || source === null) return null;
  if (typeof Blob !== "undefined" && source instanceof Blob) {
    return new Uint8Array(await source.arrayBuffer());
  }
  if (source instanceof Uint8Array) return new Uint8Array(source);
  if (source instanceof ArrayBuffer) return new Uint8Array(source.slice(0));
  return null;
}

/**
 * Standard base64 without a spread over the whole chunk: a 512 KiB
 * `String.fromCharCode(...bytes)` would overflow the argument limit, so the
 * binary string is built in 32 KiB blocks.
 */
function base64Of(bytes: Uint8Array): string {
  let binary = "";
  const block = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += block) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(offset, offset + block)));
  }
  return btoa(binary);
}

/**
 * The web half of a photo save: the viewer already holds these bytes as an
 * object URL, so the ordinary anchor gets that URL. No second object URL is
 * created and no signed URL is ever minted for a browser.
 */
async function performWebPhoto(name: string, objectUrl: string): Promise<ChatFileExportSaveResult> {
  if (typeof document === "undefined") throw noHandler("save");
  if (!objectUrl.startsWith("blob:")) throw invalid();
  const operation = beginOperation();
  let account: string | null = null;
  let claimed = false;
  try {
    account = await captureAccount(operation);
    claimAccount(account);
    claimed = true;
    await assertSameAccount(operation, account);
    if (operation.aborted) throw cancelled();
    startAnchorDownload(objectUrl, name);
    return { status: "download-started" };
  } catch (error) {
    throw translateFailure(error, "save");
  } finally {
    endOperation(operation);
    if (claimed) releaseAccount(account);
  }
}

/**
 * The Android half of a photo save: hand the bytes the viewer already holds to
 * the native bridge in 512 KiB chunks, then let it publish the completed file.
 * No URL is signed, no network request is made and no object URL is created.
 *
 * The auth operation is the same one a chat-file export uses: a sign-out or an
 * account switch aborts, the abort handler cancels the open handle, and a late
 * completion is fenced before it can report "saved".
 */
async function performNativePhotoSave(
  photo: { name: string; mime: string; byteSize: number },
  bytes: Uint8Array,
): Promise<ChatFileExportSaveResult> {
  if (platformKind() === "other-native") {
    throw new ChatFileExportError("NO_HANDLER", MESSAGES.otherPlatform);
  }
  const operation = beginOperation();
  let account: string | null = null;
  let claimed = false;
  let bridge: NativeFileExportBridge | null = null;
  let handle: string | null = null;
  const cancelHandle = () => {
    const open = handle;
    const target = bridge;
    handle = null;
    if (open !== null && target !== null) {
      void target.cancelPhotoSave({ handle: open }).catch(() => undefined);
    }
  };
  try {
    account = await captureAccount(operation);
    claimAccount(account);
    claimed = true;
    bridge = nativeBridge();
    const begun = await bridge.beginPhotoSave({
      requestId: newRequestId(),
      name: photo.name,
      mime: photo.mime,
      byteSize: photo.byteSize,
    });
    const opened = begun?.handle;
    if (typeof opened !== "string" || opened === "") {
      if (operation.aborted) throw cancelled();
      throw new ChatFileExportError("INVALID_REQUEST", MESSAGES.invalid);
    }
    // The handle exists from here, so it is released on every exit path: the
    // abort handler for a later sign-out, and the catch below for a sign-out
    // that landed while `begin` was still in flight.
    handle = opened;
    operation.abortHandlers.push(cancelHandle);
    if (operation.aborted) throw cancelled();
    await assertSameAccount(operation, account);

    let sent = 0;
    for (let offset = 0; offset < bytes.length; offset += CHAT_PHOTO_CHUNK_BYTES) {
      if (operation.aborted) throw cancelled();
      const chunk = bytes.subarray(offset, Math.min(offset + CHAT_PHOTO_CHUNK_BYTES, bytes.length));
      const result = await bridge.appendPhotoChunk({ handle: opened, base64: base64Of(chunk) });
      if (operation.aborted) throw cancelled();
      sent += chunk.length;
      // The native running total is the only proof the chunks landed in order.
      if (result?.written !== sent) throw new ChatFileExportError("SIZE_MISMATCH", MESSAGES.size);
    }
    if (sent !== photo.byteSize) throw new ChatFileExportError("SIZE_MISMATCH", MESSAGES.size);

    await assertSameAccount(operation, account);
    if (operation.aborted) throw cancelled();
    const finished = await bridge.finishPhotoSave({ handle: opened });
    // The plugin owns the handle from here: it publishes or deletes it.
    handle = null;
    if (finished?.saved !== true) throw new ChatFileExportError("NETWORK_ERROR", MESSAGES.saveFailed);
    return { status: "saved", location: "downloads" };
  } catch (error) {
    // Release the handle before deciding what to report: a sign-out is exactly
    // when the native temp must not be left open.
    cancelHandle();
    if (operation.aborted) throw cancelled();
    throw translateFailure(error, "save");
  } finally {
    endOperation(operation);
    if (claimed) releaseAccount(account);
  }
}

/**
 * Save one conversation photo from its durable attachment row and the bytes
 * the viewer already holds.
 *
 * The bucket is never named and no key is derived: `norfold-chat-media` refuses
 * client signed URLs, and the bytes are already in this origin, so the native
 * path writes them straight through the bridge. Only the attachment record's
 * `id`/`mime`/`byteSize` decides the name, type and size, so a forged body
 * marker cannot redirect the save. The 20 MB ceiling is the same one
 * `ChatFileExportPolicy.MAX_BYTES` enforces.
 *
 * Android: chunked bytes, no network. Web: the viewer's own object URL goes to
 * the ordinary anchor, exactly as a media row does.
 */
export function saveChatPhoto(
  attachment: ChatPhotoAttachment,
  options: { objectUrl?: ChatFileSaveSource; bytes?: ChatPhotoBytes } = {},
): Promise<ChatFileExportSaveResult> {
  return settle("save", async () => {
    const photo = checkedPhoto(attachment);
    if (platformKind() === "web") {
      const source = options.objectUrl;
      const url = typeof source === "function" ? await source() : source;
      // A photo row whose blob is gone on the web is the file being gone, not a
      // silent success and not a request signed on its behalf.
      if (url === null || url === undefined || url === "") {
        throw new ChatFileExportError("NOT_FOUND", MESSAGES.notFound);
      }
      return performWebPhoto(photo.name, url);
    }
    const bytes = await photoBytesOf(options.bytes);
    // Without the viewer's bytes there is nothing to save and nothing to fetch:
    // the fail-closed answer is a refusal, never a signed URL.
    if (bytes === null) throw invalid();
    if (bytes.length !== photo.byteSize) throw new ChatFileExportError("SIZE_MISMATCH", MESSAGES.size);
    return performNativePhotoSave(photo, bytes);
  });
}
